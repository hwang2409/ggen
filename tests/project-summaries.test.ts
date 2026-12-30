import fs from 'node:fs';
import { serve } from './support/listen.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server';
import { migrate, openDatabase } from '../src/server/db';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository, createProjectRepository,
  createProjectSummaryRepository, createShotRepository, deriveProjectStage,
} from '../src/server/db/repositories';
import { ProjectSummary } from '../src/shared/schema';
import {
  approvedOf as sharedApprovedOf, batchPlans as sharedBatchPlans, castCards as sharedCastCards,
  shotViews as sharedShotViews, stageFromCounts,
} from '../src/shared/progress';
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
    [{}, 'story', 'no draft yet', 'story'],
    [{ documents: 1 }, 'story', 'series guide draft', 'story'],
    // the story is not done until its shot list is approved; the cast tab opens already
    [{ bibleApproved: true }, 'story', 'series guide approved', 'cast'],
    [{ scriptApproved: true, bibleApproved: true }, 'story', 'script approved', 'cast'],
    [{ shotListApproved: true, scriptApproved: true, bibleApproved: true, characters: 2 }, 'cast', 'shot list approved', 'cast'],
    [{ shotListApproved: true, scriptApproved: true, bibleApproved: true }, 'board', 'shot list approved', 'board'],
    [{ shotListApproved: true, scriptApproved: true, bibleApproved: true, characters: 1, charactersApproved: 1 }, 'board', 'shot list approved', 'board'],
    [{ shots: 2, keyframesApproved: 1 }, 'board', '1/2 keyframes', 'board'],
    [{ shots: 2, clipsApproved: 1 }, 'board', '1/2 clips', 'board'],
    [{ shots: 2, clipsApproved: 2 }, 'review', '2/2 clips', 'review'],
    [{ episodeReady: true }, 'review', 'episode assembled', 'review'],
  ])('derives %s as %s (%s)', (overrides, stage, stageLabel, reached) => {
    expect(stageFromCounts({ episodeReady: false, shots: 0, clipsApproved: 0, keyframesApproved: 0, bibleApproved: false, scriptApproved: false, shotListApproved: false, characters: 0, charactersApproved: 0, documents: 0, ...overrides })).toEqual({ stage, stageLabel, reached });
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
      'SELECT * FROM characters WHERE retired_at IS NULL',
      'SELECT * FROM shots WHERE retired_at IS NULL',
      'SELECT * FROM assets',
    ]);
    app.db.close();
  });

  it('serves summaries from the approved route', async () => {
    const app = setup();
    const server = await serve(createApp({ db: app.db, assetsRoot: path.join(os.tmpdir(), `ggen-summary-assets-${crypto.randomUUID()}`) }));
    try {
      const response = await fetch(`${server.url}/api/projects/summaries`);
      expect(response.status).toBe(200);
      const summaries = ProjectSummary.array().parse(await response.json());
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({ projectId: '00000000-0000-4000-8000-000000000001', stage: 'review', episodeReady: true });
    } finally {
      await server.close();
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
    expect(summary).toMatchObject({ stage: 'board', stageLabel: '0/2 keyframes', shots: 2, keyframesApproved: 0, clipsApproved: 0, needsReview: 3, stale: 2 });
    app.db.close();
  });

  it('names the approved script and picks the best still: the episode poster, else the first approved keyframe in shot order', () => {
    const app = setup();
    const project = app.projects.create({ logline: 'a long logline that is not a title', providerMode: 'mock', targetSeconds: 45 });
    const script = (title: string, status: string, version: number) => app.db.prepare(`INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at)
      VALUES (?, ?, 'script', ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), project.id, version, status, JSON.stringify({ title }), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    const summary = () => app.summaries.list()[0];
    expect(summary().scriptTitle).toBeUndefined();
    expect(summary().thumbnailAssetId).toBeUndefined();

    script('Draft Title', 'draft', 1);
    expect(summary().scriptTitle).toBe('Draft Title');
    script('Last Delivery', 'approved', 2);
    script('Newer Draft', 'draft', 3);
    expect(summary().scriptTitle).toBe('Last Delivery');

    const first = insertShot(app.db, project.id);
    insertAsset(app.db, project.id, 'keyframe', { shotId: first }); // made, not approved: not a thumbnail
    const second = insertShot(app.db, project.id);
    const secondKeyframe = insertAsset(app.db, project.id, 'keyframe', { shotId: second });
    app.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(secondKeyframe, second);
    expect(summary().thumbnailAssetId).toBe(secondKeyframe);
    const firstKeyframe = insertAsset(app.db, project.id, 'keyframe', { shotId: first }, 2);
    app.db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(firstKeyframe, first);
    expect(summary().thumbnailAssetId).toBe(firstKeyframe);

    // the assembled episode's poster wins, even when shot 1 has since approved another keyframe
    const posterKeyframe = insertAsset(app.db, project.id, 'keyframe', { shotId: second }, 2);
    const clip = insertAsset(app.db, project.id, 'clip', { shotId: second });
    const episode = insertAsset(app.db, project.id, 'episode', {});
    app.db.prepare('UPDATE assets SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ sourceAssetId: posterKeyframe }), clip);
    app.db.prepare('UPDATE assets SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ sourceClipAssetIds: [clip] }), episode);
    expect(summary().thumbnailAssetId).toBe(posterKeyframe);
    expect(ProjectSummary.parse(summary())).toEqual(summary());

    // never a stale or retired still: a stale episode or poster falls back to the first current approved keyframe
    const stale = (id: string, at: string | null) => app.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(at, id);
    const now = new Date().toISOString();
    stale(episode, now);
    expect(summary().thumbnailAssetId, 'stale episode: its poster is not shown').toBe(firstKeyframe);
    stale(firstKeyframe, now);
    expect(summary().thumbnailAssetId, 'stale approved keyframe: skipped').toBe(secondKeyframe);
    stale(episode, null); stale(firstKeyframe, null);
    stale(posterKeyframe, now);
    expect(summary().thumbnailAssetId, 'stale poster keyframe: not shown').toBe(firstKeyframe);
    stale(posterKeyframe, null);
    expect(summary().thumbnailAssetId).toBe(posterKeyframe);
    // the poster's shot retired after assembly: its keyframe is not shown, even before the episode is marked stale
    app.db.prepare('UPDATE shots SET retired_at = ? WHERE id = ?').run(now, second);
    expect(summary().shots).toBe(1);
    expect(summary().thumbnailAssetId, 'retired shot: its keyframe is not shown').toBe(firstKeyframe);
    // a story change made every still stale (the Night-shift Nurse after a guide change): the assembled episode's poster, not a blank
    stale(firstKeyframe, now); stale(episode, now);
    expect(summary().thumbnailAssetId, 'no current still: the newest episode’s poster').toBe(posterKeyframe);
    app.db.close();
  });

  it('keeps cast available from an approved bible when its latest version is a draft', () => {
    const app = setup();
    const project = app.projects.create({ logline: 'draft after approval', providerMode: 'mock', targetSeconds: 45 });
    insertDocument(app.db, project.id, 'bible', 'approved', 1);
    insertDocument(app.db, project.id, 'bible', 'draft', 2);
    expect(app.summaries.list()[0]).toMatchObject({ stage: 'story', reached: 'cast', needsReview: 1 });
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
    // CastScreen.tsx keeps approved v1 shown until the user selects v2.
    ['character_ref', 'pending', 'board', 0, 0],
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
  ] as const)('matches client gates for %s/%s', (kind, state, reached, needsReview, stale) => {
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
    const summary = app.summaries.list()[0];
    // the gates are the open stage tabs: `reached`
    expect(summary).toMatchObject({ reached, needsReview, stale });

    const workshopData = { characters, references: assets } as WorkshopData;
    const production = { shots, assets, jobs: [] } as unknown as Production;
    const approvedBible = approvedOf(documents, 'bible');
    const cards = castCards(workshopData, {});
    const views = shotViews(production);
    const plans = batchPlans(views);
    expect(approvedBible).toEqual(sharedApprovedOf(documents, 'bible'));
    expect(cards).toEqual(sharedCastCards(workshopData, {}));
    expect(views).toEqual(sharedShotViews(production));
    expect(plans).toEqual(sharedBatchPlans(views));
    expect(summary.needsReview).toBe(
      ['bible', 'script', 'shot_list'].filter((documentKind) => documents.filter((document) => document.kind === documentKind).sort((a, b) => b.version - a.version)[0]?.status === 'draft').length
      + cards.filter((card) => card.awaiting).length
      + views.reduce((count, view) => count + Number(!view.keyframeApproved && view.keyframe !== null) + Number(view.pendingClip !== null), 0),
    );
    if (kind === 'bible' && state !== 'draft' && state !== 'stale') expect(approvedBible).toBeDefined();
    if (state === 'source_changed') {
      expect(views[0]).toMatchObject({ keyframe: expect.objectContaining({ version: 2 }), keyframeApproved: false, stale: true });
      expect(plans.keyframes.shots).toEqual([]);
    }
    if (kind === 'character_ref') expect(summary).toMatchObject({ shots: 0 });
    if (kind === 'keyframe') expect(summary).toMatchObject({ keyframesApproved: state === 'draft' ? 0 : 1, clipsApproved: 0 });
    if (kind === 'clip') expect(summary).toMatchObject({ keyframesApproved: 0, clipsApproved: state === 'draft' ? 0 : 1 });
    app.db.close();
  });

  it('derives stage and label from one aggregate row', () => {
    expect(deriveProjectStage({ episode_ready: 0, shots: 0, clips_approved: 0, keyframes_approved: 0, documents: 1, bible_approved: 1, script_approved: 0, shot_list_approved: 0, characters: 0, characters_approved: 0 }))
      .toEqual({ stage: 'story', stageLabel: 'series guide approved', reached: 'cast' });
    expect(deriveProjectStage({ episode_ready: 1, shots: 2, clips_approved: 2, keyframes_approved: 2, documents: 3, bible_approved: 1, script_approved: 1, shot_list_approved: 1, characters: 1, characters_approved: 1 }))
      .toEqual({ stage: 'review', stageLabel: 'episode assembled', reached: 'review' });
  });

  it('labels story progress by the furthest approved document', () => {
    const app = setup();
    const label = (...documents: [string, string][]) => {
      const project = app.projects.create({ logline: 'labels', providerMode: 'mock', targetSeconds: 45 });
      for (const [kind, status] of documents) insertDocument(app.db, project.id, kind, status);
      return app.summaries.list().find((s) => s.projectId === project.id)!;
    };
    expect(label(['bible', 'draft'])).toMatchObject({ stage: 'story', stageLabel: 'series guide draft' });
    // a draft script and no shot list: still in story (the ux pass saw "2 cast" here), with the cast tab open
    expect(label(['bible', 'approved'], ['script', 'draft'])).toMatchObject({ stage: 'story', reached: 'cast', stageLabel: 'series guide approved' });
    expect(label(['bible', 'approved'], ['script', 'approved'], ['shot_list', 'draft'])).toMatchObject({ stage: 'story', reached: 'cast', stageLabel: 'script approved' });
    expect(label(['bible', 'approved'], ['script', 'approved'], ['shot_list', 'approved'])).toMatchObject({ stageLabel: 'shot list approved' });
    app.db.close();
  });
});
