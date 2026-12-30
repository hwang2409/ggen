import { createProjectRepository } from '../db/repositories/projects.js';
import { queryEpisode } from './episode.js';
import { Router } from 'express';
import type Database from 'better-sqlite3';
import type { createAssetStorage } from '../assets/storage.js';
import { createHandoffPackage, HandoffError, handoffStatus, type ZipRunner } from '../export/handoff.js';
export function exportRouter(db: Database.Database, storage: ReturnType<typeof createAssetStorage>, zipRunner?: ZipRunner): Router {
  const router = Router();
  const projects = createProjectRepository(db);
  router.get('/projects/:id/export/handoff/status', (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'project not found' });
    const episode = queryEpisode(db, request.params.id, request.query.episode);
    try { response.json(handoffStatus(db, storage, request.params.id, episode.id)); }
    catch (error) { if (error instanceof HandoffError) return response.status(error.status).json({ error: error.message }); return response.status(500).json({ error: 'handoff status failed' }); }
  });
  router.get('/projects/:id/export/handoff', async (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'project not found' });
    const episode = queryEpisode(db, request.params.id, request.query.episode);
    try {
      const handoff = await createHandoffPackage(db, storage, request.params.id, episode.id, zipRunner);
      response.status(200).type('application/zip').set('Content-Disposition', `attachment; filename="${handoff.filename}"`).set('Content-Length', String(handoff.size));
      response.on('close', () => { void handoff.cleanup(); });
      response.on('finish', () => { void handoff.cleanup(); });
      response.sendFile(handoff.path, (error) => { if (error && !response.headersSent) response.status(500).json({ error: 'handoff download failed' }); void handoff.cleanup(); });
    } catch (error) { if (error instanceof HandoffError) return response.status(error.status).json({ error: error.message }); return response.status(500).json({ error: 'handoff export failed' }); }
  });
  return router;
}
