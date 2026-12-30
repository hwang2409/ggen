import type Database from 'better-sqlite3';
import { SubtitleMode, type SubtitleMode as SubtitleModeType } from '../../shared/captions.js';
import { createAssetStorage } from '../assets/storage.js';
import { createAssetRepository, createProjectRepository, createShotRepository } from '../db/repositories/index.js';
import { assemble as assembleMedia } from '../media/assembly.js';
import { assembleEpisode } from '../media/episode.js';
import { getMediaTools, type MediaTools } from '../media/tools.js';
import { isAssetSourceCurrent } from '../pipeline/staleness.js';
import { createJob, getJob, updateJob, type Job } from './store.js';
import type { JobRegistry } from './worker.js';
import { listed } from '../db/repositories/listed.js';

/** listed shots, in timeline order, whose approved clip assembly could not cut now; the id finds the shot, the ordinal names it */
export function missingApprovedClips(db: Database.Database, projectId: string, episodeId: string): Array<{ id: string; ordinal: number }> {
  const shots = db.prepare(`SELECT id, ordinal, approved_clip_asset_id FROM shots
    WHERE project_id = ? AND episode_id = ? AND ${listed()} ORDER BY ordinal`).all(projectId, episodeId) as Array<{
      id: string;
      ordinal: number;
      approved_clip_asset_id: string | null;
    }>;
  const assets = createAssetRepository(db);
  return shots.filter((shot) => {
    if (!shot.approved_clip_asset_id) return true;
    const asset = assets.get(shot.approved_clip_asset_id);
    return !asset || asset.projectId !== projectId || asset.shotId !== shot.id || asset.kind !== 'clip'
      || !isAssetSourceCurrent(db, asset.id);
  }).map(({ id, ordinal }) => ({ id, ordinal }));
}

export class AssemblyModeConflictError extends Error {
  constructor() { super('another assembly job is running with a different subtitle mode'); this.name = 'AssemblyModeConflictError'; }
}

export function enqueueAssemblyJob(db: Database.Database, projectId: string, episodeId: string, subtitleMode: SubtitleModeType = 'required'): Job {
  return db.transaction(() => {
    const existing = db.prepare(`
      SELECT id, input_json FROM jobs
      WHERE project_id = ? AND episode_id = ? AND type = 'assemble' AND status IN ('queued', 'running', 'recovering', 'cancel_requested')
      ORDER BY created_at LIMIT 1
    `).get(projectId, episodeId) as { id: string; input_json: string } | undefined;
    if (existing) {
      const activeMode = SubtitleMode.parse((JSON.parse(existing.input_json) as { subtitleMode?: unknown }).subtitleMode ?? 'required');
      if (activeMode !== subtitleMode) throw new AssemblyModeConflictError();
      return getJob(db, existing.id)!;
    }
    const { count } = db.prepare(`SELECT count(*) AS count FROM shots WHERE project_id = ? AND episode_id = ? AND ${listed()}`).get(projectId, episodeId) as { count: number };
    return createJob(db, { type: 'assemble', projectId, episodeId, provider: 'local', input: { subtitleMode }, progressTotal: count });
  })();
}

export function registerAssemblyHandler(registry: JobRegistry, assetsRoot?: string, mediaTools: MediaTools = getMediaTools()): void {
  registry.register('assemble', async (job, context) => {
    if (!job.episodeId) throw new Error('assembly job requires an episode');
    const storage = createAssetStorage(context.db, assetsRoot);
    const subtitleMode = SubtitleMode.parse((job.input as { subtitleMode?: unknown }).subtitleMode ?? 'required');
    const result = await assembleEpisode({
      projects: createProjectRepository(context.db),
      shots: createShotRepository(context.db),
      assets: createAssetRepository(context.db),
      storage,
      isAssetSourceCurrent: (assetId) => isAssetSourceCurrent(context.db, assetId),
      markAssetsStale: (assetIds) => {
        const timestamp = new Date().toISOString();
        const mark = context.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?');
        for (const assetId of assetIds) mark.run(timestamp, assetId);
      },
      assemble: (clips, subtitles, outDir, onProgress) => assembleMedia(clips, subtitles, outDir, onProgress, mediaTools),
    }, job.projectId, {
      episodeId: job.episodeId,
      subtitleMode,
      onProgress: ({ phase, current, total }) => {
        context.heartbeat(phase);
        updateJob(context.db, job.id, { phase, progressCurrent: current, progressTotal: total });
      },
    });
    return { episodeAssetId: result.episodeAsset.id, subtitleAssetId: result.subtitleAsset.id };
  });
}
