import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { GenerationRuntime } from '../generation/stages.js';
import { enqueuePipelineAction, estimatePipelineAction, PipelineActionSchema } from '../pipeline/orchestrator.js';

const Body = z.object({ itemIds: z.array(z.string().uuid()).min(1).optional() }).strict();

export function pipelineRouter(db: Database.Database, generation: GenerationRuntime): Router {
  const router = Router();
  router.post('/projects/:id/actions/:action', async (request, response) => {
    const action = PipelineActionSchema.safeParse(request.params.action);
    const body = Body.safeParse(request.body);
    if (!action.success || !body.success) return response.status(400).json({ error: 'invalid pipeline action request' });
    try {
      if (action.data !== 'assembly') {
        await estimatePipelineAction(db, { storage: generation.storage, providers: generation.providers }, request.params.id, action.data, body.data.itemIds);
      }
      const job = enqueuePipelineAction(db, request.params.id, action.data, body.data.itemIds);
      return response.status(202).json({ jobId: job.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message === 'project not found' ? 404 : 409;
      return response.status(status).json({ error: message });
    }
  });
  return router;
}
