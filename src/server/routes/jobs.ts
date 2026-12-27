import { Router } from 'express';
import type Database from 'better-sqlite3';
import {
  AttemptReconcileConflictError, createJob, getJob, getProjectJobs, reconcileAttempt, requestCancellation,
} from '../jobs/index.js';

export function jobsRouter(db: Database.Database): Router {
  const router = Router();

  router.post('/projects/:id/jobs', (request, response) => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(request.params.id)) return response.status(404).json({ error: 'project not found' });
    const body = request.body as Record<string, unknown>;
    if (typeof body.type !== 'string' || !body.type || typeof body.provider !== 'string' || !body.provider) {
      return response.status(400).json({ error: 'type and provider are required' });
    }
    if (body.progressTotal !== undefined && (typeof body.progressTotal !== 'number' || !Number.isSafeInteger(body.progressTotal) || body.progressTotal < 0)) {
      return response.status(400).json({ error: 'progressTotal must be a non-negative integer' });
    }
    const job = createJob(db, {
      type: body.type,
      projectId: request.params.id,
      provider: body.provider,
      input: body.input ?? {},
      progressTotal: typeof body.progressTotal === 'number' ? body.progressTotal : undefined,
    });
    return response.status(202).json({ jobId: job.id });
  });

  router.get('/jobs/:id', (request, response) => {
    const job = getJob(db, request.params.id);
    return job ? response.json(job) : response.status(404).json({ error: 'job not found' });
  });

  router.get('/projects/:id/jobs', (request, response) => response.json(getProjectJobs(db, request.params.id)));

  router.post('/jobs/:id/cancel', (request, response) => {
    const job = requestCancellation(db, request.params.id);
    return job ? response.status(202).json({ jobId: job.id, status: job.status }) : response.status(404).json({ error: 'job not found' });
  });

  router.post('/attempts/:id/reconcile', (request, response) => {
    if (!db.prepare('SELECT 1 FROM generation_attempts WHERE id = ?').get(request.params.id)) {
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
