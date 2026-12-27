import type Database from 'better-sqlite3';
import type { EstimateResponse as EstimateResponseType, GenerateRequest as GenerateRequestType, Project } from '../../shared/schema/index.js';
import { EstimateResponse } from '../../shared/schema/index.js';
import { createProjectRepository } from '../db/repositories/index.js';
import { ensureAttempts } from '../jobs/attempts.js';
import { createJob, getJob, type Job } from '../jobs/index.js';
import type { CostEstimate } from '../providers/types.js';
import { getSpendSummary } from '../spend/index.js';
import type { GenerationRuntime, Stage, StageItem } from './stages.js';

export type GenerationJobInput = {
  kind: GenerateRequestType['kind'];
  items: StageItem[];
};

type GenerationPlan = {
  project: Project;
  stage?: Stage;
  items: StageItem[];
  prices: CostEstimate[];
  estimate: EstimateResponseType;
};

export class GenerationBlockedError extends Error {
  constructor(readonly blockedReason: string) {
    super(blockedReason);
    this.name = 'GenerationBlockedError';
  }
}

function buildPlan(
  db: Database.Database,
  runtime: GenerationRuntime,
  project: Project,
  input: GenerateRequestType,
): GenerationPlan {
  const stage = runtime.stages.get(input.kind);
  const provider = runtime.providers[project.providerMode];
  const blockedReason = !stage
    ? 'generation stage not available'
    : !provider
      ? `${project.providerMode} provider not available`
      : stage.prerequisites(db, project, input.target);
  const items = stage && provider && !blockedReason ? stage.buildRequests(db, project, input.target) : [];
  const prices = provider ? items.map(({ request }) => provider.estimate(request)) : [];
  const perCallUsdMicros = prices.map(({ usdMicros }) => usdMicros);
  const maxReservationUsdMicros = perCallUsdMicros.reduce((sum, value) => sum + value, 0);
  const summary = getSpendSummary(db);
  const spend = {
    settledUsdMicros: summary.settledUsdMicros,
    reservedUsdMicros: summary.reservedUsdMicros,
    availableToPlannedUsdMicros: summary.availableToPlannedUsdMicros,
    availableToHardUsdMicros: summary.availableToHardUsdMicros,
  };
  return {
    project,
    stage,
    items,
    prices,
    estimate: EstimateResponse.parse({
      kind: input.kind,
      provider: project.providerMode,
      model: prices[0]?.model ?? provider?.name ?? project.providerMode,
      calls: items.length,
      perCallUsdMicros,
      maxReservationUsdMicros,
      spend,
      wouldExceedCap: maxReservationUsdMicros > Math.min(spend.availableToPlannedUsdMicros, spend.availableToHardUsdMicros),
      ...(blockedReason ? { blockedReason } : {}),
    }),
  };
}

export function estimateGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): EstimateResponseType | null {
  const project = createProjectRepository(db).get(projectId);
  return project ? buildPlan(db, runtime, project, input).estimate : null;
}

export function enqueueGeneration(
  db: Database.Database,
  runtime: GenerationRuntime,
  projectId: string,
  input: GenerateRequestType,
): { job: Job; estimate: EstimateResponseType } | null {
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    const project = createProjectRepository(db).get(projectId);
    if (!project) {
      db.exec('ROLLBACK');
      return null;
    }
    const plan = buildPlan(db, runtime, project, input);
    if (plan.estimate.blockedReason) throw new GenerationBlockedError(plan.estimate.blockedReason);
    const job = createJob(db, {
      type: `generate:${input.kind}`,
      projectId,
      provider: project.providerMode,
      input: { kind: input.kind, items: plan.items } satisfies GenerationJobInput,
      progressTotal: plan.items.length,
    });
    ensureAttempts(db, job.id, project.providerMode, plan.items.map((item, index) => ({
      itemKey: item.itemKey,
      estimate: plan.prices[index],
    })));
    db.exec('COMMIT');
    return { job: getJob(db, job.id)!, estimate: plan.estimate };
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
