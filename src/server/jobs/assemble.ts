import type Database from 'better-sqlite3';
import { createAssetStorage } from '../assets/storage.js';
import { createAssetRepository, createProjectRepository, createShotRepository } from '../db/repositories/index.js';
import { assembleEpisode } from '../media/episode.js';
import { createJob, getJob, updateJob, type Job } from './store.js';
import type { JobRegistry } from './worker.js';

export function missingApprovedClipOrdinals(db: Database.Database, projectId: string): number[] {
  return (db.prepare(`
    SELECT shots.ordinal FROM shots
    LEFT JOIN assets ON assets.id = shots.approved_clip_asset_id
      AND assets.project_id = shots.project_id
      AND assets.shot_id = shots.id
      AND assets.kind = 'clip'
      AND assets.stale_at IS NULL
    WHERE shots.project_id = ? AND shots.stale_at IS NULL AND assets.id IS NULL
    ORDER BY shots.ordinal
  `).all(projectId) as Array<{ ordinal: number }>).map(({ ordinal }) => ordinal);
}

export function enqueueAssemblyJob(db: Database.Database, projectId: string): Job {
  return db.transaction(() => {
    const existing = db.prepare(`
      SELECT id FROM jobs
      WHERE project_id = ? AND type = 'assemble' AND status IN ('queued', 'running')
      ORDER BY created_at LIMIT 1
    `).get(projectId) as { id: string } | undefined;
    if (existing) return getJob(db, existing.id)!;
    const { count } = db.prepare('SELECT count(*) AS count FROM shots WHERE project_id = ?').get(projectId) as { count: number };
    return createJob(db, { type: 'assemble', projectId, provider: 'local', input: {}, progressTotal: count });
  })();
}

export function registerAssemblyHandler(registry: JobRegistry, assetsRoot?: string): void {
  registry.register('assemble', async (job, context) => {
    const storage = createAssetStorage(context.db, assetsRoot);
    const result = await assembleEpisode({
      projects: createProjectRepository(context.db),
      shots: createShotRepository(context.db),
      assets: createAssetRepository(context.db),
      storage,
    }, job.projectId, {
      onProgress: ({ phase, current, total }) => {
        context.heartbeat(phase);
        updateJob(context.db, job.id, { phase, progressCurrent: current, progressTotal: total });
      },
    });
    return { episodeAssetId: result.episodeAsset.id, subtitleAssetId: result.subtitleAsset.id };
  });
}
