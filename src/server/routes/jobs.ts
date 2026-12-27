import { Router } from 'express';
import type Database from 'better-sqlite3';
import { createJob, getJob, getProjectJobs, requestCancellation } from '../jobs/index.js';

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

  return router;
}
