import type Database from 'better-sqlite3';
import { EstimateResponse, type EstimateResponse as EstimateResponseType, type GenerateRequest as GenerateRequestType } from '../../shared/schema/index.js';
import { createProjectRepository } from '../db/repositories/index.js';
import type { Job } from '../jobs/index.js';
import { enqueuePipelineAction, estimatePipelineAction, type PipelineAction } from '../pipeline/orchestrator.js';
import { CapExceededError, getSpendSummary } from '../spend/index.js';
import type { GenerationRuntime } from './stages.js';

export class GenerationBlockedError extends Error {
  constructor(readonly blockedReason: string) {
    super(blockedReason);
    this.name = 'GenerationBlockedError';
  }
}

function adapterInput(input: GenerateRequestType): { action: Exclude<PipelineAction, 'assembly'>; itemIds?: string[] } {
  const action = input.kind === 'shot_list' ? 'shot-list'
    : input.kind === 'character_ref' ? 'character-references'
    : input.kind === 'keyframe' ? 'keyframes'
    : input.kind === 'clip' ? 'clips' : input.kind;
  if (input.target.scope === 'character') return { action, itemIds: [input.target.characterId] };
  if (input.target.scope === 'shot') return { action, itemIds: [input.target.shotId] };
  return { action };
}

function spend(db: Database.Database) {
  const value = getSpendSummary(db);
  return {
    settledUsdMicros: value.settledUsdMicros,
    reservedUsdMicros: value.reservedUsdMicros,
    availableToPlannedUsdMicros: value.availableToPlannedUsdMicros,
    availableToHardUsdMicros: value.availableToHardUsdMicros,
  };
}

function generationBlockedReason(message: string): string {
  if (message.includes('bible must be approved')) return 'an approved bible is required';
  if (message.includes('script must be approved')) return 'an approved script is required';
  if (message.includes('shot_list must be approved')) return 'an approved shot list is required';
  const reference = /approved current reference for (.+)$/.exec(message);
  if (reference) return `an approved character reference is required for ${reference[1]}`;
  if (message.includes('approved current keyframe')) return 'an approved keyframe is required for every clip';
  return message;
}

export function estimateGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): EstimateResponseType | null {
  const project = createProjectRepository(db).get(projectId);
  if (!project) return null;
  const { action, itemIds } = adapterInput(input);
  let plan: ReturnType<typeof estimatePipelineAction>;
  try {
    plan = estimatePipelineAction(db, { storage: runtime.storage, providers: runtime.providers }, projectId, action, itemIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'fal is unavailable: set FAL_AI_KEY in .env') throw error;
    return EstimateResponse.parse({
      kind: input.kind, provider: project.providerMode, model: project.providerMode, calls: 0,
      perCallUsdMicros: [], maxReservationUsdMicros: 0, spend: spend(db), wouldExceedCap: false,
      blockedReason: generationBlockedReason(message),
    });
  }
  if (!plan) return null;
  const perCallUsdMicros = plan.estimates.map(({ usdMicros }) => usdMicros);
  const maxReservationUsdMicros = perCallUsdMicros.reduce((sum, value) => sum + value, 0);
  const summary = spend(db);
  return EstimateResponse.parse({
    kind: input.kind,
    provider: project.providerMode,
    model: plan.estimates[0]?.model ?? plan.provider.name,
    calls: plan.estimates.length,
    perCallUsdMicros,
    maxReservationUsdMicros,
    spend: summary,
    wouldExceedCap: maxReservationUsdMicros > Math.min(summary.availableToPlannedUsdMicros, summary.availableToHardUsdMicros),
  });
}

export function enqueueGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): { job: Job; estimate: EstimateResponseType } | null {
  const estimate = estimateGeneration(db, runtime, projectId, input);
  if (!estimate) return null;
  if (estimate.blockedReason) throw new GenerationBlockedError(estimate.blockedReason);
  if (estimate.wouldExceedCap) throw new CapExceededError(Math.min(estimate.spend.availableToPlannedUsdMicros, estimate.spend.availableToHardUsdMicros));
  const { action, itemIds } = adapterInput(input);
  return { job: enqueuePipelineAction(db, projectId, action, itemIds), estimate };
}
