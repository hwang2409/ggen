import type Database from 'better-sqlite3';
import type { GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, SubmittedGeneration } from '../providers/types.js';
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
export type RunGenerationOptions = { timeoutMs?: number; itemKey?: string };

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function beforeDeadline<T>(promise: Promise<T>, deadline: number, providerRequestId: string): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ProviderTimeoutError(providerRequestId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderTimeoutError(providerRequestId)), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type GenerationOutputFailure = {
  actualUsdMicros: number;
  providerRequestId: string;
  model: string;
  message: string;
  repair?: { invalidOutput: string; issues: string[]; repairAllowed: boolean };
};

function isGenerationOutputError(error: unknown): error is Error & GenerationOutputFailure {
  if (!(error instanceof Error)) return false;
  let prototype: object | null = error;
  let typed = false;
  while (prototype) {
    if (prototype.constructor?.name === 'GenerationOutputError') typed = true;
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
  if (!typed) return false;
  const value = error as Error & Partial<GenerationOutputFailure>;
  return Number.isSafeInteger(value.actualUsdMicros) && (value.actualUsdMicros ?? -1) >= 0
    && typeof value.providerRequestId === 'string' && typeof value.model === 'string';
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
): Promise<GenerationAttempt> {
  markSubmitting(db, attempt.id);
  let submitted: SubmittedGeneration;
  try {
    assertActiveReservation(db, attempt.reservationId);
    submitted = await provider.submit(request, { reservationId: attempt.reservationId });
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitting') markAttemptError(db, attempt.id, 'ambiguous', error);
    throw new GenerationNeedsReconcileError(attempt.itemKey);
  }
  try {
    return markSubmitted(db, attempt.id, submitted);
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitting') markAttemptError(db, attempt.id, 'ambiguous', error);
    throw new GenerationNeedsReconcileError(attempt.itemKey);
  }
}

async function collectAttempt(
  db: Database.Database,
  attempt: GenerationAttempt,
  provider: GenerationProvider,
  timeoutMs: number,
): Promise<GenerationAttempt> {
  if (!attempt.providerRequestId || !attempt.submitted) throw new Error(`submitted attempt ${attempt.id} has no persisted provider submission`);
  const deadline = Date.now() + timeoutMs;
  const submitted = attempt.submitted;
  try {
    let status: GenerationStatus;
    do {
      status = await beforeDeadline(provider.poll(submitted), deadline, attempt.providerRequestId);
      if (status.state === 'failed') {
        const error = new Error(status.error ?? 'provider request failed');
        markProviderTerminalFailure(db, attempt.id, error, status.confirmedNoCharge === true);
        throw error;
      }
      if (status.state !== 'completed') await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    } while (status.state !== 'completed');
    const result = await beforeDeadline(provider.collect(submitted, status), deadline, attempt.providerRequestId);
    validateResult(result, attempt.providerRequestId);
    return markCollected(db, attempt.id, result);
  } catch (error) {
    const current = getAttempt(db, attempt.id);
    if (current.state === 'submitted' && isGenerationOutputError(error)) {
      commitOutputFailureSettlement(db, attempt.id, error);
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
): Promise<GenerationResult> {
  if (attempt.state === 'settled' && attempt.result) return attempt.result;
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
    attempt = await submitAttempt(db, attempt, provider, request);
  }
  if (attempt.state === 'submitted') attempt = await collectAttempt(db, attempt, provider, timeoutMs);
  if (attempt.state === 'collected') return commitSettlement(db, attempt.id);
  throw new Error(`generation attempt ${attempt.id} stopped in unexpected state ${attempt.state}`);
}

async function runItems(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  items: GenerationBatchItem[],
  timeoutMs: number,
): Promise<Record<string, GenerationResult>> {
  const results: Record<string, GenerationResult> = {};
  for (const item of items) {
    const attempt = latestAttempt(db, jobId, item.itemKey);
    const cancellationRequested = cancelled(db, jobId);
    if (!attempt || (cancellationRequested && (attempt.state === 'reserved' || attempt.state === 'released'))) {
      releaseReservedAttempts(db, jobId, 'job cancelled before provider submission');
      break;
    }
    results[item.itemKey] = await runAttempt(db, attempt, provider, item.request, timeoutMs);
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
  const estimates = await Promise.all(items.map(async (item) => ({
    itemKey: item.itemKey,
    estimate: await provider.estimate(item.request),
  })));
  ensureAttempts(db, jobId, provider.name, estimates);

  const results = await runItems(db, jobId, provider, items, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (Array.isArray(request)) return results;
  if (!results[items[0].itemKey]) throw new GenerationCancelledError();
  return results[items[0].itemKey];
}
