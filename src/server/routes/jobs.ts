import { Router } from 'express';
import type Database from 'better-sqlite3';
import {
  AttemptReconcileConflictError, getJob, getProjectJobs, reconcileAttempt, requestCancellation,
} from '../jobs/index.js';
import { queryEpisode } from './episode.js';
import { createProjectWriteGuard } from '../project-writes.js';

export function jobsRouter(db: Database.Database): Router {
  const router = Router();
  const rejectProjectWrite = createProjectWriteGuard(db);

  router.get('/jobs/:id', (request, response) => {
    const job = getJob(db, request.params.id);
    return job ? response.json(job) : response.status(404).json({ error: 'job not found' });
  });

  router.get('/projects/:id/jobs', (request, response) => {
    const { id } = request.params;
    const episodeId = request.query.episode === undefined ? null : queryEpisode(db, id, request.query.episode).id;
    return response.json(getProjectJobs(db, id, episodeId));
  });

  router.post('/jobs/:id/cancel', (request, response) => {
    const owner = db.prepare('SELECT project_id FROM jobs WHERE id = ?').get(request.params.id) as { project_id: string } | undefined;
    if (owner && rejectProjectWrite(owner.project_id, response)) return;
    const job = requestCancellation(db, request.params.id);
    return job ? response.status(202).json({ jobId: job.id, status: job.status }) : response.status(404).json({ error: 'job not found' });
  });

  router.post('/attempts/:id/reconcile', (request, response) => {
    const owner = db.prepare('SELECT jobs.project_id FROM generation_attempts JOIN jobs ON jobs.id = generation_attempts.job_id WHERE generation_attempts.id = ?').get(request.params.id) as { project_id: string } | undefined;
    if (owner && rejectProjectWrite(owner.project_id, response)) return;
    if (!owner) {
      return response.status(404).json({ error: 'attempt not found' });
    }
    const body = request.body as Record<string, unknown>;
    if ((body.action !== 'release' && body.action !== 'settle') || typeof body.reason !== 'string' || !body.reason.trim()) {
      return response.status(400).json({ error: 'action and non-empty reason are required' });
    }
    if (body.action === 'settle' && (typeof body.actualUsdMicros !== 'number' || !Number.isSafeInteger(body.actualUsdMicros) || body.actualUsdMicros < 0)) {
      return response.status(400).json({ error: 'settle requires a non-negative integer actualUsdMicros' });
    }
    try {
      const attempt = reconcileAttempt(db, request.params.id, body.action === 'release'
        ? { action: 'release', reason: body.reason }
        : { action: 'settle', actualUsdMicros: body.actualUsdMicros as number, reason: body.reason });
      return response.json({ attemptId: attempt.id, jobId: attempt.jobId, state: attempt.state });
    } catch (error) {
      if (error instanceof AttemptReconcileConflictError) return response.status(409).json({ error: error.message });
      if (error instanceof TypeError) return response.status(400).json({ error: error.message });
      throw error;
    }
  });

  return router;
}
