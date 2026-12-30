import { spawn } from 'node:child_process';
import { serve } from './support/listen.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createProjectRepository } from '../src/server/db/repositories/index.js';
import { approveShotAsset } from '../src/server/pipeline/staleness.js';
import { createApp, createDefaultWorker } from '../src/server/index.js';

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const run = (command: string, args: string[]): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}: ${stderr.slice(-1000)}`)));
});

const post = (base: string, projectId: string, body: object = {}) => fetch(`${base}/api/projects/${projectId}/assemble`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ episode: 1, ...body }),
});

describe('POST /api/projects/:id/assemble', () => {
  it('validates, deduplicates, and completes a zero-cost assembly job while paid work is disabled', { timeout: 120_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ggen-assemble-route-'));
    cleanup.push(directory);
    const db = openDatabase(join(directory, 'db.sqlite'));
    migrate(db);
    const project = createProjectRepository(db).create({ logline: 'A hidden heir returns.', providerMode: 'mock', targetSeconds: 12 });
    const timestamp = new Date().toISOString();
    const shotIds = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [index, shotId] of shotIds.entries()) {
      db.prepare(`INSERT INTO shots
        (id, project_id, episode_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 2, ?, NULL, NULL, NULL, ?, ?)`)
        .run(shotId, project.id, project.latestEpisode.id, index + 1, JSON.stringify({ subtitle: `shot ${index + 1}` }), timestamp, timestamp);
    }

    const assetsRoot = join(directory, 'assets');
    const storage = createAssetStorage(db, assetsRoot);
    const app = createApp({ db, assetsRoot });
    const server = await serve(app);
    const base = server.url;
    try {
      expect((await post(base, project.id, { unexpected: true })).status).toBe(400);
      expect((await post(base, crypto.randomUUID())).status).toBe(404);

      const missingResponse = await post(base, project.id);
      expect(missingResponse.status).toBe(409);
      expect(await missingResponse.json()).toEqual({
        error: 'missing approved clips for shots: 1, 2',
        missingShotOrdinals: [1, 2],
      });
      expect((db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'assemble'").get() as { count: number }).count).toBe(0);

      for (const shotId of shotIds) {
        const keyframe = await storage.put(Buffer.from('keyframe'), {
          projectId: project.id, shotId, kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', width: 720, height: 1280,
          metadata: { referenceAssetIds: [] },
        });
        approveShotAsset(db, shotId, keyframe.id, 'keyframe');
      }
      for (const [index, shotId] of shotIds.entries()) {
        const clipPath = join(directory, `clip-${index + 1}.mp4`);
        await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${index ? 'blue' : 'red'}:s=64x64:r=10`, '-t', '2', '-an', clipPath]);
        const clip = await storage.put(await readFile(clipPath), {
          projectId: project.id,
          shotId,
          kind: 'clip',
          provider: 'mock',
          model: 'fixture',
          mime: 'video/mp4',
          durationSeconds: 2,
          metadata: { sourceAssetId: (db.prepare('SELECT approved_keyframe_asset_id AS id FROM shots WHERE id = ?').get(shotId) as { id: string }).id },
        });
        approveShotAsset(db, shotId, clip.id, 'clip');
      }

      const replacementKeyframe = await storage.put(Buffer.from('replacement keyframe'), {
        projectId: project.id, shotId: shotIds[0], kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', width: 720, height: 1280,
        metadata: { referenceAssetIds: [] },
      });
      approveShotAsset(db, shotIds[0], replacementKeyframe.id, 'keyframe');
      const staleClipResponse = await post(base, project.id);
      expect(staleClipResponse.status).toBe(409);
      expect(await staleClipResponse.json()).toMatchObject({ missingShotOrdinals: [1] });

      const replacementClipPath = join(directory, 'clip-replacement.mp4');
      await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:r=10', '-t', '2', '-an', replacementClipPath]);
      const replacementClip = await storage.put(await readFile(replacementClipPath), {
        projectId: project.id, shotId: shotIds[0], kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', durationSeconds: 2,
        metadata: { sourceAssetId: replacementKeyframe.id },
      });
      approveShotAsset(db, shotIds[0], replacementClip.id, 'clip');
      db.prepare('UPDATE settings SET paid_disabled = 1 WHERE id = 1').run();
      db.prepare("UPDATE shots SET content_json = '{\"action\":\"silent\"}' WHERE project_id = ?").run(project.id);

      for (const body of [{}, { subtitleMode: 'required' }]) {
        const response = await post(base, project.id, body);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'assembly requires at least one readable subtitle or dialogue line' });
      }
      expect((db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'assemble'").get() as { count: number }).count).toBe(0);

      const [firstResponse, secondResponse] = await Promise.all([post(base, project.id, { subtitleMode: 'none' }), post(base, project.id, { subtitleMode: 'none' })]);
      expect([firstResponse.status, secondResponse.status]).toEqual([202, 202]);
      const [{ job: first }, { job: second }] = await Promise.all([firstResponse.json(), secondResponse.json()]);
      expect(first).toMatchObject({ type: 'assemble', provider: 'local', status: 'queued', phase: 'queued', progressCurrent: 0, progressTotal: 2 });
      expect(second.id).toBe(first.id);
      expect(first.input).toEqual({ subtitleMode: 'none' });
      expect((db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'assemble'").get() as { count: number }).count).toBe(1);
      db.prepare("UPDATE shots SET content_json = '{\"subtitle\":\"new caption\"}' WHERE project_id = ?").run(project.id);
      db.prepare("UPDATE jobs SET status = 'cancel_requested', cancel_requested_at = ? WHERE id = ?").run(new Date().toISOString(), first.id);
      const sameMode = await post(base, project.id, { subtitleMode: 'none' });
      expect(sameMode.status).toBe(202);
      expect((await sameMode.json()).job.id).toBe(first.id);
      const conflict = await post(base, project.id, { subtitleMode: 'required' });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: 'another assembly job is running with a different subtitle mode' });
      expect((db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'assemble'").get() as { count: number }).count).toBe(1);
      db.prepare("UPDATE jobs SET status = 'queued', cancel_requested_at = NULL WHERE id = ?").run(first.id);

      const worker = createDefaultWorker(db, assetsRoot);
      expect(await worker.runOnce()).toBe(true);
      const jobResponse = await fetch(`${base}/api/jobs/${first.id}`);
      expect(jobResponse.status).toBe(200);
      const job = await jobResponse.json();
      expect(job).toMatchObject({ status: 'complete', phase: 'complete', progressCurrent: 2, progressTotal: 2 });
      expect(job.result).toEqual({ episodeAssetId: expect.any(String), subtitleAssetId: expect.any(String) });

      const [episodeResponse, subtitleResponse] = await Promise.all([
        fetch(`${base}/api/assets/${job.result.episodeAssetId}`),
        fetch(`${base}/api/assets/${job.result.subtitleAssetId}`),
      ]);
      expect(episodeResponse.status).toBe(200);
      expect(episodeResponse.headers.get('content-type')).toContain('video/mp4');
      expect((await episodeResponse.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect(subtitleResponse.status).toBe(200);
      expect(subtitleResponse.headers.get('content-type')).toContain('application/x-subrip');
      expect(await subtitleResponse.text()).toBe('');
      const metadataRows = db.prepare("SELECT metadata_json FROM assets WHERE id IN (?, ?)").all(job.result.episodeAssetId, job.result.subtitleAssetId) as Array<{ metadata_json: string }>;
      expect(metadataRows.map(({ metadata_json }) => JSON.parse(metadata_json))).toEqual([
        expect.objectContaining({ subtitleMode: 'none' }),
        expect.objectContaining({ subtitleMode: 'none' }),
      ]);
      expect((db.prepare('SELECT count(*) AS count FROM spend_entries').get() as { count: number }).count).toBe(0);
    } finally {
      await server.close();
      db.close();
    }
  });
});
