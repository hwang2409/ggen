import { Router } from 'express';
import type Database from 'better-sqlite3';
import { enqueueAssemblyJob, missingApprovedClipOrdinals } from '../jobs/assemble.js';
import { EpisodeAssemblyError } from '../media/episode.js';
import { exportRouter } from './export.js';
import type { createAssetStorage } from '../assets/storage.js';

export function assembleRouter(db: Database.Database, storage: ReturnType<typeof createAssetStorage>): Router {
  const router = Router();
  router.use(exportRouter(db, storage));

  router.post('/projects/:id/assemble', (request, response) => {
    if (!request.body || Array.isArray(request.body) || typeof request.body !== 'object' || Object.keys(request.body).length !== 0) {
      return response.status(400).json({ error: 'body must be an empty object' });
    }
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(request.params.id)) {
      return response.status(404).json({ error: 'project not found' });
    }
    const missing = missingApprovedClipOrdinals(db, request.params.id);
    if (missing.length) {
      const error = new EpisodeAssemblyError(missing);
      return response.status(409).json({ error: error.message, missingShotOrdinals: error.missingShotOrdinals });
    }
    return response.status(202).json({ job: enqueueAssemblyJob(db, request.params.id) });
  });

  return router;
}
