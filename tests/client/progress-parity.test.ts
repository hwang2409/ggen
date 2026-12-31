import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Production } from '../../src/client/data/production';
import { approvedOf as clientApprovedOf, castCards as clientCastCards, type WorkshopData } from '../../src/client/data/workshop';
import { batchPlans as clientBatchPlans, shotViews as clientShotViews } from '../../src/client/screens/production/model';
import { migrate, openDatabase } from '../../src/server/db';
import {
  createAssetRepository, createCharacterRepository, createDocumentRepository, createProjectRepository,
  createProjectSummaryRepository, createShotRepository,
} from '../../src/server/db/repositories';
import { approvedOf, batchPlans, castCards, shotViews } from '../../src/shared/progress';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

function setup(logline: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-parity-'));
  directories.push(directory);
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  migrate(db);
  const project = createProjectRepository(db).create({ logline, providerMode: 'mock', targetSeconds: 45 });
  return { db, project };
}

function insertAsset(db: ReturnType<typeof openDatabase>, projectId: string, id: string, kind: string, version: number, owner: { characterId?: string; shotId?: string }, createdAt: string) {
  db.prepare(`INSERT INTO assets
    (id, project_id, character_id, shot_id, kind, version, provider, local_path, mime_type, cost_usd_micros, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'mock', '/tmp/asset', 'image/png', 0, ?)`)
    .run(id, projectId, owner.characterId ?? null, owner.shotId ?? null, kind, version, createdAt);
}

describe('shared progress keeps dev client behavior', () => {
  it('shows approved cast v1 without offering current unapproved v2 for review', () => {
    const { db, project } = setup('approved cast');
    const characterId = crypto.randomUUID();
    const v1 = crypto.randomUUID();
    const v2 = crypto.randomUUID();
    db.prepare(`INSERT INTO characters (id, project_id, slug, name, description_json, created_at, updated_at)
      VALUES (?, ?, 'hero', 'Hero', '{}', ?, ?)`).run(characterId, project.id, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    insertAsset(db, project.id, v1, 'character_ref', 1, { characterId }, '2026-01-02T00:00:00.000Z');
    insertAsset(db, project.id, v2, 'character_ref', 2, { characterId }, '2026-01-03T00:00:00.000Z');
    db.prepare('UPDATE characters SET approved_asset_id = ? WHERE id = ?').run(v1, characterId);

    const data = {
      characters: createCharacterRepository(db).list(project.id),
      references: createAssetRepository(db).list(project.id, project.latestEpisode.id),
    } as WorkshopData;
    const shared = castCards(data, {});
    const client = clientCastCards(data, {});
    expect(shared).toEqual(client);
    expect(client[0]).toMatchObject({ shown: { id: v1, version: 1 }, awaiting: false });
    expect(createProjectSummaryRepository(db).list()[0]).toMatchObject({ needsReview: 0 });
    db.close();
  });

  it('keeps approved bible v1 and the cast stage when latest v2 is stale', () => {
    const { db, project } = setup('stale bible');
    const v1 = crypto.randomUUID();
    const v2 = crypto.randomUUID();
    for (const [id, version, status] of [[v1, 1, 'approved'], [v2, 2, 'stale']] as const) {
      db.prepare(`INSERT INTO documents (id, project_id, kind, version, status, content_json, created_at, updated_at)
        VALUES (?, ?, 'bible', ?, ?, '{}', ?, ?)`).run(id, project.id, version, status, `2026-01-0${version}T00:00:00.000Z`, `2026-01-0${version}T00:00:00.000Z`);
    }
    const documents = createDocumentRepository(db).list(project.id, project.latestEpisode.id);
    expect(approvedOf(documents, 'bible')).toEqual(clientApprovedOf(documents, 'bible'));
    expect(clientApprovedOf(documents, 'bible')?.id).toBe(v1);
    expect(createProjectSummaryRepository(db).list()[0]).toMatchObject({ stage: 'story', reached: 'cast', needsReview: 0, stale: 1 });
    db.close();
  });

  it('keeps the current v2 review visible after its source shot changed', () => {
    const { db, project } = setup('changed shot');
    const shotId = crypto.randomUUID();
    const v1 = crypto.randomUUID();
    const v2 = crypto.randomUUID();
    db.prepare(`INSERT INTO shots
      (id, project_id, episode_id, ordinal, duration_seconds, content_json, stale_at, created_at, updated_at)
      VALUES (?, ?, ?, 1, 3, '{"castSlugs":[]}', ?, ?, ?)`)
      .run(shotId, project.id, project.latestEpisode.id, '2026-01-02T12:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-02T12:00:00.000Z');
    insertAsset(db, project.id, v1, 'keyframe', 1, { shotId }, '2026-01-02T00:00:00.000Z');
    insertAsset(db, project.id, v2, 'keyframe', 2, { shotId }, '2026-01-03T00:00:00.000Z');
    db.prepare('UPDATE shots SET approved_keyframe_asset_id = ? WHERE id = ?').run(v1, shotId);

    const production = {
      shots: createShotRepository(db).list(project.id, project.latestEpisode.id),
      assets: createAssetRepository(db).list(project.id, project.latestEpisode.id),
      characters: [],
      jobs: [],
    } as unknown as Production;
    const sharedViews = shotViews(production);
    const clientViews = clientShotViews(production);
    expect(sharedViews).toEqual(clientViews);
    expect(clientViews[0]).toMatchObject({ keyframe: { id: v2, version: 2 }, keyframeApproved: false, stale: true });
    expect(batchPlans(sharedViews)).toEqual(clientBatchPlans(clientViews));
    expect(clientBatchPlans(clientViews).keyframes.shots).toEqual([]);
    expect(createProjectSummaryRepository(db).list()[0]).toMatchObject({ needsReview: 1, stale: 1, keyframesApproved: 1 });
    db.close();
  });

  it('takes clip currency from the server: a clip the server says assembly would not cut is a stale clip to redo', () => {
    const shot = { id: 'shot-1', ordinal: 1, staleAt: null, approvedKeyframeAssetId: 'kf-1', approvedClipAssetId: 'clip-1', updatedAt: '2026-01-02T00:00:00.000Z', clipCurrent: false, content: { action: 'Ava waits.', castSlugs: [] } };
    const assets = [
      { id: 'kf-1', shotId: 'shot-1', kind: 'keyframe', version: 1, staleAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
      // not marked stale, yet the server's rule says it is not current (an older clip that does not name its keyframe)
      { id: 'clip-1', shotId: 'shot-1', kind: 'clip', version: 1, staleAt: null, createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const views = shotViews({ shots: [shot], assets, characters: [], jobs: [] } as unknown as Production);
    expect(views[0].clipCurrent, 'the board follows the server, not the stale mark').toBe(false);
    expect(batchPlans(views).clips.shots.map((s) => s.id)).toEqual(['shot-1']);
  });
});
