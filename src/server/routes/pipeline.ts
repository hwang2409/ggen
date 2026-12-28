import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { GenerationRuntime } from '../generation/stages.js';
import { enqueueAssemblyAction, enqueuePipelinePlan, planPipelineAction, PipelineActionSchema } from '../pipeline/orchestrator.js';
import { ShotListTargetError } from '../pipeline/shot-list.js';
import { createProjectWriteGuard } from '../project-writes.js';

const Body = z.object({ itemIds: z.array(z.string().uuid()).min(1).optional() }).strict();

export function pipelineRouter(db: Database.Database, generation: GenerationRuntime): Router {
  const router = Router();
  const rejectProjectWrite = createProjectWriteGuard(db);
  router.post('/projects/:id/actions/:action', async (request, response) => {
    if (rejectProjectWrite(request.params.id, response)) return;
    const action = PipelineActionSchema.safeParse(request.params.action);
    const body = Body.safeParse(request.body);
    if (!action.success || !body.success) return response.status(400).json({ error: 'invalid pipeline action request' });
    try {
      const job = action.data === 'assembly'
        ? enqueueAssemblyAction(db, request.params.id, body.data.itemIds)
        : (() => {
            const plan = planPipelineAction(db, { storage: generation.storage, providers: generation.providers }, request.params.id, action.data, body.data.itemIds);
            if (!plan) throw new Error('project not found');
            return enqueuePipelinePlan(db, request.params.id, action.data, plan, body.data.itemIds === undefined ? 'default' : 'explicit');
          })();
      return response.status(202).json({ jobId: job.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof ShotListTargetError ? error.status : message === 'project not found' ? 404 : 409;
      return response.status(status).json({ error: message });
    }
  });
  return router;
}
