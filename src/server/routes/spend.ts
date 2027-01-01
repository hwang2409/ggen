import { queryEpisode } from './episode.js';
import type { Episode } from '../db/repositories/episodes.js';
import { Router } from 'express';
import type Database from 'better-sqlite3';
import { UpdateSpendSettingsRequest } from '../../shared/schema/spend.js';
import { getSpendSummary, getProjectSpend, activeReservationsForJob, OpenReservationsError, resumePaid, updateSpendSettings } from '../spend/index.js';
import { createProjectRepository } from '../db/repositories/projects.js';
import { activePipelineItems, planPipelineAction } from '../pipeline/orchestrator.js';
import type { PipelineAction } from '../../shared/actions.js';
import type { GenerationRuntime } from '../generation/stages.js';
import { listed } from '../db/repositories/listed.js';
import { createDocumentRepository } from '../db/repositories/documents.js';
import { estimateFalWritingPass } from '../providers/fal/index.js';
import { seriesMemory } from '../pipeline/series-memory.js';
import { FalLlmProvider } from '../providers/fal/llm.js';
import { WritingEstimateResponse } from '../../shared/schema/spend.js';
import type { BibleInput, ScriptInput } from '../../shared/schema/index.js';

type FinishStage = { stage: 'references' | 'keyframes' | 'clips'; action: Exclude<PipelineAction, 'assembly'>; missingItemIds: (db: Database.Database, projectId: string, episodeId: string) => string[] };

const finishStages: FinishStage[] = [
  { stage: 'references', action: 'character-references', missingItemIds: (db, projectId) => (db.prepare(`SELECT c.id FROM characters c WHERE c.project_id = ? AND ${listed('c')} AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.character_id = c.id AND a.kind = 'character_ref' AND a.stale_at IS NULL)`).all(projectId) as Array<{ id: string }>).map(({ id }) => id) },
  { stage: 'keyframes', action: 'keyframes', missingItemIds: (db, projectId, episodeId) => (db.prepare(`SELECT s.id FROM shots s WHERE s.project_id = ? AND s.episode_id = ? AND ${listed('s')} AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'keyframe' AND a.stale_at IS NULL)`).all(projectId, episodeId) as Array<{ id: string }>).map(({ id }) => id) },
  { stage: 'clips', action: 'clips', missingItemIds: (db, projectId, episodeId) => (db.prepare(`SELECT s.id FROM shots s WHERE s.project_id = ? AND s.episode_id = ? AND ${listed('s')} AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.shot_id = s.id AND a.kind = 'clip' AND a.stale_at IS NULL)`).all(projectId, episodeId) as Array<{ id: string }>).map(({ id }) => id) },
];

function estimateFinishStage(
  db: Database.Database,
  generation: GenerationRuntime,
  episode: Episode,
  { stage, action, missingItemIds }: FinishStage,
) {
  const { projectId, id, number } = episode;
  const missing = missingItemIds(db, projectId, id);
  const seriesWide = stage === 'references';
  const active = activePipelineItems(db, projectId, action, seriesWide ? null : id);
  const activeIds = new Set(active?.itemIds ?? []);
  const inFlightItemCount = active?.itemIds.length ?? 0;
  const inFlightReservationUsdMicros = active ? activeReservationsForJob(db, active.jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0) : 0;
  const remaining = missing.filter((id) => !activeIds.has(id));
  try {
    const plan = planPipelineAction(db, { storage: generation.storage, providers: generation.providers }, projectId, action, seriesWide ? undefined : number, remaining);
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
  const documents = createDocumentRepository(db);
  let writingEstimator: FalLlmProvider | undefined;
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
  // the user's explicit resume after an overrun pause; nothing resumes on its own
  router.post('/spend/resume', (_request, response) => {
    try {
      resumePaid(db);
    } catch (error) {
      if (error instanceof OpenReservationsError) return response.status(409).json({ error: 'reservations_open', openReservations: error.openReservations, message: error.message, open: error.open });
      throw error;
    }
    return response.json(getSpendSummary(db));
  });
  router.get('/projects/:id/spend', (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'not found' });
    return response.json(getProjectSpend(db, request.params.id));
  });
  router.get('/projects/:id/finish-estimate', (request, response) => {
    if (!projects.exists(request.params.id)) return response.status(404).json({ error: 'not found' });
    const episode = queryEpisode(db, request.params.id, request.query.episode);
    const stages = finishStages.map((stage) => estimateFinishStage(db, generation, episode, stage));
    const complete = stages.every((stage) => stage.maxReservationUsdMicros !== null);
    return response.json({ projectId: request.params.id, maxReservationUsdMicros: stages.reduce((sum, stage) => sum + (stage.maxReservationUsdMicros ?? 0), 0), complete, stages });
  });
  // the price a free project shows for switching to AI writing; priced from this episode's latest script and the series guide (episode 2+ omits an approved bible)
  router.get('/projects/:id/writing-estimate', (request, response) => {
    const project = projects.get(request.params.id);
    if (!project) return response.status(404).json({ error: 'not found' });
    const episode = queryEpisode(db, project.id, request.query.episode);
    const bibles = documents.list(project.id, episode.id, 'bible');
    const hasApprovedBible = bibles.some((doc) => doc.status === 'approved');
    const latestBible = bibles.at(-1)?.content as BibleInput | undefined;
    const latestScript = documents.list(project.id, episode.id, 'script').at(-1)?.content as ScriptInput | undefined;
    const estimate = estimateFalWritingPass(writingEstimator ??= new FalLlmProvider(), {
      logline: project.logline,
      targetSeconds: project.targetSeconds,
      bible: latestBible,
      script: latestScript,
      includeBible: episode.number === 1 || !hasApprovedBible,
      series: { episodeNumber: episode.number, memory: seriesMemory(db, project.id, episode.number) },
    });
    return response.json(WritingEstimateResponse.parse({ projectId: project.id, maxReservationUsdMicros: estimate.usdMicros, model: estimate.model, byKind: estimate.byKind }));
  });
  return router;
}
