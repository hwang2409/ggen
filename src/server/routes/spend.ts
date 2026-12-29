import { Router } from 'express';
import type Database from 'better-sqlite3';
import { UpdateSpendSettingsRequest } from '../../shared/schema/spend.js';
import { getSpendSummary, getProjectSpend, activeReservationsForJob, updateSpendSettings } from '../spend/index.js';
import { createProjectRepository } from '../db/repositories/projects.js';
import { activePipelineItems, planPipelineAction, type PipelineAction } from '../pipeline/orchestrator.js';
import type { GenerationRuntime } from '../generation/stages.js';

type FinishStage = { stage: 'references' | 'keyframes' | 'clips'; action: Exclude<PipelineAction, 'assembly'>; missingItemIds: (db: Database.Database, projectId: string) => string[] };

const finishStages: FinishStage[] = [
  { stage: 'references', action: 'character-references', missingItemIds: (db, projectId) => (db.prepare("SELECT c.id FROM characters c WHERE c.project_id = ? AND c.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.character_id = c.id AND a.kind = 'character_ref' AND a.stale_at IS NULL)").all(projectId) as Array<{ id: string }>).map(({ id }) => id) },
  { stage: 'keyframes', action: 'keyframes', missingItemIds: (db, projectId) => (db.prepare("SELECT s.id FROM shots s WHERE s.project_id = ? AND s.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'keyframe' AND a.stale_at IS NULL)").all(projectId) as Array<{ id: string }>).map(({ id }) => id) },
  { stage: 'clips', action: 'clips', missingItemIds: (db, projectId) => (db.prepare("SELECT s.id FROM shots s WHERE s.project_id = ? AND s.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'clip' AND a.stale_at IS NULL)").all(projectId) as Array<{ id: string }>).map(({ id }) => id) }, 
];

function estimateFinishStage(
  db: Database.Database,
  generation: GenerationRuntime,
  projectId: string,
  { stage, action, missingItemIds }: FinishStage,
) {
  const missing = missingItemIds(db, projectId);
  const active = activePipelineItems(db, projectId, action);
  const activeIds = new Set(active?.itemIds ?? []);
  const inFlightItemCount = active?.itemIds.length ?? 0;
  const inFlightReservationUsdMicros = active ? activeReservationsForJob(db, active.jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0) : 0;
  const remaining = missing.filter((id) => !activeIds.has(id));
  try {
    const plan = planPipelineAction(db, { storage: generation.storage, providers: generation.providers }, projectId, action, remaining);
    if (!plan) return { stage, itemCount: remaining.length, inFlightItemCount, inFlightReservationUsdMicros, maxReservationUsdMicros: null, model: null, unavailableReason: 'project not found' };
    return {
      stage,
      itemCount: remaining.length,
      inFlightItemCount,
      inFlightReservationUsdMicros,
      maxReservationUsdMicros: plan.estimates.reduce((sum, estimate) => sum + estimate.usdMicros, 0),
      model: plan.estimates[0]?.model ?? null,
      unavailableReason: null,
    };
  } catch (error) {
    return { stage, itemCount: remaining.length, inFlightItemCount, inFlightReservationUsdMicros, maxReservationUsdMicros: null, model: null, unavailableReason: error instanceof Error ? error.message : String(error) };
  }
}

export function spendRouter(db: Database.Database, generation: GenerationRuntime): Router {
  const router = Router();
  const projects = createProjectRepository(db);
  router.get('/spend', (_request, response) => response.json(getSpendSummary(db)));
  router.patch('/spend/settings', (request, response) => {
    const body = UpdateSpendSettingsRequest.safeParse(request.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      return response.status(400).json({ error: issue?.code === 'custom' ? issue.message : 'Enter both caps as positive whole USD micros.' });
    }
    const spend = updateSpendSettings(db, body.data);
    if (!spend) return response.status(409).json({ error: 'The hard cap cannot be lower than settled plus reserved spend.' });
    return response.json(spend);
  });
  router.get('/projects/:id/spend', (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'not found' });
    return response.json(getProjectSpend(db, request.params.id));
  });
  router.get('/projects/:id/finish-estimate', (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'not found' });
    const stages = finishStages.map((stage) => estimateFinishStage(db, generation, request.params.id, stage));
    const complete = stages.every((stage) => stage.maxReservationUsdMicros !== null);
    return response.json({ projectId: request.params.id, maxReservationUsdMicros: stages.reduce((sum, stage) => sum + (stage.maxReservationUsdMicros ?? 0), 0), complete, stages });
  });
  return router;
}
