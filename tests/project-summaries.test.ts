import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server';
import { migrate, openDatabase } from '../src/server/db';
import { createProjectRepository, createProjectSummaryRepository, deriveProjectStage } from '../src/server/db/repositories';
import { ProjectSummary } from '../src/shared/schema';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-summary-'));
  directories.push(directory);
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  migrate(db);
  return { db, projects: createProjectRepository(db), summaries: createProjectSummaryRepository(db) };
}

function insertDocument(db: ReturnType<typeof openDatabase>, projectId: string, kind: string, status: string, version = 1) {
  db.prepare(`INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`).run(crypto.randomUUID(), projectId, kind, version, status, new Date().toISOString(), new Date().toISOString());
}
function insertAsset(db: ReturnType<typeof openDatabase>, projectId: string, kind: string, owner: { characterId?: string; shotId?: string }, version = 1) {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO assets (id, project_id, character_id, shot_id, kind, version, provider, local_path, mime_type, cost_usd_micros, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'mock', '/tmp/asset', 'image/png', 0, ?)`).run(id, projectId, owner.characterId ?? null, owner.shotId ?? null, kind, version, new Date().toISOString());
  return id;
}
function insertShot(db: ReturnType<typeof openDatabase>, projectId: string, approvedKeyframeAssetId: string | null = null, approvedClipAssetId: string | null = null, stale = false) {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO shots (id, project_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at)
    VALUES (?, ?, (SELECT count(*) + 1 FROM shots WHERE project_id = ?), 3, '{}', ?, ?, ?, ?, ?)`).run(
    id, projectId, projectId, approvedKeyframeAssetId, approvedClipAssetId, stale ? new Date().toISOString() : null, new Date().toISOString(), new Date().toISOString(),
  );
  return id;
}

describe('project summaries', () => {
  it('lists an empty database and every progress state without per-project reads', () => {
    const empty = setup();
    expect(empty.summaries.list()).toEqual([]);
    empty.db.close();

    const app = setup();
    const fresh = app.projects.create({ logline: 'fresh', providerMode: 'mock', targetSeconds: 45 });
    const story = app.projects.create({ logline: 'story', providerMode: 'mock', targetSeconds: 45 });
    insertDocument(app.db, story.id, 'bible', 'approved');
    insertDocument(app.db, story.id, 'script', 'approved');
    insertDocument(app.db, story.id, 'shot_list', 'approved');
    const characterId = crypto.randomUUID();
    app.db.prepare(`INSERT INTO characters (id, project_id, slug, name, description_json, created_at, updated_at) VALUES (?, ?, 'hero', 'Hero', '{}', ?, ?)`).run(characterId, story.id, new Date().toISOString(), new Date().toISOString());
    const reference = insertAsset(app.db, story.id, 'character_ref', { characterId });
    app.db.prepare('UPDATE characters SET approved_asset_id = ? WHERE id = ?').run(reference, characterId);
    const shot = insertShot(app.db, story.id);
    const keyframe = insertAsset(app.db, story.id, 'keyframe', { shotId: shot });
    app.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(keyframe, shot);
    const clip = insertAsset(app.db, story.id, 'clip', { shotId: shot });
    app.db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(clip, shot);
    insertAsset(app.db, story.id, 'episode', {});
    const archived = app.projects.create({ logline: 'archived', providerMode: 'mock', targetSeconds: 45 });
    app.db.prepare("UPDATE projects SET status = 'archived' WHERE id = ?").run(archived.id);

    const summaries = app.summaries.list();
    expect(summaries).toHaveLength(3);
    expect(ProjectSummary.array().parse(summaries)).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectId: fresh.id, stage: 'story', stageLabel: 'no draft yet', needsReview: 0, shots: 0, episodeReady: false }),
      expect.objectContaining({ projectId: story.id, stage: 'review', stageLabel: 'episode assembled', shots: 1, keyframesApproved: 1, clipsApproved: 1, episodeReady: true }),
      expect.objectContaining({ projectId: archived.id, stage: 'story' }),
    ]));
    app.db.close();
  });

  it('serves summaries from the approved route', async () => {
    const app = setup();
    const server = createApp({ db: app.db, assetsRoot: path.join(os.tmpdir(), `ggen-summary-assets-${crypto.randomUUID()}`) }).listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects/summaries`);
      expect(response.status).toBe(200);
      expect(ProjectSummary.array().parse(await response.json())).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('counts ready but unapproved outputs and stale source rows', () => {
    const app = setup();
    const project = app.projects.create({ logline: 'partial', providerMode: 'mock', targetSeconds: 45 });
    insertDocument(app.db, project.id, 'bible', 'stale');
    insertDocument(app.db, project.id, 'script', 'draft');
    const staleShot = insertShot(app.db, project.id, null, null, true);
    insertAsset(app.db, project.id, 'keyframe', { shotId: staleShot });
    const currentShot = insertShot(app.db, project.id);
    insertAsset(app.db, project.id, 'keyframe', { shotId: currentShot });
    const summary = app.summaries.list()[0];
    expect(summary).toMatchObject({ stage: 'board', stageLabel: '0/2 keyframes', shots: 2, keyframesApproved: 0, clipsApproved: 0, needsReview: 3, stale: 2 });
    app.db.close();
  });

  it('keeps cast available from an approved bible when its latest version is a draft', () => {
    const app = setup();
    const project = app.projects.create({ logline: 'draft after approval', providerMode: 'mock', targetSeconds: 45 });
    insertDocument(app.db, project.id, 'bible', 'approved', 1);
    insertDocument(app.db, project.id, 'bible', 'draft', 2);
    expect(app.summaries.list()[0]).toMatchObject({ stage: 'cast', needsReview: 1 });
    app.db.close();
  });

  it('derives stage and label from one aggregate row', () => {
    expect(deriveProjectStage({ episode_ready: 0, shots: 0, clips_approved: 0, keyframes_approved: 0, documents: 1, bible_approved: 1, script_approved: 0, shot_list_approved: 0, characters: 0, characters_approved: 0 }))
      .toEqual({ stage: 'cast', stageLabel: 'bible approved' });
    expect(deriveProjectStage({ episode_ready: 1, shots: 2, clips_approved: 2, keyframes_approved: 2, documents: 3, bible_approved: 1, script_approved: 1, shot_list_approved: 1, characters: 1, characters_approved: 1 }))
      .toEqual({ stage: 'review', stageLabel: 'episode assembled' });
  });

  it('labels story progress by the furthest approved document', () => {
    const app = setup();
    const label = (...documents: [string, string][]) => {
      const project = app.projects.create({ logline: 'labels', providerMode: 'mock', targetSeconds: 45 });
      for (const [kind, status] of documents) insertDocument(app.db, project.id, kind, status);
      return app.summaries.list().find((s) => s.projectId === project.id)!;
    };
    expect(label(['bible', 'draft'])).toMatchObject({ stage: 'story', stageLabel: 'bible draft' });
    expect(label(['bible', 'approved'], ['script', 'draft'])).toMatchObject({ stage: 'cast', stageLabel: 'bible approved' });
    expect(label(['bible', 'approved'], ['script', 'approved'], ['shot_list', 'draft'])).toMatchObject({ stage: 'cast', stageLabel: 'script approved' });
    expect(label(['bible', 'approved'], ['script', 'approved'], ['shot_list', 'approved'])).toMatchObject({ stageLabel: 'shot list approved' });
    app.db.close();
  });
});
