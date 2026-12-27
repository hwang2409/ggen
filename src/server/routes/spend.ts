import { Router } from 'express';
import type Database from 'better-sqlite3';
import { getSpendSummary, getProjectSpend, activeReservationsForJob } from '../spend/index.js';
import { createProjectRepository } from '../db/repositories/projects.js';
import { activePipelineItems, planPipelineAction, type PipelineAction } from '../pipeline/orchestrator.js';
import type { GenerationRuntime } from '../generation/stages.js';

type FinishStage = { stage: 'references' | 'keyframes' | 'clips'; action: Exclude<PipelineAction, 'assembly'>; missingCount: (db: Database.Database, projectId: string) => number };

const finishStages: FinishStage[] = [
  { stage: 'references', action: 'character-references', missingCount: (db, projectId) => Number((db.prepare("SELECT COUNT(*) AS count FROM characters c WHERE c.project_id = ? AND c.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.character_id = c.id AND a.kind = 'character_ref' AND a.stale_at IS NULL)").get(projectId) as { count: number }).count) },
  { stage: 'keyframes', action: 'keyframes', missingCount: (db, projectId) => Number((db.prepare("SELECT COUNT(*) AS count FROM shots s WHERE s.project_id = ? AND s.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'keyframe' AND a.stale_at IS NULL)").get(projectId) as { count: number }).count) },
  { stage: 'clips', action: 'clips', missingCount: (db, projectId) => Number((db.prepare("SELECT COUNT(*) AS count FROM shots s WHERE s.project_id = ? AND s.stale_at IS NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'clip' AND a.stale_at IS NULL)").get(projectId) as { count: number }).count) },
];

function estimateFinishStage(
  db: Database.Database,
  generation: GenerationRuntime,
  projectId: string,
  { stage, action, missingCount }: FinishStage,
) {
  try {
    const active = activePipelineItems(db, projectId, action);
    const plan = planPipelineAction(db, { storage: generation.storage, providers: generation.providers }, projectId, action);
    if (!plan) return { stage, itemCount: missingCount(db, projectId), inFlightItemCount: 0, inFlightReservationUsdMicros: 0, maxReservationUsdMicros: null, model: null, unavailableReason: 'project not found' };
    const activeIds = new Set(active?.itemIds ?? []);
    const inFlightItemCount = plan.resolvedItemIds.filter((id) => activeIds.has(id)).length;
    const inFlightReservationUsdMicros = active ? activeReservationsForJob(db, active.jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0) : 0;
    const estimates = plan.estimates.filter((_, index) => !activeIds.has(plan.resolvedItemIds[index]));
    return {
      stage,
      itemCount: estimates.length,
      inFlightItemCount,
      inFlightReservationUsdMicros,
      maxReservationUsdMicros: estimates.reduce((sum, estimate) => sum + estimate.usdMicros, 0),
      model: estimates[0]?.model ?? null,
      unavailableReason: null,
    };
  } catch (error) {
    return { stage, itemCount: missingCount(db, projectId), inFlightItemCount: 0, inFlightReservationUsdMicros: 0, maxReservationUsdMicros: null, model: null, unavailableReason: error instanceof Error ? error.message : String(error) };
  }
}

export function spendRouter(db: Database.Database, generation: GenerationRuntime): Router {
  const router = Router();
  const projects = createProjectRepository(db);
  router.get('/spend', (_request, response) => response.json(getSpendSummary(db)));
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
