import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Asset, Shot } from '../../src/shared';
import type { Production } from '../../src/client/data/production';
import { batchPlans, shotViews } from '../../src/client/screens/production/model';
import { migrate, openDatabase } from '../../src/server/db';
import { createProjectRepository, createProjectSummaryRepository } from '../../src/server/db/repositories';

const projectId = '00000000-0000-4000-8000-000000000001';
const shotId = '00000000-0000-4000-8000-000000000002';
const asset = (id: string, version: number, staleAt: string | null): Asset => ({
  id, projectId, shotId, characterId: null, kind: 'keyframe', version, staleAt,
  provider: 'mock', model: 'mock/keyframe', sourceUrl: null, mime: 'image/svg+xml', width: 720, height: 1280,
  durationSeconds: null, prompt: null, seed: null, costUsdMicros: 0, metadata: {}, createdAt: `2026-01-0${version + 1}T00:00:00.000Z`,
});
const shot = (approvedKeyframeAssetId: string | null, staleAt: string | null): Shot => ({
  id: shotId, projectId, ordinal: 1, durationSeconds: 3, content: {}, approvedKeyframeAssetId, approvedClipAssetId: null,
  staleAt, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: staleAt ?? '2026-01-01T00:00:00.000Z',
});

describe('production progress parity with dev client behavior', () => {
  it.each([
    ['missing', [], null, null, null, false, false],
    ['approved v1', [asset('v1', 1, null)], 'v1', null, 'v1', true, false],
    ['pending v2', [asset('v1', 1, null), asset('v2', 2, null)], 'v1', null, 'v2', false, false],
    ['stale source with approved v1', [asset('v1', 1, null)], 'v1', '2026-01-04T00:00:00.000Z', 'v1', true, true],
    ['stale source with current pending v2', [asset('v1', 1, null), asset('v2', 2, null)], 'v1', '2026-01-02T12:00:00.000Z', 'v2', false, false],
    ['stale source with stale v2', [asset('v1', 1, null), asset('v2', 2, '2026-01-04T00:00:00.000Z')], 'v1', '2026-01-04T00:00:00.000Z', 'v1', true, true],
  ] as const)('%s', (_name, assets, approvedId, sourceStaleAt, shownId, approved, staleBatch) => {
    const views = shotViews({ shots: [shot(approvedId, sourceStaleAt)], assets: [...assets], jobs: [] } as unknown as Production);
    expect(views[0].keyframe?.id ?? null).toBe(shownId);
    expect(views[0].keyframeApproved).toBe(approved);
    expect(batchPlans(views).staleKeyframes.shots.map((item) => item.id)).toEqual(staleBatch ? [shotId] : []);
  });

  it('counts current pending v2 for a stale source in the server summary too', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-parity-'));
    const db = openDatabase(path.join(directory, 'db.sqlite'));
    try {
      migrate(db);
      const project = createProjectRepository(db).create({ logline: 'source changed', providerMode: 'mock', targetSeconds: 45 });
      db.prepare(`INSERT INTO shots (id, project_id, ordinal, duration_seconds, content_json, stale_at, created_at, updated_at)
        VALUES (?, ?, 1, 3, '{}', ?, ?, ?)`).run(shotId, project.id, '2026-01-04T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      for (const version of [1, 2]) db.prepare(`INSERT INTO assets
        (id, project_id, shot_id, kind, version, provider, local_path, mime_type, cost_usd_micros, created_at)
        VALUES (?, ?, ?, 'keyframe', ?, 'mock', '/tmp/keyframe', 'image/svg+xml', 0, ?)`)
        .run(`v${version}`, project.id, shotId, version, `2026-01-0${version + 1}T00:00:00.000Z`);
      db.prepare("UPDATE shots SET approved_keyframe_asset_id = 'v1' WHERE id = ?").run(shotId);
      expect(createProjectSummaryRepository(db).list()[0]).toMatchObject({ needsReview: 1, stale: 1, keyframesApproved: 1 });
    } finally {
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('invalidates an older approved document when the latest source version is stale', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-parity-'));
    const db = openDatabase(path.join(directory, 'db.sqlite'));
    try {
      migrate(db);
      const project = createProjectRepository(db).create({ logline: 'stale source document', providerMode: 'mock', targetSeconds: 45 });
      for (const [version, status] of [[1, 'approved'], [2, 'stale']] as const) db.prepare(`INSERT INTO documents
        (id, project_id, kind, version, status, content_json, created_at, updated_at)
        VALUES (?, ?, 'bible', ?, ?, '{}', ?, ?)`)
        .run(`document-v${version}`, project.id, version, status, `2026-01-0${version}T00:00:00.000Z`, `2026-01-0${version}T00:00:00.000Z`);
      expect(createProjectSummaryRepository(db).list()[0]).toMatchObject({ stage: 'story', needsReview: 0, stale: 1 });
    } finally {
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
