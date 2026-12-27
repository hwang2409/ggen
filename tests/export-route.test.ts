import express from 'express';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createDocumentRepository } from '../src/server/db/repositories/documents.js';
import { createProjectRepository } from '../src/server/db/repositories/projects.js';
import { assembleRouter } from '../src/server/routes/assemble.js';
import { createApp } from '../src/server/index.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await mkdtemp(join('/tmp', 'ggen-export-')); dirs.push(dir);
  const db = openDatabase(join(dir, 'db.sqlite')); migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A courier has one last secret.', providerMode: 'mock', targetSeconds: 12 });
  const storage = createAssetStorage(db, join(dir, 'assets'));
  const shotId = crypto.randomUUID();
  db.prepare('INSERT INTO shots (id, project_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at) VALUES (?, ?, 1, 2, ?, NULL, NULL, NULL, ?, ?)').run(shotId, project.id, '{}', new Date().toISOString(), new Date().toISOString());
  const keyframe = await storage.put(Buffer.from('poster'), { projectId: project.id, shotId, kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', metadata: { referenceAssetIds: [] } });
  db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(keyframe.id, shotId);
  const clip = await storage.put(Buffer.from('clip'), { projectId: project.id, shotId, kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', metadata: { sourceAssetId: keyframe.id } });
  const pair = await storage.putGroup([
    { input: Buffer.from('mp4'), meta: { projectId: project.id, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4', width: 720, height: 1280, durationSeconds: 2, metadata: { sourceClipAssetIds: [clip.id] } } },
    { input: Buffer.from('srt'), meta: { projectId: project.id, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip', durationSeconds: 2, metadata: {} } },
  ]);
  const script = createDocumentRepository(db).create(project.id, { kind: 'script', content: { title: 'Last Delivery', targetSeconds: 12, hook: { text: 'Run.', tag: 'hook' }, beats: [{ visual: 'Run.' }], cliffhanger: { text: 'The door opens.', tag: 'end' } } });
  createDocumentRepository(db).setStatus(script.id, 'approved');
  return { dir, db, project, storage, clip, pair };
}
function appFor(db: ReturnType<typeof openDatabase>, storage: ReturnType<typeof createAssetStorage>) { const app = express(); app.use(express.json()); app.use('/api', assembleRouter(db, storage)); return app; }

describe('handoff export route', () => {
  it('returns a zip with the four handoff files and metadata', async () => {
    const f = await fixture(); const server = appFor(f.db, f.storage).listen(0); const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff`);
      expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('application/zip'); expect(response.headers.get('content-disposition')).toContain('a-courier-has-one-last-secret-episode-1-v1-handoff.zip');
      const zip = join(f.dir, 'result.zip'); await writeFile(zip, Buffer.from(await response.arrayBuffer()));
      const listing = await (await import('node:child_process')).execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' });
      expect(listing.trim().split('\n').sort()).toEqual(['episode.mp4', 'metadata.json', 'poster.png', 'subtitles.srt']);
      const metadata = JSON.parse((await (await import('node:child_process')).execFileSync('unzip', ['-p', zip, 'metadata.json'], { encoding: 'utf8' })) as string) as { provenance: Array<{ assetId: string; costUsdMicros: number }> };
      expect(metadata.provenance.map((asset) => asset.assetId)).toEqual([f.clip.id, (f.storage.get(f.clip.id)!.metadata as { sourceAssetId: string }).sourceAssetId]);
      expect(metadata.provenance.every((asset) => Number.isInteger(asset.costUsdMicros))).toBe(true);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); f.db.close(); }
  });
  it('mounts export through createApp with the configured asset storage', async () => {
    const f = await fixture();
    const server = createApp({ db: f.db, assetsRoot: join(f.dir, 'assets') }).listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/zip');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.db.close();
    }
  });
  it('refuses a stale newest episode instead of exporting an older version', async () => {
    const f = await fixture();
    const newer = await f.storage.putGroup([
      { input: Buffer.from('new episode'), meta: { projectId: f.project.id, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4', width: 720, height: 1280, durationSeconds: 2, metadata: { sourceClipAssetIds: [f.clip.id] } } },
      { input: Buffer.from('new subtitles'), meta: { projectId: f.project.id, kind: 'subtitle', provider: 'local', model: 'ffmpeg', mime: 'application/x-subrip', durationSeconds: 2, metadata: {} } },
    ]);
    f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), newer[0].id);
    const server = appFor(f.db, f.storage).listen(0); const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try { expect((await fetch(`${base}/api/projects/${f.project.id}/export/handoff`)).status).toBe(409); }
    finally { await new Promise<void>((resolve) => server.close(() => resolve())); f.db.close(); }
  });

  it('refuses an episode when its source clip was replaced and marked stale', async () => {
    const f = await fixture(); f.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), f.clip.id);
    const server = appFor(f.db, f.storage).listen(0); const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try { const response = await fetch(`${base}/api/projects/${f.project.id}/export/handoff`); expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'asset source is no longer current' }); }
    finally { await new Promise<void>((resolve) => server.close(() => resolve())); f.db.close(); }
  });
});
