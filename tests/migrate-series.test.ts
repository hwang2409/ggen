import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import {
  createAssetRepository,
  createDocumentRepository,
  createEpisodeRepository,
  createProjectRepository,
  createShotRepository,
} from '../src/server/db/repositories';
import { createJob } from '../src/server/jobs/store';
import { assembleEpisode } from '../src/server/media/episode';
import { setDocumentStatus } from '../src/server/pipeline/staleness';
import { importSample } from '../src/server/sample';
import { Id } from '../src/shared/schema';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) fs.rmSync(cleanup.pop()!, { recursive: true, force: true });
});

const migrationsDir = path.resolve('src/server/db/migrations');

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makeDbAt0016() {
  const dir = makeTempDir('ggen-migrate-series-');
  const pre0017 = path.join(dir, 'migrations-0016');
  fs.mkdirSync(pre0017);
  for (const file of fs.readdirSync(migrationsDir).filter((entry) => entry.endsWith('.sql') && entry < '0017').sort()) {
    fs.copyFileSync(path.join(migrationsDir, file), path.join(pre0017, file));
  }
  const db = openDatabase(path.join(dir, 'db.sqlite'));
  migrate(db, pre0017);
  return { dir, db };
}

function seedFullProjectAt0016(db: ReturnType<typeof openDatabase>) {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const updatedAt = '2026-01-02T00:00:00.000Z';
  const approvedAt1 = '2026-01-01T01:00:00.000Z';
  const approvedAt2 = '2026-01-01T02:00:00.000Z';
  const approvedAt3 = '2026-01-01T03:00:00.000Z';

  const projectId = randomUUID();
  const secondProjectId = randomUUID();
  db.prepare(`INSERT INTO projects
    (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at)
    VALUES (?, 'Full Series', 'A courier opens the wrong door.', 'Thriller', '[]', 'mock', 45, 'active', ?, ?)`)
    .run(projectId, createdAt, updatedAt);
  db.prepare(`INSERT INTO projects
    (id, title, logline, genre, tropes_json, provider_mode, target_seconds, status, created_at, updated_at)
    VALUES (?, 'Second Series', 'A clock stops at midnight.', 'Mystery', '[]', 'mock', 30, 'active', ?, ?)`)
    .run(secondProjectId, createdAt, updatedAt);

  const bibleV1 = randomUUID();
  const bibleV2 = randomUUID();
  const scriptV1 = randomUUID();
  const scriptV2 = randomUUID();
  const scriptV3 = randomUUID();
  const shotListV1 = randomUUID();

  const insertDoc = db.prepare(`INSERT INTO documents
    (id, project_id, kind, version, status, content_json, story_warnings_json, source_document_id, created_at, updated_at, approved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertDoc.run(bibleV1, projectId, 'bible', 1, 'approved', JSON.stringify(sampleBible), null, null, createdAt, updatedAt, approvedAt1);
  insertDoc.run(bibleV2, projectId, 'bible', 2, 'draft', JSON.stringify(sampleBible), JSON.stringify(['warning-1']), bibleV1, createdAt, updatedAt, null);
  insertDoc.run(scriptV1, projectId, 'script', 1, 'draft', JSON.stringify(sampleScript), null, bibleV1, createdAt, updatedAt, null);
  insertDoc.run(scriptV2, projectId, 'script', 2, 'approved', JSON.stringify(sampleScript), JSON.stringify(['script-warn']), bibleV1, createdAt, updatedAt, approvedAt2);
  insertDoc.run(scriptV3, projectId, 'script', 3, 'draft', JSON.stringify(sampleScript), null, bibleV1, createdAt, updatedAt, null);
  insertDoc.run(shotListV1, projectId, 'shot_list', 1, 'approved', JSON.stringify(sampleShotList), null, scriptV2, createdAt, updatedAt, approvedAt3);

  const characterId = randomUUID();
  const refAssetId = randomUUID();
  db.prepare(`INSERT INTO characters
    (id, project_id, slug, name, kind, description_json, approved_asset_id, created_at, updated_at)
    VALUES (?, ?, 'maren', 'Maren', 'character', '{}', ?, ?, ?)`)
    .run(characterId, projectId, refAssetId, createdAt, updatedAt);

  const shot1Id = randomUUID();
  const shot2Id = randomUUID();
  const retiredShotId = randomUUID();
  const keyframeAssetId = randomUUID();
  const clipAssetId = randomUUID();
  const cutAssetId = randomUUID();
  const subtitleAssetId = randomUUID();

  const insertShot = db.prepare(`INSERT INTO shots
    (id, project_id, shot_key, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, retired_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`);
  insertShot.run(shot1Id, projectId, shot1Id, 1, 3, JSON.stringify(sampleShotList.shots[0]), keyframeAssetId, clipAssetId, null, createdAt, updatedAt);
  insertShot.run(shot2Id, projectId, shot2Id, 2, 4, JSON.stringify(sampleShotList.shots[1]), null, null, null, createdAt, updatedAt);
  insertShot.run(retiredShotId, projectId, retiredShotId, 3, 4, JSON.stringify(sampleShotList.shots[2]), null, null, updatedAt, createdAt, updatedAt);

  const insertAsset = db.prepare(`INSERT INTO assets
    (id, project_id, character_id, shot_id, kind, version, provider, model, local_path, mime_type, cost_usd_micros, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, 1, 'mock', 'mock', ?, ?, 0, '{}', ?)`);
  insertAsset.run(refAssetId, projectId, characterId, null, 'character_ref', 'ref/v1.png', 'image/png', createdAt);
  insertAsset.run(keyframeAssetId, projectId, null, shot1Id, 'keyframe', 'kf/v1.png', 'image/png', createdAt);
  insertAsset.run(clipAssetId, projectId, null, shot1Id, 'clip', 'clip/v1.mp4', 'video/mp4', createdAt);
  insertAsset.run(cutAssetId, projectId, null, null, 'episode', 'ep/v1.mp4', 'video/mp4', createdAt);
  insertAsset.run(subtitleAssetId, projectId, null, null, 'subtitle', 'sub/v1.srt', 'application/x-subrip', createdAt);

  const insertJob = db.prepare(`INSERT INTO jobs
    (id, project_id, type, provider, status, progress_current, progress_total, phase, input_json, created_at, updated_at)
    VALUES (?, ?, ?, 'mock', 'complete', 1, 1, 'complete', ?, ?, ?)`);
  const jobs = {
    bible: randomUUID(),
    refs: randomUUID(),
    script: randomUUID(),
    shotList: randomUUID(),
    captions: randomUUID(),
    keyframes: randomUUID(),
    clips: randomUUID(),
    assemble: randomUUID(),
    otherType: randomUUID(),
  };
  insertJob.run(jobs.bible, projectId, 'pipeline', JSON.stringify({ action: 'bible' }), createdAt, updatedAt);
  insertJob.run(jobs.refs, projectId, 'pipeline', JSON.stringify({ action: 'character-references' }), createdAt, updatedAt);
  insertJob.run(jobs.script, projectId, 'pipeline', JSON.stringify({ action: 'script' }), createdAt, updatedAt);
  insertJob.run(jobs.shotList, projectId, 'pipeline', JSON.stringify({ action: 'shot-list' }), createdAt, updatedAt);
  insertJob.run(jobs.captions, projectId, 'pipeline', JSON.stringify({ action: 'captions' }), createdAt, updatedAt);
  insertJob.run(jobs.keyframes, projectId, 'pipeline', JSON.stringify({ action: 'keyframes' }), createdAt, updatedAt);
  insertJob.run(jobs.clips, projectId, 'pipeline', JSON.stringify({ action: 'clips' }), createdAt, updatedAt);
  insertJob.run(jobs.assemble, projectId, 'assemble', JSON.stringify({ subtitleMode: 'required' }), createdAt, updatedAt);
  insertJob.run(jobs.otherType, projectId, 'maintenance', JSON.stringify({ action: 'script' }), createdAt, updatedAt);

  return {
    projectId,
    secondProjectId,
    createdAt,
    updatedAt,
    docs: { bibleV1, bibleV2, scriptV1, scriptV2, scriptV3, shotListV1 },
    approvedAt: { bibleV1: approvedAt1, scriptV2: approvedAt2, shotListV1: approvedAt3 },
    shots: { shot1Id, shot2Id, retiredShotId },
    assets: { refAssetId, keyframeAssetId, clipAssetId, cutAssetId, subtitleAssetId },
    jobs,
  };
}

describe('0017_series_episodes migration', () => {
  it('migrates a full 0016 project with all rows intact, episode_id backfilled, valid v4 UUIDs, and empty foreign_key_check', () => {
    const { db } = makeDbAt0016();
    try {
      const seed = seedFullProjectAt0016(db);
      migrate(db);

      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

      const episodes = createEpisodeRepository(db);
      const projectEpisodes = episodes.list(seed.projectId);
      const secondEpisodes = episodes.list(seed.secondProjectId);
      expect(projectEpisodes).toHaveLength(1);
      expect(secondEpisodes).toHaveLength(1);

      const ep1 = projectEpisodes[0];
      const secondEp1 = secondEpisodes[0];
      expect(ep1.id).not.toBe(secondEp1.id);
      for (const episode of [ep1, secondEp1]) {
        expect(episode.number).toBe(1);
        expect(episode.memoryDigest).toBeNull();
        expect(episode.createdAt).toBe(seed.createdAt);
        expect(episode.updatedAt).toBe(seed.updatedAt);
        expect(Id.safeParse(episode.id).success).toBe(true);
        expect(episode.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      }

      const docs = db.prepare('SELECT id, kind, version, episode_id, source_document_id, story_warnings_json, approved_at FROM documents WHERE project_id = ?')
        .all(seed.projectId) as Array<{
          id: string; kind: string; version: number; episode_id: string | null;
          source_document_id: string | null; story_warnings_json: string | null; approved_at: string | null;
        }>;
      expect(docs).toHaveLength(6);
      const docById = new Map(docs.map((row) => [row.id, row]));
      expect(docById.get(seed.docs.bibleV1)).toMatchObject({ version: 1, episode_id: null, approved_at: seed.approvedAt.bibleV1, source_document_id: null });
      expect(docById.get(seed.docs.bibleV2)).toMatchObject({ version: 2, episode_id: null, approved_at: null, source_document_id: seed.docs.bibleV1, story_warnings_json: '["warning-1"]' });
      expect(docById.get(seed.docs.scriptV1)).toMatchObject({ version: 1, episode_id: ep1.id, approved_at: null, source_document_id: seed.docs.bibleV1 });
      expect(docById.get(seed.docs.scriptV2)).toMatchObject({ version: 2, episode_id: ep1.id, approved_at: seed.approvedAt.scriptV2, story_warnings_json: '["script-warn"]' });
      expect(docById.get(seed.docs.scriptV3)).toMatchObject({ version: 3, episode_id: ep1.id, approved_at: null });
      expect(docById.get(seed.docs.shotListV1)).toMatchObject({ version: 1, episode_id: ep1.id, approved_at: seed.approvedAt.shotListV1, source_document_id: seed.docs.scriptV2 });

      const shots = db.prepare('SELECT id, episode_id, retired_at FROM shots WHERE project_id = ?')
        .all(seed.projectId) as Array<{ id: string; episode_id: string | null; retired_at: string | null }>;
      expect(shots).toHaveLength(3);
      expect(shots.every((row) => row.episode_id === ep1.id)).toBe(true);
      expect(shots.find((row) => row.id === seed.shots.retiredShotId)?.retired_at).toBe(seed.updatedAt);

      const shotIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shots'")
        .all() as Array<{ name: string; sql: string | null }>;
      expect(shotIndexes.find((idx) => idx.name === 'shots_episode')?.sql).toContain('(episode_id, ordinal)');

      const assets = db.prepare('SELECT id, kind, episode_id FROM assets WHERE project_id = ?')
        .all(seed.projectId) as Array<{ id: string; kind: string; episode_id: string | null }>;
      expect(assets).toHaveLength(5);
      const assetById = new Map(assets.map((row) => [row.id, row]));
      expect(assetById.get(seed.assets.refAssetId)?.episode_id).toBeNull();
      expect(assetById.get(seed.assets.keyframeAssetId)?.episode_id).toBeNull();
      expect(assetById.get(seed.assets.clipAssetId)?.episode_id).toBeNull();
      expect(assetById.get(seed.assets.cutAssetId)?.episode_id).toBe(ep1.id);
      expect(assetById.get(seed.assets.subtitleAssetId)?.episode_id).toBe(ep1.id);

      const assetIndexSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'assets_version_identity'")
        .get() as { sql: string }).sql;
      expect(assetIndexSql).not.toContain('episode_id');

      const jobs = db.prepare('SELECT id, episode_id, input_json FROM jobs WHERE project_id = ?')
        .all(seed.projectId) as Array<{ id: string; episode_id: string | null; input_json: string }>;
      expect(jobs).toHaveLength(9);
      const jobById = new Map(jobs.map((row) => [row.id, row]));
      expect(jobById.get(seed.jobs.bible)?.episode_id).toBeNull();
      expect(jobById.get(seed.jobs.refs)?.episode_id).toBeNull();
      expect(jobById.get(seed.jobs.otherType)?.episode_id).toBeNull();
      expect(jobById.get(seed.jobs.script)?.episode_id).toBe(ep1.id);
      expect(jobById.get(seed.jobs.shotList)?.episode_id).toBe(ep1.id);
      expect(jobById.get(seed.jobs.captions)?.episode_id).toBe(ep1.id);
      expect(jobById.get(seed.jobs.keyframes)?.episode_id).toBe(ep1.id);
      expect(jobById.get(seed.jobs.clips)?.episode_id).toBe(ep1.id);
      expect(jobById.get(seed.jobs.assemble)?.episode_id).toBe(ep1.id);
      for (const row of jobs) {
        expect(JSON.parse(row.input_json)).not.toHaveProperty('episodeId');
        expect(JSON.parse(row.input_json)).not.toHaveProperty('episode');
      }
    } finally {
      db.close();
    }
  });

  it('running migrate(db) twice is a no-op with unchanged row counts and ids', () => {
    const { db } = makeDbAt0016();
    try {
      const seed = seedFullProjectAt0016(db);
      migrate(db);

      const snapshot = () => ({
        episodes: db.prepare('SELECT id, project_id, number FROM episodes ORDER BY project_id, number').all(),
        documents: (db.prepare('SELECT count(*) AS count FROM documents').get() as { count: number }).count,
        shots: (db.prepare('SELECT count(*) AS count FROM shots').get() as { count: number }).count,
        assets: (db.prepare('SELECT count(*) AS count FROM assets').get() as { count: number }).count,
        jobs: (db.prepare('SELECT count(*) AS count FROM jobs').get() as { count: number }).count,
        migrations: (db.prepare('SELECT count(*) AS count FROM schema_migrations').get() as { count: number }).count,
      });

      const before = snapshot();
      expect(before.episodes).toHaveLength(2);
      expect(seed.projectId).toBeTruthy();

      migrate(db);
      expect(snapshot()).toEqual(before);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it('lets a second episode create a script document with episode_id set and the next per-project version', async () => {
    const { dir, db } = makeDbAt0016();
    try {
      const seed = seedFullProjectAt0016(db);
      migrate(db);

      const episodes = createEpisodeRepository(db);
      const documents = createDocumentRepository(db);
      const ep1 = episodes.get(seed.projectId, 1)!;
      const ep2 = episodes.createNext(seed.projectId);
      expect(ep2.number).toBe(2);
      expect(episodes.list(seed.projectId).map((e) => e.number)).toEqual([1, 2]);

      const ep2Script = documents.create(seed.projectId, { kind: 'script', content: sampleScript, episodeId: ep2.id });
      const ep2ScriptNext = documents.create(seed.projectId, { kind: 'script', content: sampleScript, episodeId: ep2.id });
      expect([ep2Script.version, ep2ScriptNext.version]).toEqual([4, 5]);
      expect((db.prepare('SELECT episode_id FROM documents WHERE id = ?').get(ep2Script.id) as { episode_id: string | null }).episode_id).toBe(ep2.id);
      expect((db.prepare('SELECT episode_id FROM documents WHERE id = ?').get(ep2ScriptNext.id) as { episode_id: string | null }).episode_id).toBe(ep2.id);

      const ep1Versions = (db.prepare("SELECT version FROM documents WHERE project_id = ? AND episode_id = ? AND kind = 'script' ORDER BY version")
        .all(seed.projectId, ep1.id) as Array<{ version: number }>).map((row) => row.version);
      expect(ep1Versions).toEqual([1, 2, 3]);

      const now = new Date().toISOString();
      // UNIQUE(project_id, kind, version) stays unchanged across episodes
      expect(() => db.prepare(`INSERT INTO documents
        (id, project_id, episode_id, kind, version, status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, 'script', 1, 'draft', '{}', ?, ?)`).run(randomUUID(), seed.projectId, ep2.id, now, now)).toThrow(/UNIQUE/);

      // episode 2 cut and subtitle assets keep per-project version numbering while storing episode_id
      const storage = createAssetStorage(db, path.join(dir, 'assets'));
      const [ep2Cut, ep2Sub] = await storage.putGroup([
        { input: Buffer.from('mp4'), meta: { projectId: seed.projectId, episodeId: ep2.id, kind: 'episode', provider: 'local', mime: 'video/mp4' } },
        { input: Buffer.from('srt'), meta: { projectId: seed.projectId, episodeId: ep2.id, kind: 'subtitle', provider: 'local', mime: 'application/x-subrip' } },
      ]);
      expect([ep2Cut.version, ep2Sub.version]).toEqual([2, 2]);
      expect((db.prepare('SELECT episode_id FROM assets WHERE id = ?').get(ep2Cut.id) as { episode_id: string | null }).episode_id).toBe(ep2.id);
      expect((db.prepare('SELECT episode_id FROM assets WHERE id = ?').get(ep2Sub.id) as { episode_id: string | null }).episode_id).toBe(ep2.id);
    } finally {
      db.close();
    }
  });

  it('deleting a project with episode 1 succeeds via ON DELETE CASCADE (concept promotion race path)', () => {
    const dir = makeTempDir('ggen-delete-cascade-');
    const db = openDatabase(path.join(dir, 'db.sqlite'));
    try {
      migrate(db);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

      const projects = createProjectRepository(db);
      const episodes = createEpisodeRepository(db);
      const project = projects.create({ logline: 'A staged promotion race.', providerMode: 'mock', targetSeconds: 45 });
      expect(episodes.list(project.id)).toHaveLength(1);

      const result = db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
      expect(result.changes).toBe(1);
      expect(episodes.list(project.id)).toEqual([]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('creates episode 1 on projects.create and sets episode_id across writers and sample import', async () => {
    const dir = makeTempDir('ggen-s1-writers-');
    const db = openDatabase(path.join(dir, 'db.sqlite'));
    try {
      migrate(db);

      importSample(db, path.join(dir, 'sample-assets'));
      const sampleEpisodes = createEpisodeRepository(db).list('00000000-0000-4000-8000-000000000001');
      expect(sampleEpisodes).toHaveLength(1);
      expect(sampleEpisodes[0].number).toBe(1);
      expect((db.prepare("SELECT count(*) AS count FROM shots WHERE project_id = '00000000-0000-4000-8000-000000000001' AND episode_id = ?").get(sampleEpisodes[0].id) as { count: number }).count).toBe(10);
      expect((db.prepare("SELECT count(*) AS count FROM assets WHERE project_id = '00000000-0000-4000-8000-000000000001' AND kind IN ('episode', 'subtitle') AND episode_id = ?").get(sampleEpisodes[0].id) as { count: number }).count).toBe(2);
      expect((db.prepare("SELECT count(*) AS count FROM assets WHERE project_id = '00000000-0000-4000-8000-000000000001' AND kind = 'clip' AND episode_id IS NULL").get() as { count: number }).count).toBe(10);

      const projects = createProjectRepository(db);
      const episodes = createEpisodeRepository(db);
      const documents = createDocumentRepository(db);
      const project = projects.create({ logline: 'A courier finds a second key.', providerMode: 'mock', targetSeconds: 45 });
      const ep1 = episodes.get(project.id, 1);
      expect(ep1).toBeDefined();
      expect(Id.safeParse(ep1!.id).success).toBe(true);

      const bible = documents.create(project.id, { kind: 'bible', content: sampleBible });
      const script = documents.create(project.id, { kind: 'script', episodeId: project.latestEpisode.id, content: sampleScript, sourceDocumentId: bible.id });
      const shotList = documents.create(project.id, { kind: 'shot_list', episodeId: project.latestEpisode.id, content: sampleShotList, sourceDocumentId: script.id });
      expect((db.prepare('SELECT episode_id FROM documents WHERE id = ?').get(bible.id) as { episode_id: string | null }).episode_id).toBeNull();
      expect((db.prepare('SELECT episode_id FROM documents WHERE id = ?').get(script.id) as { episode_id: string | null }).episode_id).toBe(ep1!.id);
      expect((db.prepare('SELECT episode_id FROM documents WHERE id = ?').get(shotList.id) as { episode_id: string | null }).episode_id).toBe(ep1!.id);

      setDocumentStatus(db, shotList.id, 'approved');
      const materializedShots = db.prepare('SELECT id, episode_id FROM shots WHERE project_id = ? ORDER BY ordinal')
        .all(project.id) as Array<{ id: string; episode_id: string | null }>;
      expect(materializedShots.length).toBe(sampleShotList.shots.length);
      expect(materializedShots.every((row) => row.episode_id === ep1!.id)).toBe(true);

      const storage = createAssetStorage(db, path.join(dir, 'assets'));
      for (const shot of materializedShots) {
        const clip = await storage.put(Buffer.from('clip-mp4'), {
          projectId: project.id, shotId: shot.id, kind: 'clip', provider: 'mock', mime: 'video/mp4', durationSeconds: 3,
        });
        db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(clip.id, shot.id);
      }
      const assembled = await assembleEpisode({
        projects,
        shots: createShotRepository(db),
        assets: createAssetRepository(db),
        storage,
        isAssetSourceCurrent: () => true,
        markAssetsStale: () => undefined,
        assemble: async (_clips, _subtitles, outDir) => {
          const videoPath = path.join(outDir, 'cut.mp4');
          const srtPath = path.join(outDir, 'cut.srt');
          fs.writeFileSync(videoPath, 'cut-video');
          fs.writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:03,000\nLine\n');
          return {
            videoPath,
            srtPath,
            probe: { width: 720, height: 1280, duration: 9, formatDuration: 9, audioDuration: 9, codec: 'h264', hasAudio: true, audioCodec: 'aac' },
          };
        },
      }, project.id, { episodeId: project.latestEpisode.id, subtitleMode: 'none' });
      expect((db.prepare('SELECT episode_id FROM assets WHERE id = ?').get(assembled.episodeAsset.id) as { episode_id: string | null }).episode_id).toBe(ep1!.id);
      expect((db.prepare('SELECT episode_id FROM assets WHERE id = ?').get(assembled.subtitleAsset.id) as { episode_id: string | null }).episode_id).toBe(ep1!.id);

      const bibleJob = createJob(db, { episodeId: null, type: 'pipeline', projectId: project.id, provider: 'mock', input: { action: 'bible' } });
      const scriptJob = createJob(db, { episodeId: project.latestEpisode.id, type: 'pipeline', projectId: project.id, provider: 'mock', input: { action: 'script' } });
      const assembleJob = createJob(db, { episodeId: project.latestEpisode.id, type: 'assemble', projectId: project.id, provider: 'local', input: { subtitleMode: 'required' } });
      const otherJob = createJob(db, { episodeId: null, type: 'maintenance', projectId: project.id, provider: 'local', input: { action: 'script' } });
      expect((db.prepare('SELECT episode_id, input_json FROM jobs WHERE id = ?').get(bibleJob.id) as { episode_id: string | null; input_json: string })).toEqual({
        episode_id: null, input_json: JSON.stringify({ action: 'bible' }),
      });
      expect((db.prepare('SELECT episode_id, input_json FROM jobs WHERE id = ?').get(scriptJob.id) as { episode_id: string | null; input_json: string })).toEqual({
        episode_id: ep1!.id, input_json: JSON.stringify({ action: 'script' }),
      });
      expect((db.prepare('SELECT episode_id, input_json FROM jobs WHERE id = ?').get(assembleJob.id) as { episode_id: string | null; input_json: string })).toEqual({
        episode_id: ep1!.id, input_json: JSON.stringify({ subtitleMode: 'required' }),
      });
      expect((db.prepare('SELECT episode_id FROM jobs WHERE id = ?').get(otherJob.id) as { episode_id: string | null }).episode_id).toBeNull();

      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });
});
