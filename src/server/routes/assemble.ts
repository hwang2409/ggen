import { Router } from 'express';
import type Database from 'better-sqlite3';
import { AssembleRequest } from '../../shared/schema/jobs.js';
import { hasReadableCaption } from '../../shared/captions.js';
import { AssemblyModeConflictError, enqueueAssemblyJob, missingApprovedClips } from '../jobs/assemble.js';
import { EpisodeAssemblyError } from '../media/episode.js';
import { getMediaTools, type MediaTools } from '../media/tools.js';
import { exportRouter } from './export.js';
import type { createAssetStorage } from '../assets/storage.js';
import { createProjectWriteGuard } from '../project-writes.js';
import { episodeScope } from '../db/repositories/episodes.js';
import { listed } from '../db/repositories/listed.js';

export function assembleRouter(db: Database.Database, storage: ReturnType<typeof createAssetStorage>, mediaTools: MediaTools = getMediaTools()): Router {
  const router = Router();
  const rejectProjectWrite = createProjectWriteGuard(db);
  router.use(exportRouter(db, storage));

  router.post('/projects/:id/assemble', (request, response) => {
    if (rejectProjectWrite(request.params.id, response)) return;
    const body = AssembleRequest.safeParse(request.body);
    if (!body.success) return response.status(400).json({ error: 'body requires episode and accepts subtitleMode "required" or "none"' });
    const subtitleMode = body.data.subtitleMode ?? 'required';
    if (!mediaTools.ready) return response.status(503).json({ error: mediaTools.error });
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(request.params.id)) {
      return response.status(404).json({ error: 'project not found' });
    }
    const episode = episodeScope(db, request.params.id, body.data.episode);
    const missing = missingApprovedClips(db, request.params.id, episode.id).map(({ ordinal }) => ordinal);
    if (missing.length) {
      const error = new EpisodeAssemblyError(missing);
      return response.status(409).json({ error: error.message, missingShotOrdinals: error.missingShotOrdinals });
    }
    if (subtitleMode === 'required') {
      const contents = db.prepare(`SELECT content_json FROM shots WHERE project_id = ? AND episode_id = ? AND ${listed()} ORDER BY ordinal`).all(request.params.id, episode.id) as Array<{ content_json: string }>;
      if (!hasReadableCaption(contents.map(({ content_json }) => JSON.parse(content_json)))) {
        return response.status(409).json({ error: 'assembly requires at least one readable subtitle or dialogue line' });
      }
    }
    try {
      return response.status(202).json({ job: enqueueAssemblyJob(db, request.params.id, episode.id, subtitleMode) });
    } catch (error) {
      if (error instanceof AssemblyModeConflictError) return response.status(409).json({ error: error.message });
      throw error;
    }
  });

  return router;
}
