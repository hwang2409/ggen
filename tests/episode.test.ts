import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase, migrate } from '../src/server/db';
import { createAssetRepository, createProjectRepository, createShotRepository } from '../src/server/db/repositories';
import { assemble, probe } from '../src/server/media/assembly';
import { assembleEpisode, EpisodeAssemblyError } from '../src/server/media/episode';
import type { Asset } from '../src/shared/schema';

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const run = (command: string, args: string[], capture = false): Promise<Buffer> => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', capture ? 'pipe' : 'ignore', 'pipe'] });
  const stdout: Buffer[] = [];
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve(Buffer.concat(stdout)) : reject(new Error(`${command} exited ${code}: ${stderr.slice(-1000)}`)));
});

const shot = (ordinal:number, approvedClipAssetId:string|null) => ({
  id: crypto.randomUUID(), projectId: 'project', episodeId: 'episode', ordinal, durationSeconds: 2,
  content: { subtitle: `shot ${ordinal}` }, approvedKeyframeAssetId: null, approvedEndKeyframeAssetId: null, dismissedEndKeyframeAssetId: null, approvedClipAssetId,
  staleAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
});
const deps = (shots:ReturnType<typeof shot>[]) => ({
  shots: { list: () => shots }, projects: { get: () => undefined }, assets: { get: () => undefined },
  storage: { pathForTrustedAsset: () => { throw new Error('must not resolve'); }, putGroup: async () => { throw new Error('must not publish'); } },
  isAssetSourceCurrent: () => true,
  markAssetsStale: () => undefined,
});

const listFiles = (root: string): string[] => fs.existsSync(root)
  ? fs.readdirSync(root, { recursive: true }).filter((entry) => fs.statSync(join(root, String(entry))).isFile()).map(String).sort()
  : [];

const decodeFrame = (path: string, seconds: number) => run('ffmpeg', [
  '-v', 'error', '-i', path, '-ss', String(seconds), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
], true);

describe('assembleEpisode validation', () => {
  it('reports all missing approved clip ordinals before creating output', async () => {
    await expect(assembleEpisode(deps([shot(3, null), shot(1, null), shot(2, 'clip')]), 'project', { episodeId: 'episode' })).rejects.toMatchObject({
      name: 'EpisodeAssemblyError', missingShotOrdinals: [1, 2, 3],
    } satisfies Partial<EpisodeAssemblyError>);
  });

  it('refuses a missing approved clip asset before resolving a path', async () => {
    const missing = shot(1, 'clip');
    const value = deps([missing]);
    await expect(assembleEpisode(value, 'project', { episodeId: 'episode' })).rejects.toThrow('missing approved clips for shots: 1');
  });

  it('assembles immutable episode versions with real sqlite, storage, and ffmpeg', { timeout: 120_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ggen-episode-integration-'));
    cleanup.push(directory);
    const db = openDatabase(join(directory, 'db.sqlite'));
    try {
      migrate(db);
      const project = createProjectRepository(db).create({ logline: 'The hidden heir returns.', providerMode: 'mock', targetSeconds: 12 });
      const assetsRoot = join(directory, 'assets');
      const storage = createAssetStorage(db, assetsRoot);
      const timestamp = new Date().toISOString();
      const durations = [2, 3, 4];
      const shotIds = durations.map(() => crypto.randomUUID());
      for (const [index, duration] of durations.entries()) {
        db.prepare(`INSERT INTO shots
          (id, project_id, episode_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`).run(
          shotIds[index], project.id, project.latestEpisode.id, index + 1, duration, JSON.stringify(index === 1 ? { dialogue: 'Vale: You look pale.' } : { subtitle: `Caption for shot ${index + 1}` }), timestamp, timestamp,
        );
      }

      const clipAssets: Asset[] = [];
      for (const [index, duration] of durations.entries()) {
        const clipPath = join(directory, `source-${index + 1}.mp4`);
        await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${['blue', 'green', 'red'][index]}:s=64x64:r=10`, '-t', String(duration), '-an', clipPath]);
        const asset = await storage.put(await readFile(clipPath), {
          projectId: project.id, shotId: shotIds[index], kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', durationSeconds: duration,
        });
        clipAssets.push(asset);
        db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(asset.id, shotIds[index]);
      }

      const episodeDeps = {
        projects: createProjectRepository(db),
        shots: createShotRepository(db),
        assets: createAssetRepository(db),
        storage,
        isAssetSourceCurrent: () => true,
        markAssetsStale: (ids: string[]) => {
          const mark = db.prepare("UPDATE assets SET stale_at = datetime('now') WHERE id = ?");
          for (const id of ids) mark.run(id);
        },
      };
      await expect(assembleEpisode({ ...episodeDeps, assemble: async (...args: Parameters<typeof assemble>) => {
        const result = await assemble(...args);
        db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(clipAssets[1].id, shotIds[0]);
        return result;
      } }, project.id, { episodeId: project.latestEpisode.id })).rejects.toMatchObject({ missingShotOrdinals: [1] });
      expect(createAssetRepository(db).list(project.id, project.latestEpisode.id, 'episode')).toHaveLength(0);
      db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(clipAssets[0].id, shotIds[0]);
      await expect(assembleEpisode({ ...episodeDeps, assemble: async (...args: Parameters<typeof assemble>) => {
        const result = await assemble(...args);
        db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ subtitle: 'Changed while assembling' }), shotIds[0]);
        return result;
      } }, project.id, { episodeId: project.latestEpisode.id })).rejects.toMatchObject({ missingShotOrdinals: [1] });
      expect(createAssetRepository(db).list(project.id, project.latestEpisode.id, 'episode')).toHaveLength(0);
      db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ subtitle: 'Caption for shot 1' }), shotIds[0]);

      const progress: Array<{ phase: 'assembling'; current: number; total: number }> = [];
      const first = await assembleEpisode(episodeDeps, project.id, { episodeId: project.latestEpisode.id, onProgress: (value) => progress.push(value) });
      expect(progress).toEqual([0, 1, 2, 3].map((current) => ({ phase: 'assembling', current, total: 3 })));
      expect(first.durationSeconds).toBeCloseTo(9, 1);
      expect([first.episodeAsset.kind, first.subtitleAsset.kind]).toEqual(['episode', 'subtitle']);
      expect([first.episodeAsset.version, first.subtitleAsset.version]).toEqual([1, 1]);
      expect(first.episodeAsset.durationSeconds).toBeCloseTo(9, 1);
      expect(first.episodeAsset.metadata).toMatchObject({ sourceClipAssetIds: clipAssets.map(({ id }) => id), durations });
      expect(first.subtitleAsset.metadata).toMatchObject({ sourceClipAssetIds: clipAssets.map(({ id }) => id), durations });
      const firstVideoPath = storage.pathForTrustedAsset(first.episodeAsset.id);
      const firstSubtitlePath = storage.pathForTrustedAsset(first.subtitleAsset.id);
      const firstVideoBytes = await readFile(firstVideoPath);
      const firstSubtitleBytes = await readFile(firstSubtitlePath);
      const firstProbe = await probe(firstVideoPath);
      expect(Math.abs(firstProbe.duration - durations.reduce((sum, duration) => sum + duration, 0))).toBeLessThanOrEqual(0.15);
      expect(firstSubtitleBytes.toString()).toContain('Caption for shot 1');
      // the picture and the .srt carry the line, not the speaker label the shot list keeps
      expect(firstSubtitleBytes.toString()).toContain('\nYou look pale.\n');
      expect(firstSubtitleBytes.toString(), 'speaker label burned in').not.toContain('Vale:');

      const noCaptionDirectory = join(directory, 'no-captions');
      const noCaption = await assemble(
        clipAssets.map((asset, index) => ({ path: storage.pathForTrustedAsset(asset.id), durationSeconds: durations[index] })),
        durations.map((durationSeconds) => ({ text: '', durationSeconds })),
        noCaptionDirectory,
      );
      const [captionedFrame, plainFrame] = await Promise.all([decodeFrame(firstVideoPath, 1), decodeFrame(noCaption.videoPath, 1)]);
      expect(captionedFrame).toHaveLength(720 * 1280 * 3);
      expect(plainFrame).toHaveLength(captionedFrame.length);
      const changedRows: number[] = [];
      let lowerThirdChanged = 0;
      for (let pixel = 0; pixel < 720 * 1280; pixel += 1) {
        const offset = pixel * 3;
        const difference = Math.abs(captionedFrame[offset] - plainFrame[offset])
          + Math.abs(captionedFrame[offset + 1] - plainFrame[offset + 1])
          + Math.abs(captionedFrame[offset + 2] - plainFrame[offset + 2]);
        if (difference > 30) {
          const y = Math.floor(pixel / 720);
          changedRows.push(y);
          if (y >= 850) lowerThirdChanged += 1;
        }
      }
      expect(lowerThirdChanged).toBeGreaterThan(100);
      expect(Math.min(...changedRows)).toBeGreaterThanOrEqual(800);
      expect(Math.max(...changedRows)).toBeGreaterThan(850);

      const second = await assembleEpisode(episodeDeps, project.id, { episodeId: project.latestEpisode.id });
      expect([second.episodeAsset.version, second.subtitleAsset.version]).toEqual([2, 2]);
      await expect(readFile(firstVideoPath)).resolves.toEqual(firstVideoBytes);
      await expect(readFile(firstSubtitlePath)).resolves.toEqual(firstSubtitleBytes);
      expect((db.prepare("SELECT count(*) AS count FROM assets WHERE project_id = ? AND kind IN ('episode', 'subtitle')").get(project.id) as { count: number }).count).toBe(4);

      const rowsBeforeTamper = (db.prepare('SELECT count(*) AS count FROM assets').get() as { count: number }).count;
      const filesBeforeTamper = listFiles(assetsRoot);
      db.prepare('UPDATE assets SET local_path = ? WHERE id = ?').run(join(directory, 'source-1.mp4'), clipAssets[0].id);
      await expect(assembleEpisode(episodeDeps, project.id, { episodeId: project.latestEpisode.id })).rejects.toThrow('asset path escapes root');
      expect((db.prepare('SELECT count(*) AS count FROM assets').get() as { count: number }).count).toBe(rowsBeforeTamper);
      expect(listFiles(assetsRoot)).toEqual(filesBeforeTamper);
    } finally {
      db.close();
    }
  });
});
