import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server';
import { migrate, openDatabase } from '../src/server/db';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository, createProjectRepository,
  createProjectSummaryRepository, createShotRepository, deriveProjectStage,
} from '../src/server/db/repositories';
import { ProjectSummary, type Document, type Asset } from '../src/shared/schema';
import { assetProgress, documentProgress, projectProgress, stageFromCounts } from '../src/shared/progress';
import { approvedOf, castCards, type WorkshopData } from '../src/client/data/workshop';
import { batchPlans, shotViews } from '../src/client/screens/production/model';
import type { Production } from '../src/client/data/production';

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
    VALUES (?, ?, ?, ?, ?, ?, 'mock', '/tmp/asset', 'image/png', 0, ?)`).run(id, projectId, owner.characterId ?? null, owner.shotId ?? null, kind, version, '2026-01-02T00:00:00.000Z');
  return id;
}
function insertShot(db: ReturnType<typeof openDatabase>, projectId: string, approvedKeyframeAssetId: string | null = null, approvedClipAssetId: string | null = null, stale = false) {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO shots (id, project_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, created_at, updated_at)
    VALUES (?, ?, (SELECT count(*) + 1 FROM shots WHERE project_id = ?), 3, '{}', ?, ?, ?, ?, ?)`).run(
    id, projectId, projectId, approvedKeyframeAssetId, approvedClipAssetId, stale ? '2026-01-03T00:00:00.000Z' : null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
  );
  return id;
}

describe('shared progress derivation', () => {
  it.each([
    [{}, 'story', 'no draft yet'],
    [{ documents: 1 }, 'story', 'bible draft'],
    [{ bibleApproved: true }, 'cast', 'bible approved'],
    [{ scriptApproved: true, bibleApproved: true }, 'cast', 'script approved'],
    [{ shotListApproved: true, scriptApproved: true, bibleApproved: true }, 'board', 'shot list approved'],
    [{ shotListApproved: true, scriptApproved: true, bibleApproved: true, characters: 1, charactersApproved: 1 }, 'board', 'shot list approved'],
    [{ shots: 2, keyframesApproved: 1 }, 'board', '1/2 keyframes'],
    [{ shots: 2, clipsApproved: 1 }, 'board', '1/2 clips'],
    [{ shots: 2, clipsApproved: 2 }, 'review', '2/2 clips'],
    [{ episodeReady: true }, 'review', 'episode assembled'],
  ])('derives %s as %s (%s)', (overrides, stage, stageLabel) => {
    expect(stageFromCounts({ episodeReady: false, shots: 0, clipsApproved: 0, keyframesApproved: 0, bibleApproved: false, scriptApproved: false, shotListApproved: false, characters: 0, charactersApproved: 0, documents: 0, ...overrides })).toEqual({ stage, stageLabel });
  });

  it('keeps approved documents while showing a newer draft, and marks stale latest work stale', () => {
    const docs = [
      { kind: 'bible', version: 1, status: 'approved' },
      { kind: 'bible', version: 2, status: 'draft' },
    ] as unknown as Document[];
    expect(documentProgress(docs, 'bible')).toMatchObject({ approved: true, pendingReview: true, state: 'pending review' });
    expect(assetProgress([{ id: 'a', version: 2, staleAt: '2025-01-01T00:00:00.000Z' }] as unknown as Asset[], 'a')).toMatchObject({ stale: true, pendingReview: false, state: 'stale' });
  });
});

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

  it('uses five plain reads regardless of project count', () => {
    const app = setup();
    app.projects.create({ logline: 'one', providerMode: 'mock', targetSeconds: 45 });
    app.projects.create({ logline: 'two', providerMode: 'mock', targetSeconds: 45 });
    const statements: string[] = [];
    const db = {
      prepare(sql: string) {
        statements.push(sql);
        return app.db.prepare(sql);
      },
    } as ReturnType<typeof openDatabase>;
    expect(createProjectSummaryRepository(db).list()).toHaveLength(2);
    expect(statements).toEqual([
      'SELECT id FROM projects ORDER BY created_at DESC',
      'SELECT * FROM documents',
      'SELECT * FROM characters',
      'SELECT * FROM shots',
      'SELECT * FROM assets',
    ]);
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
    const staleKeyframe = insertAsset(app.db, project.id, 'keyframe', { shotId: staleShot });
    app.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), staleKeyframe);
    const currentShot = insertShot(app.db, project.id);
    insertAsset(app.db, project.id, 'keyframe', { shotId: currentShot });
    const summary = app.summaries.list()[0];
    expect(summary).toMatchObject({ stage: 'board', stageLabel: '0/2 keyframes', shots: 2, keyframesApproved: 0, clipsApproved: 0, needsReview: 2, stale: 2 });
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

  it.each([
    // approvedOf in src/client/data/workshop.ts:16 keeps the approved document usable after a newer draft.
    ['bible', 'draft', 'story', 1, 0],
    // approvedOf in src/client/data/workshop.ts:16 makes an approved bible open the cast screen.
    ['bible', 'approved', 'cast', 0, 0],
    // approvedOf in src/client/data/workshop.ts:16 keeps v1 approved while v2 is a draft.
    ['bible', 'pending', 'cast', 1, 0],
    // approvedOf in src/client/data/workshop.ts:16 no longer approves a document marked stale.
    ['bible', 'stale', 'story', 0, 1],
    // approvedOf in src/client/data/workshop.ts:16 uses the newly approved v2.
    ['bible', 'reapproved', 'cast', 0, 0],
    // CastScreen.tsx:111 counts the character approved pointer, not the newest reference.
    ['character_ref', 'draft', 'cast', 1, 0],
    // CastScreen.tsx:111 enables the production path when the pointer is set.
    ['character_ref', 'approved', 'board', 0, 0],
    // CastScreen.tsx:108-111 shows v2 for review but keeps v1 approved.
    ['character_ref', 'pending', 'board', 1, 0],
    // CastScreen.tsx:111 keeps the approved pointer when the source is stale.
    ['character_ref', 'stale', 'board', 0, 1],
    // CastScreen.tsx:111 counts the newly approved v2.
    ['character_ref', 'reapproved', 'board', 0, 0],
    // CastScreen.tsx:105-114 keeps approved v1 while stale v2 is not awaiting review; the character source is stale.
    ['character_ref', 'upstream_stale', 'board', 0, 1],
    // production/model.ts:42-54 has no approved keyframe before the pointer is set.
    ['keyframe', 'draft', 'board', 1, 0],
    // production/model.ts:42-54 uses the approved keyframe pointer.
    ['keyframe', 'approved', 'board', 0, 0],
    // production/model.ts:42-54 exposes v2 as pending while v1 remains approved.
    ['keyframe', 'pending', 'board', 1, 0],
    // production/model.ts:86 keeps stale approved work available for the stale-keyframe action.
    ['keyframe', 'stale', 'board', 0, 1],
    // production/model.ts:42-54 uses the newly approved v2.
    ['keyframe', 'reapproved', 'board', 0, 0],
    // production/model.ts keeps approved v1 for a stale shot when v2 is stale too.
    ['keyframe', 'upstream_stale', 'board', 0, 1],
    // A current v2 stays visible for review when only its source shot is stale, so another paid regeneration is not offered.
    ['keyframe', 'source_changed', 'board', 1, 1],
    // production/model.ts:42-54 has no approved clip before the pointer is set.
    ['clip', 'draft', 'board', 1, 0],
    // production/model.ts:42-54 and assemble.ts use the approved clip pointer.
    ['clip', 'approved', 'review', 0, 0],
    // production/model.ts:54 exposes v2 as pending while assembly still has v1.
    ['clip', 'pending', 'review', 1, 0],
    // production/model.ts:86 keeps stale approved clips available for the stale shot.
    ['clip', 'stale', 'review', 0, 1],
    // production/model.ts:54 uses the newly approved v2.
    ['clip', 'reapproved', 'review', 0, 0],
    // production/model.ts:28-32,80-86 and assemble.ts keep approved v1 for a stale shot; stale v2 is not pending.
    ['clip', 'upstream_stale', 'review', 0, 1],
    // StartScreen.tsx:100 includes archived projects in the summary list.
    ['bible', 'archived', 'cast', 0, 0],
  ] as const)('matches client gates for %s/%s', (kind, state, stage, needsReview, stale) => {
    const app = setup();
    const project = app.projects.create({ logline: `${kind}-${state}`, providerMode: 'mock', targetSeconds: 45 });
    if (state === 'archived') app.db.prepare("UPDATE projects SET status = 'archived' WHERE id = ?").run(project.id);
    if (kind === 'bible') {
      insertDocument(app.db, project.id, 'bible', state === 'draft' ? 'draft' : state === 'stale' ? 'stale' : 'approved');
      if (state === 'pending') insertDocument(app.db, project.id, 'bible', 'draft', 2);
      if (state === 'reapproved') insertDocument(app.db, project.id, 'bible', 'approved', 2);
    } else {
      insertDocument(app.db, project.id, 'bible', 'approved');
      insertDocument(app.db, project.id, 'script', 'approved');
      insertDocument(app.db, project.id, 'shot_list', 'approved');
      if (kind === 'character_ref') {
        const characterId = crypto.randomUUID();
        app.db.prepare(`INSERT INTO characters (id, project_id, slug, name, description_json, created_at, updated_at) VALUES (?, ?, 'hero', 'Hero', '{}', ?, ?)`)
          .run(characterId, project.id, new Date().toISOString(), new Date().toISOString());
        const v1 = insertAsset(app.db, project.id, 'character_ref', { characterId });
        const approved = state !== 'draft';
        if (approved) app.db.prepare('UPDATE characters SET approved_asset_id = ? WHERE id = ?').run(v1, characterId);
        if (state === 'pending' || state === 'upstream_stale') insertAsset(app.db, project.id, 'character_ref', { characterId }, 2);
        if (state === 'reapproved') {
          const v2 = insertAsset(app.db, project.id, 'character_ref', { characterId }, 2);
          app.db.prepare('UPDATE characters SET approved_asset_id = ? WHERE id = ?').run(v2, characterId);
        }
        if (state === 'stale' || state === 'upstream_stale') app.db.prepare('UPDATE characters SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), characterId);
        if (state === 'upstream_stale') app.db.prepare('UPDATE assets SET stale_at = ? WHERE id != ? AND character_id = ?').run(new Date().toISOString(), v1, characterId);
      } else {
        const shot = insertShot(app.db, project.id, null, null, state === 'stale');
        const first = insertAsset(app.db, project.id, kind, { shotId: shot });
        const approved = state !== 'draft';
        app.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ?, approved_clip_asset_id = ? WHERE id = ?')
          .run(kind === 'keyframe' && approved ? first : null, kind === 'clip' && approved ? first : null, shot);
        if (state === 'pending' || state === 'upstream_stale' || state === 'source_changed') {
          insertAsset(app.db, project.id, kind, { shotId: shot }, 2);
        }
        if (state === 'reapproved') {
          const v2 = insertAsset(app.db, project.id, kind, { shotId: shot }, 2);
          app.db.prepare(`UPDATE shots SET approved_${kind === 'keyframe' ? 'keyframe' : 'clip'}_asset_id = ? WHERE id = ?`).run(v2, shot);
        }
        if (state === 'stale') app.db.prepare("UPDATE assets SET stale_at = ? WHERE shot_id = ?").run(new Date().toISOString(), shot);
        if (state === 'upstream_stale' || state === 'source_changed') {
          const changedAt = state === 'source_changed' ? '2026-01-01T12:00:00.000Z' : '2026-01-03T00:00:00.000Z';
          app.db.prepare("UPDATE shots SET stale_at = ?, updated_at = ? WHERE id = ?").run(changedAt, changedAt, shot);
          if (state === 'upstream_stale') app.db.prepare("UPDATE assets SET stale_at = ? WHERE id != ? AND shot_id = ?").run(changedAt, first, shot);
        }
      }
    }
    const documents = createDocumentRepository(app.db).list(project.id);
    const characters = createCharacterRepository(app.db).list(project.id);
    const shots = createShotRepository(app.db).list(project.id);
    const assets = createAssetRepository(app.db).list(project.id);
    const pure = projectProgress({ documents, characters, shots, assets });
    const summary = app.summaries.list()[0];
    expect(summary).toEqual({ projectId: project.id, ...pure });
    expect(pure).toMatchObject({ stage, needsReview, stale });

    const approvedBible = approvedOf(documents, 'bible');
    expect(Boolean(approvedBible)).toBe(documentProgress(documents, 'bible').approved);
    const cards = castCards({ characters, references: assets } as WorkshopData, {});
    expect(cards.filter((card) => card.awaiting)).toHaveLength(
      characters.reduce((count, character) => count + Number(assetProgress(assets.filter((asset) => asset.characterId === character.id), character.approvedAssetId).pendingReview), 0),
    );
    const views = shotViews({ shots, assets, jobs: [] } as unknown as Production);
    const plans = batchPlans(views);
    const pendingShots = views.reduce((count, view) => count + Number(!view.keyframeApproved && view.keyframe !== null) + Number(view.pendingClip !== null), 0);
    expect(pendingShots).toBe(
      shots.reduce((count, shot) => count
        + Number(assetProgress(assets.filter((asset) => asset.shotId === shot.id && asset.kind === 'keyframe'), shot.approvedKeyframeAssetId).pendingReview)
        + Number(assetProgress(assets.filter((asset) => asset.shotId === shot.id && asset.kind === 'clip'), shot.approvedClipAssetId).pendingReview), 0),
    );
    if (state === 'source_changed') {
      expect(views[0]).toMatchObject({ keyframe: expect.objectContaining({ version: 2 }), keyframeApproved: false, stale: true });
      expect(plans.staleKeyframes.shots).toEqual([]);
    }
    if (kind === 'character_ref') expect(summary).toMatchObject({ shots: 0 });
    if (kind === 'keyframe') expect(summary).toMatchObject({ keyframesApproved: state === 'draft' ? 0 : 1, clipsApproved: 0 });
    if (kind === 'clip') expect(summary).toMatchObject({ keyframesApproved: 0, clipsApproved: state === 'draft' ? 0 : 1 });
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
