import { EpisodeNumber, StyleDraftRequest } from '../../shared/schema/index.js';
import { styleFromSeed } from '../../shared/style.js';
import { EpisodeScopeError } from '../db/repositories/episodes.js';
import { createDocumentRepository } from '../db/repositories/documents.js';
import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { GenerationRuntime } from '../generation/stages.js';
import { enqueueAssemblyAction, enqueuePipelinePlan, planPipelineAction } from '../pipeline/orchestrator.js';
import { PipelineActionSchema } from '../../shared/actions.js';
import { ShotListTargetError } from '../pipeline/shot-list.js';
import { createProjectWriteGuard } from '../project-writes.js';

const Body = z.object({ episode: EpisodeNumber.optional(), repair: z.literal(true).optional(), itemIds: z.array(z.string().uuid()).min(1).optional() }).strict();

export function pipelineRouter(db: Database.Database, generation: GenerationRuntime): Router {
  const router = Router();
  const rejectProjectWrite = createProjectWriteGuard(db);
  router.post('/projects/:id/style-draft', (request, response) => {
    const projectId = request.params.id;
    if (rejectProjectWrite(projectId, response)) return;
    const seed = StyleDraftRequest.safeParse(request.body);
    if (!seed.success) return response.status(400).json({ error: 'invalid style draft request', issues: seed.error.issues });
    const documents = createDocumentRepository(db);
    const approved = documents.list(projectId, null, 'bible').find((doc) => doc.kind === 'bible' && doc.status === 'approved');
    if (approved?.kind !== 'bible') return response.status(409).json({ error: 'bible must be approved first' });
    if (!seed.data.reference) {
      const content = { ...approved.content, visualRules: { ...approved.content.visualRules, style: styleFromSeed(seed.data) } };
      const document = documents.create(projectId, { kind: 'bible', content });
      return response.status(201).json({ documentId: document.id });
    }
    try {
      const plan = planPipelineAction(db, generation, projectId, 'bible', undefined, undefined, seed.data);
      if (!plan) return response.status(404).json({ error: 'project not found' });
      const job = enqueuePipelinePlan(db, projectId, 'bible', plan, 'explicit');
      return response.status(202).json({ jobId: job.id });
    } catch (error) {
      return response.status(409).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  router.post('/projects/:id/actions/:action', async (request, response) => {
    if (rejectProjectWrite(request.params.id, response)) return;
    const action = PipelineActionSchema.safeParse(request.params.action);
    const body = Body.safeParse(request.body);
    if (!action.success || !body.success) return response.status(400).json({ error: 'invalid pipeline action request' });
    if (action.data === 'assembly' && body.data.episode === undefined) return response.status(400).json({ error: 'episode is required' });
    try {
      const job = action.data === 'assembly'
        ? enqueueAssemblyAction(db, request.params.id, body.data.episode!, body.data.itemIds)
        : (() => {
            const plan = planPipelineAction(db, { storage: generation.storage, providers: generation.providers }, request.params.id, action.data, body.data.episode, body.data.itemIds);
            if (!plan) throw new Error('project not found');
            return enqueuePipelinePlan(db, request.params.id, action.data, plan, body.data.itemIds === undefined ? 'default' : 'explicit', body.data.repair === true);
          })();
      return response.status(202).json({ jobId: job.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof EpisodeScopeError || error instanceof ShotListTargetError ? error.status : message === 'project not found' ? 404 : 409;
      return response.status(status).json({ error: message });
    }
  });
  return router;
}
