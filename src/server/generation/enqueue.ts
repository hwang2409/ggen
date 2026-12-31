import type Database from 'better-sqlite3';
import { EstimateResponse, type EstimateResponse as EstimateResponseType, type GenerateRequest as GenerateRequestType } from '../../shared/schema/index.js';
import { EpisodeScopeError, createProjectRepository } from '../db/repositories/index.js';
import type { Job } from '../jobs/index.js';
import { enqueuePipelinePlan, planPipelineAction, type PipelineAction, type PipelinePlan } from '../pipeline/orchestrator.js';
import { CapExceededError, getSpendSummary } from '../spend/index.js';
import { ShotListTargetError } from '../pipeline/shot-list.js';
import type { GenerationRuntime } from './stages.js';

export class GenerationBlockedError extends Error {
  constructor(readonly blockedReason: string) {
    super(blockedReason);
    this.name = 'GenerationBlockedError';
  }
}

type AdapterInput = { action: Exclude<PipelineAction, 'assembly'>; itemIds?: string[] };
type GenerationPlan = { pipeline: PipelinePlan | null; adapter: AdapterInput; estimate: EstimateResponseType };

const actions: Record<GenerateRequestType['kind'], AdapterInput['action']> = {
  bible: 'bible', script: 'script', shot_list: 'shot-list', captions: 'captions', character_ref: 'character-references',
  keyframe: 'keyframes', end_keyframe: 'end-keyframes', clip: 'clips', clip_check: 'clip-checks', end_keyframe_check: 'end-keyframe-checks',
};

function adapterInput(input: GenerateRequestType): AdapterInput {
  const action = actions[input.kind];
  if (input.target.scope === 'character') return { action, itemIds: [input.target.characterId] };
  if (input.target.scope === 'shot') return { action, itemIds: [input.target.shotId] };
  if (input.target.scope === 'shots') return { action, itemIds: input.target.shotIds };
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
  const propReference = /approved current prop reference for (.+)$/.exec(message);
  if (propReference) return `an approved prop reference is required for ${propReference[1]}`;
  const reference = /approved current reference for (.+)$/.exec(message);
  if (reference) return `an approved character reference is required for ${reference[1]}`;
  if (message.includes('has no end state')) return 'an end state in the shot list is required for an end frame';
  if (message.includes('approved current keyframe before its end frame')) return 'an approved current keyframe is required before an end frame';
  if (message.includes('approved current keyframe')) return 'an approved keyframe is required for every clip';
  return message;
}

function responseFor(
  db: Database.Database,
  input: GenerateRequestType,
  provider: 'mock' | 'fal',
  plan: PipelinePlan | null,
  blockedReason?: string,
): EstimateResponseType {
  const perCallUsdMicros = plan?.estimates.map(({ usdMicros }) => usdMicros) ?? [];
  const maxReservationUsdMicros = perCallUsdMicros.reduce((sum, value) => sum + value, 0);
  const summary = spend(db);
  return EstimateResponse.parse({
    kind: input.kind,
    provider,
    model: plan?.estimates[0]?.model ?? plan?.provider.name ?? provider,
    calls: perCallUsdMicros.length,
    perCallUsdMicros,
    maxReservationUsdMicros,
    spend: summary,
    wouldExceedCap: maxReservationUsdMicros > Math.min(summary.availableToPlannedUsdMicros, summary.availableToHardUsdMicros),
    blockedReason,
    ...(plan?.estimates[0]?.repair ? { repairNeeded: true } : {}),
  });
}

function planGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): GenerationPlan | null {
  const project = createProjectRepository(db).get(projectId);
  if (!project) return null;
  const adapter = adapterInput(input);
  try {
    const pipeline = planPipelineAction(db, { storage: runtime.storage, providers: runtime.providers }, projectId, adapter.action, input.episode, adapter.itemIds, undefined, input.fix);
    return { pipeline, adapter, estimate: responseFor(db, input, project.providerMode, pipeline) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof EpisodeScopeError || error instanceof ShotListTargetError || message === 'fal is unavailable: set FAL_AI_KEY in .env') throw error;
    return { pipeline: null, adapter, estimate: responseFor(db, input, project.providerMode, null, generationBlockedReason(message)) };
  }
}

export function estimateGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): EstimateResponseType | null {
  return planGeneration(db, runtime, projectId, input)?.estimate ?? null;
}

export function enqueueGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): { job: Job; estimate: EstimateResponseType } | null {
  const planned = planGeneration(db, runtime, projectId, input);
  if (!planned) return null;
  if (planned.estimate.blockedReason) throw new GenerationBlockedError(planned.estimate.blockedReason);
  if (Boolean(planned.estimate.repairNeeded) !== Boolean(input.repair)) {
    throw new GenerationBlockedError(input.repair ? 'No schema repair is available for this source.' : 'An explicit, separately priced schema repair is required.');
  }
  if (!planned.pipeline) throw new Error('generation plan is unavailable');
  if (planned.estimate.wouldExceedCap) {
    throw new CapExceededError(Math.min(planned.estimate.spend.availableToPlannedUsdMicros, planned.estimate.spend.availableToHardUsdMicros));
  }
  const intent = planned.adapter.itemIds === undefined ? 'default' : 'explicit';
  return {
    job: enqueuePipelinePlan(db, projectId, planned.adapter.action, planned.pipeline, intent, input.repair === true),
    estimate: planned.estimate,
  };
}
