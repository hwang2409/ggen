import type Database from 'better-sqlite3';
import { GenerationOutputError, ProviderTerminalError } from '../providers/types.js';
import type { CostEstimate, GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, SubmittedGeneration } from '../providers/types.js';
import { assertActiveReservation } from '../spend/index.js';
import {
  commitOutputFailureSettlement,
  commitSettlement,
  ensureAttempts,
  getAttempt,
  latestAttempt,
  markAttemptError,
  markProviderTerminalFailure,
  isCancellationRequested,
  markCollected,
  markSubmitted,
  markSubmitting,
  needsReconcileError,
  releaseReservedAttempts,
  saveAttemptError,
  type GenerationAttempt,
} from './attempts.js';
import { getJob } from './store.js';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

export class ProviderTimeoutError extends Error {
  constructor(requestId: string) {
    super(`provider request ${requestId} did not finish before the timeout`);
    this.name = 'ProviderTimeoutError';
  }
}

export class GenerationNeedsReconcileError extends Error {
  constructor(itemKey: string) {
    super(needsReconcileError(itemKey).message);
    this.name = 'GenerationNeedsReconcileError';
  }
}

export class GenerationCancelledError extends Error {
  constructor() {
    super('generation was cancelled before submission');
    this.name = 'GenerationCancelledError';
  }
}

export type GenerationBatchItem = { itemKey: string; request: GenerationRequest };
export type DurableGenerationTransition = 'reserved' | 'submitting' | 'submitted' | 'collected' | 'settled' | 'failed';
export type RunGenerationOptions = {
  timeoutMs?: number;
  itemKey?: string;
  plannedEstimate?: CostEstimate;
  onDurableTransitionForTest?: (state: DurableGenerationTransition) => void;
};

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function beforeDeadline<T>(operation: () => Promise<T>, deadline: number, providerRequestId: string): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ProviderTimeoutError(providerRequestId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderTimeoutError(providerRequestId)), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function validateResult(result: GenerationResult, providerRequestId: string): void {
  if (!Number.isSafeInteger(result.actualUsdMicros) || result.actualUsdMicros < 0) {
    throw new TypeError('provider result actualUsdMicros must be a nonnegative safe integer');
  }
  if (result.providerRequestId !== providerRequestId) {
    throw new Error(`provider result request id ${result.providerRequestId} does not match ${providerRequestId}`);
  }
}

function cancelled(db: Database.Database, jobId: string): boolean {
  return isCancellationRequested(db, jobId);
}

async function submitAttempt(
  db: Database.Database,
  attempt: GenerationAttempt,
  provider: GenerationProvider,
  request: GenerationRequest,
  checkpoint?: RunGenerationOptions['onDurableTransitionForTest'],
): Promise<GenerationAttempt> {
  markSubmitting(db, attempt.id);
  checkpoint?.('submitting');
  let submitted: SubmittedGeneration;
  try {
    const reservation = assertActiveReservation(db, attempt.reservationId);
    // A pre-upgrade reservation can survive a cap increase. Do not submit a
    // more expensive writing request against the old amount.
    const animeBible = request.kind === 'bible' && request.input.style?.mode === 'anime' && !request.input.styleOnly;
    const writingStage = animeBible ? 'anime bible' : request.kind === 'script' ? 'script'
      : request.kind === 'neutralAppearance' ? 'neutral appearance' : undefined;
    if (provider.name === 'fal' && writingStage && provider.estimate(request).usdMicros > reservation.estimateUsdMicros) {
      throw new ProviderTerminalError(`The ${writingStage} budget changed after this attempt was reserved. Start a new generation.`, true);
    }
    submitted = await provider.submit(request, { reservationId: attempt.reservationId });
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitting' && error instanceof ProviderTerminalError) {
      markProviderTerminalFailure(db, attempt.id, error, error.confirmedNoCharge);
      checkpoint?.('failed');
      throw error;
    }
    if (current.state === 'submitting') markAttemptError(db, attempt.id, 'ambiguous', error);
    throw new GenerationNeedsReconcileError(attempt.itemKey);
  }
  let persisted: GenerationAttempt;
  try {
    persisted = markSubmitted(db, attempt.id, submitted);
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitting') markAttemptError(db, attempt.id, 'ambiguous', error);
    throw new GenerationNeedsReconcileError(attempt.itemKey);
  }
  checkpoint?.('submitted');
  return persisted;
}

async function collectAttempt(
  db: Database.Database,
  attempt: GenerationAttempt,
  provider: GenerationProvider,
  timeoutMs: number,
  checkpoint?: RunGenerationOptions['onDurableTransitionForTest'],
): Promise<GenerationAttempt> {
  if (!attempt.providerRequestId || !attempt.submitted) throw new Error(`submitted attempt ${attempt.id} has no persisted provider submission`);
  const deadline = Date.now() + timeoutMs;
  const submitted = attempt.submitted;
  try {
    let status: GenerationStatus;
    do {
      status = await beforeDeadline(() => provider.poll(submitted), deadline, attempt.providerRequestId);
      if (status.state === 'failed') {
        const error = new Error(status.error ?? 'provider request failed');
        markProviderTerminalFailure(db, attempt.id, error, status.confirmedNoCharge === true);
        checkpoint?.('failed');
        throw error;
      }
      if (status.state !== 'completed') await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    } while (status.state !== 'completed');
    const result = await beforeDeadline(() => provider.collect(submitted, status), deadline, attempt.providerRequestId);
    validateResult(result, attempt.providerRequestId);
    const collected = markCollected(db, attempt.id, result);
    checkpoint?.('collected');
    return collected;
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitted' && error instanceof ProviderTerminalError) {
      markProviderTerminalFailure(db, attempt.id, error, error.confirmedNoCharge);
      checkpoint?.('failed');
    } else if (current.state === 'submitted' && error instanceof GenerationOutputError) {
      commitOutputFailureSettlement(db, attempt.id, error);
      checkpoint?.('settled');
    } else if (current.state === 'submitted') {
      saveAttemptError(db, attempt.id, error);
    }
    throw error;
  }
}

async function runAttempt(
  db: Database.Database,
  attempt: GenerationAttempt,
  provider: GenerationProvider,
  request: GenerationRequest,
  timeoutMs: number,
  checkpoint?: RunGenerationOptions['onDurableTransitionForTest'],
): Promise<GenerationResult> {
  if (attempt.state === 'settled' && attempt.result) return attempt.result;
  if (attempt.state === 'settled') {
    const error = attempt.error as Partial<GenerationOutputError> & { code?: string } | null;
    if (error?.code === 'generation_output_error' && typeof error.actualUsdMicros === 'number'
      && typeof error.providerRequestId === 'string' && typeof error.model === 'string') {
      const restored = new GenerationOutputError(error.actualUsdMicros, error.providerRequestId, error.model, error.repair, error.usage, error.outputErrorKind, error.media);
      if (typeof error.message === 'string') restored.message = error.message;
      throw restored;
    }
  }
  if (attempt.state === 'submitting') {
    markAttemptError(db, attempt.id, 'ambiguous', needsReconcileError(attempt.itemKey));
    throw new GenerationNeedsReconcileError(attempt.itemKey);
  }
  if (attempt.state === 'ambiguous') throw new GenerationNeedsReconcileError(attempt.itemKey);
  if (attempt.state === 'failed') throw new Error(`generation attempt for item ${attempt.itemKey} failed`);
  if (attempt.state === 'released') throw new GenerationCancelledError();
  if (attempt.state === 'reserved') {
    if (cancelled(db, attempt.jobId)) {
      releaseReservedAttempts(db, attempt.jobId, 'job cancelled before provider submission');
      throw new GenerationCancelledError();
    }
    attempt = await submitAttempt(db, attempt, provider, request, checkpoint);
  }
  if (attempt.state === 'submitted') attempt = await collectAttempt(db, attempt, provider, timeoutMs, checkpoint);
  if (attempt.state === 'collected') {
    const result = commitSettlement(db, attempt.id);
    checkpoint?.('settled');
    return result;
  }
  throw new Error(`generation attempt ${attempt.id} stopped in unexpected state ${attempt.state}`);
}

async function runItems(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  items: GenerationBatchItem[],
  timeoutMs: number,
  checkpoint?: RunGenerationOptions['onDurableTransitionForTest'],
): Promise<Record<string, GenerationResult>> {
  const results: Record<string, GenerationResult> = {};
  for (const item of items) {
    const attempt = latestAttempt(db, jobId, item.itemKey);
    const cancellationRequested = cancelled(db, jobId);
    if (!attempt || (cancellationRequested && (attempt.state === 'reserved' || attempt.state === 'released'))) {
      releaseReservedAttempts(db, jobId, 'job cancelled before provider submission');
      break;
    }
    results[item.itemKey] = await runAttempt(db, attempt, provider, item.request, timeoutMs, checkpoint);
    if (cancellationRequested) {
      releaseReservedAttempts(db, jobId, 'job cancelled before provider submission');
      break;
    }
  }
  return results;
}

export function runGeneration(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  request: GenerationRequest,
  options?: RunGenerationOptions,
): Promise<GenerationResult>;
export function runGeneration(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  request: GenerationBatchItem[],
  options?: Omit<RunGenerationOptions, 'itemKey'>,
): Promise<Record<string, GenerationResult>>;
export async function runGeneration(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  request: GenerationRequest | GenerationBatchItem[],
  options: RunGenerationOptions = {},
): Promise<GenerationResult | Record<string, GenerationResult>> {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`job ${jobId} not found`);
  const items: GenerationBatchItem[] = Array.isArray(request)
    ? request
    : [{ itemKey: options.itemKey ?? 'default', request }];
  if (!items.length || new Set(items.map((item) => item.itemKey)).size !== items.length) {
    throw new TypeError('generation item keys must be nonempty and unique');
  }
  const missing = items.filter((item) => {
    const attempt = latestAttempt(db, jobId, item.itemKey);
    return !attempt || attempt.state === 'released';
  });
  const estimates = await Promise.all(missing.map(async (item) => ({
    itemKey: item.itemKey,
    estimate: options.plannedEstimate ?? await provider.estimate(item.request),
  })));
  const attempts = ensureAttempts(db, jobId, provider.name, estimates);
  if ([...attempts.values()].some((attempt) => attempt.state === 'reserved')) options.onDurableTransitionForTest?.('reserved');

  const results = await runItems(db, jobId, provider, items, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.onDurableTransitionForTest);
  if (Array.isArray(request)) return results;
  if (!results[items[0].itemKey]) throw new GenerationCancelledError();
  return results[items[0].itemKey];
}
