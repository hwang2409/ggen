import express from 'express';
import { serve } from './support/listen.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createDocumentRepository } from '../src/server/db/repositories/documents.js';
import { createProjectRepository } from '../src/server/db/repositories/projects.js';
import { assembleRouter } from '../src/server/routes/assemble.js';
import { createApp } from '../src/server/index.js';
import { exportRouter } from '../src/server/routes/export.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fixture(scriptTitle = 'Last Delivery', projectTitle?: string) {
  const dir = await mkdtemp(join('/tmp', 'ggen-export-')); dirs.push(dir);
  const db = openDatabase(join(dir, 'db.sqlite')); migrate(db);
  const projects = createProjectRepository(db);
  const project = projects.create({ logline: 'A courier has one last secret.', providerMode: 'mock', targetSeconds: 12 });
  if (projectTitle !== undefined) projects.update(project.id, { title: projectTitle });
  const storage = createAssetStorage(db, join(dir, 'assets'));
  const shotId = crypto.randomUUID();
  db.prepare('INSERT INTO shots (id, project_id, episode_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at) VALUES (?, ?, ?, 1, 2, ?, NULL, NULL, NULL, ?, ?)').run(shotId, project.id, project.latestEpisode.id, '{}', new Date().toISOString(), new Date().toISOString());
  const keyframe = await storage.put(Buffer.from('poster'), { projectId: project.id, shotId, kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', metadata: { referenceAssetIds: [] } });
  db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(keyframe.id, shotId);
  const clip = await storage.put(Buffer.from('clip'), { projectId: project.id, shotId, kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', metadata: { sourceAssetId: keyframe.id } });
  const pair = await storage.putGroup([
    { input: Buffer.from('mp4'), meta: { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4', width: 720, height: 1280, durationSeconds: 2, metadata: { sourceClipAssetIds: [clip.id] } } },
    { input: Buffer.from('srt'), meta: { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip', durationSeconds: 2, metadata: {} } },
  ]);
  const script = createDocumentRepository(db).create(project.id, { kind: 'script', episodeId: project.latestEpisode.id, content: { title: scriptTitle, targetSeconds: 12, hook: { text: 'Run.', tag: 'hook' }, beats: [{ visual: 'Run.' }], cliffhanger: { text: 'The door opens.', tag: 'end' } } });
  createDocumentRepository(db).setStatus(script.id, 'approved');
  return { dir, db, project, storage, clip, pair };
}
function appFor(db: ReturnType<typeof openDatabase>, storage: ReturnType<typeof createAssetStorage>) { const app = express(); app.use(express.json()); app.use('/api', assembleRouter(db, storage)); return app; }

describe('handoff export route', () => {
  it('returns a zip with the complete two-shot provenance set and integer costs', async () => {
    const f = await fixture();
    const timestamp = new Date().toISOString();
    const secondShotId = crypto.randomUUID();
    f.db.prepare('INSERT INTO shots (id, project_id, episode_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at) VALUES (?, ?, ?, 2, 2, ?, NULL, NULL, NULL, ?, ?)').run(secondShotId, f.project.id, f.project.latestEpisode.id, '{}', timestamp, timestamp);
    const characterId = crypto.randomUUID();
    f.db.prepare('INSERT INTO characters (id, project_id, slug, name, description_json, approved_asset_id, stale_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)').run(characterId, f.project.id, 'runner', 'Runner', '{}', timestamp, timestamp);
    const reference = await f.storage.put(Buffer.from('reference'), { projectId: f.project.id, characterId, kind: 'character_ref', provider: 'mock', model: 'fixture', mime: 'image/png', costUsdMicros: 7, metadata: {} });
    const secondKeyframe = await f.storage.put(Buffer.from('second poster'), { projectId: f.project.id, shotId: secondShotId, kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', costUsdMicros: 8, metadata: { referenceAssetIds: [reference.id] } });
    f.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(secondKeyframe.id, secondShotId);
    const endFrame = await f.storage.put(Buffer.from('second end'), { projectId: f.project.id, shotId: secondShotId, kind: 'end_keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', costUsdMicros: 6, metadata: { sourceAssetId: secondKeyframe.id, endState: 'The door is open.', referenceAssetIds: [reference.id] } });
    const secondClip = await f.storage.put(Buffer.from('second clip'), { projectId: f.project.id, shotId: secondShotId, kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', costUsdMicros: 9, metadata: { sourceAssetId: secondKeyframe.id, endSourceAssetId: endFrame.id } });
    f.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ?, approved_clip_asset_id = ? WHERE id = ?').run(secondKeyframe.id, secondClip.id, secondShotId);
    f.db.prepare('UPDATE assets SET stale_at = NULL WHERE id IN (?, ?)').run(secondKeyframe.id, secondClip.id);
    const episode = f.storage.get(f.pair[0].id)!;
    f.db.prepare('UPDATE assets SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...(episode.metadata as object), sourceClipAssetIds: [f.clip.id, secondClip.id] }), episode.id);
    const server = await serve(appFor(f.db, f.storage)); const base = server.url;
    try {
      const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff?episode=1`);
      expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('application/zip'); expect(response.headers.get('content-disposition')).toBe('attachment; filename="last-delivery-v1-handoff.zip"');
      const zip = join(f.dir, 'result.zip'); await writeFile(zip, Buffer.from(await response.arrayBuffer()));
      const listing = await (await import('node:child_process')).execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' });
      expect(listing.trim().split('\n').sort()).toEqual(['episode.mp4', 'metadata.json', 'poster.png', 'subtitles.srt']);
      const metadata = JSON.parse((await (await import('node:child_process')).execFileSync('unzip', ['-p', zip, 'metadata.json'], { encoding: 'utf8' })) as string) as { sourceClipAssetIds: string[]; provenance: Array<{ assetId: string; kind: string; costUsdMicros: number; endSourceAssetId?: string }> };
      // the clip animated toward an end frame names it, and the end frame is listed with the other sources; a plain clip names none
      expect(metadata.provenance.find((asset) => asset.assetId === secondClip.id)).toMatchObject({ endSourceAssetId: endFrame.id });
      expect(metadata.provenance.find((asset) => asset.assetId === f.clip.id)).not.toHaveProperty('endSourceAssetId');
      expect(metadata.provenance.find((asset) => asset.assetId === endFrame.id)).toMatchObject({ kind: 'end_keyframe', costUsdMicros: 6 });
      expect(new Set(metadata.provenance.map((asset) => asset.assetId))).toEqual(new Set([f.clip.id, secondClip.id, (f.storage.get(f.clip.id)!.metadata as { sourceAssetId: string }).sourceAssetId, secondKeyframe.id, endFrame.id, reference.id]));
      expect(metadata.sourceClipAssetIds).toEqual([f.clip.id, secondClip.id]);
      expect(metadata.provenance.every((asset) => Number.isInteger(asset.costUsdMicros))).toBe(true);
      expect((await (await import('node:child_process')).execFileSync('unzip', ['-p', zip, 'poster.png']))).toEqual(Buffer.from('poster'));
    } finally { await server.close(); f.db.close(); }
  });
  it.each([
    ['bounds the slug and removes a cut-off separator', `${'A'.repeat(63)} midnight`, undefined, 'a'.repeat(63)],
    ['names it after a renamed project, like the episode mp4 and srt', 'Last Delivery', 'Night Shift', 'night-shift'],
    ['keeps an ASCII title header unchanged, with no UTF-8 name', 'The Last Delivery: Part 2', undefined, 'the-last-delivery-part-2'],
  ])('%s', async (_label, scriptTitle, projectTitle: string | undefined, expectedSlug) => {
    expect(await handoffDisposition(scriptTitle, projectTitle)).toBe(`attachment; filename="${expectedSlug}-v1-handoff.zip"`);
  });
  it.each([
    ['sanitizes path and header characters, folds accents only in the ASCII name', '../Café \\ "Night"\r\n* | ?', 'cafe-night', 'café-night'],
    ['keeps a CJK script title in the UTF-8 name', '「鐘の路地」', 'project', '鐘の路地'],
    ['keeps emoji, including a joined sequence, in the UTF-8 name', '🔔 Bell / Alley 👩\u200d👧!', 'bell-alley', '🔔-bell-alley-👩\u200d👧'],
    ['drops control, reserved, and path characters from the UTF-8 name', '../鐘\\の"路地"\r\n* | ?<>:', 'project', '鐘-の-路地'],
    ['caps the UTF-8 name at 64 bytes without splitting a character', `${'あ'.repeat(30)}`, 'project', 'あ'.repeat(21)],
    ['caps by bytes without splitting an emoji sequence', `${'a'.repeat(57)}👩\u200d👧`, 'a'.repeat(57), 'a'.repeat(57)],
  ])('%s', async (_label, scriptTitle, asciiSlug, utf8Slug) => {
    const header = await handoffDisposition(scriptTitle);
    const name = `${utf8Slug}-v1-handoff.zip`;
    const expected = name === `${asciiSlug}-v1-handoff.zip` ? `attachment; filename="${name}"` : `attachment; filename="${asciiSlug}-v1-handoff.zip"; filename*=UTF-8''${encodeURIComponent(name)}`;
    expect(header).toBe(expected);
  });
  async function handoffDisposition(scriptTitle: string, projectTitle?: string) {
    const f = await fixture(scriptTitle, projectTitle);
    const server = await serve(appFor(f.db, f.storage));
    try {
      const response = await fetch(`${server.url}/api/projects/${f.project.id}/export/handoff?episode=1`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      return response.headers.get('content-disposition');
    } finally { await server.close(); f.db.close(); }
  }

  it('mounts export through createApp with the configured asset storage', async () => {
    const f = await fixture();
    const server = await serve(createApp({ db: f.db, assetsRoot: join(f.dir, 'assets') }));
    const base = server.url;
    try {
      const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff?episode=1`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/zip');
    } finally {
      await server.close();
      f.db.close();
    }
  });
  it('refuses a stale newest episode instead of exporting an older version', async () => {
    const f = await fixture();
    const newer = await f.storage.putGroup([
      { input: Buffer.from('new episode'), meta: { projectId: f.project.id, episodeId: f.project.latestEpisode.id, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4', width: 720, height: 1280, durationSeconds: 2, metadata: { sourceClipAssetIds: [f.clip.id] } } },
      { input: Buffer.from('new subtitles'), meta: { projectId: f.project.id, episodeId: f.project.latestEpisode.id, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip', durationSeconds: 2, metadata: {} } },
    ]);
    f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), newer[0].id);
    const server = await serve(appFor(f.db, f.storage)); const base = server.url;
    try { expect((await fetch(`${base}/api/projects/${f.project.id}/export/handoff?episode=1`)).status).toBe(409); }
    finally { await server.close(); f.db.close(); }
  });

  it('returns 409 and removes the temp directory when a source becomes stale during zip', async () => {
    const f = await fixture();
    let started!: () => void;
    let release!: () => void;
    const zipStarted = new Promise<void>((resolve) => { started = resolve; });
    const zipRelease = new Promise<void>((resolve) => { release = resolve; });
    const waitFor = async <T>(promise: Promise<T>, message: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 10_000); })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    let zipArgs: string[] = [];
    const server = await serve(express().use(express.json()).use('/api', exportRouter(f.db, f.storage, async (args) => {
      zipArgs = args;
      started();
      await waitFor(zipRelease, 'zip release timed out');
      (await import('node:child_process')).execFileSync('zip', args, { stdio: 'ignore' });
    })));
    const base = server.url;
    const responsePromise = fetch(`${base}/api/projects/${f.project.id}/export/handoff?episode=1`);
    const packaging = responsePromise.then(async (response) => ({ response, body: await response.json() as { error: string } }));
    try {
      await waitFor(zipStarted, 'zip runner did not start within 10 s');
      f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), f.clip.id);
      release();
      const result = await packaging;
      expect(result.response.status).toBe(409);
      expect(result.body).toEqual({ error: 'asset source is no longer current' });
      await expect(import('node:fs/promises').then(({ access }) => access(zipArgs[2]))).rejects.toThrow();
    } finally {
      release();
      await packaging.catch(() => undefined);
      await server.close();
      f.db.close();
    }
  }, 15_000);

  it('refuses an episode when its source clip was replaced and marked stale', async () => {
    const f = await fixture(); f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), f.clip.id);
    const server = await serve(appFor(f.db, f.storage)); const base = server.url;
    try { const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff?episode=1`); expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'asset source is no longer current' }); }
    finally { await server.close(); f.db.close(); }
  });
});

describe('handoff status route', () => {
  /** GET /export/handoff/status through createApp, after `change` edits the fixture. */
  const status = async (change: (f: Awaited<ReturnType<typeof fixture>>) => void, projectId?: string) => {
    const f = await fixture(); change(f);
    const server = await serve(createApp({ db: f.db, assetsRoot: join(f.dir, 'assets') }));
    const base = server.url;
    try { const response = await fetch(`${base}/api/projects/${projectId ?? f.project.id}/export/handoff/status?episode=1`); return { status: response.status, body: await response.json() as unknown }; }
    finally { await server.close(); f.db.close(); }
  };
  const staleAt = new Date().toISOString();
  it('says available for a current cut', async () => {
    expect(await status(() => {})).toEqual({ status: 200, body: { available: true } });
  });
  it('gives the download route\'s reason when a source clip is stale while the episode is current', async () => {
    expect(await status((f) => { f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(staleAt, f.clip.id); }))
      .toEqual({ status: 200, body: { available: false, reason: 'asset source is no longer current' } });
  });
  it('says unavailable for a stale episode', async () => {
    expect(await status((f) => { f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(staleAt, f.pair[0].id); }))
      .toEqual({ status: 200, body: { available: false, reason: 'episode source is no longer current' } });
  });
  it('says unavailable when no episode was assembled', async () => {
    expect(await status((f) => { f.db.prepare("DELETE FROM assets WHERE kind IN ('episode', 'subtitle')").run(); }))
      .toEqual({ status: 200, body: { available: false, reason: 'assemble the episode first' } });
  });
  it('says unavailable when the episode\'s paired subtitle is missing', async () => {
    expect(await status((f) => { f.db.prepare('DELETE FROM assets WHERE id = ?').run(f.pair[1].id); }))
      .toEqual({ status: 200, body: { available: false, reason: 'episode subtitles are no longer current' } });
  });
  it('answers 404 for an unknown project', async () => {
    expect(await status(() => {}, crypto.randomUUID())).toEqual({ status: 404, body: { error: 'project not found' } });
  });
});
