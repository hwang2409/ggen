import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { CONTENT_REJECTION, isContentRejection } from '../../shared/provider-errors.js';
import { GenerationOutputError, ProviderTerminalError, WritingRepairNeededError, type CostEstimate, type GenerationResult, type LlmUsage, type MediaDelivery, type OutputErrorKind, type SubmittedGeneration } from '../providers/types.js';
import { activeReservationsForJob, markSubmitted as markSpendSubmitted, release, reserveBatch, settle, settleManually } from '../spend/index.js';

export type AttemptState = 'reserved' | 'submitting' | 'submitted' | 'collected' | 'settled' | 'released' | 'ambiguous' | 'failed';

export type GenerationAttempt = {
  id: string;
  jobId: string;
  itemKey: string;
  attempt: number;
  reservationId: string;
  state: AttemptState;
  provider: string;
  providerRequestId: string | null;
  submitted: SubmittedGeneration | null;
  result: GenerationResult | null;
  error: unknown;
  createdAt: string;
  updatedAt: string;
};

type AttemptRow = {
  id: string;
  job_id: string;
  item_key: string;
  attempt: number;
  reservation_id: string;
  state: AttemptState;
  provider: string;
  provider_request_id: string | null;
  submitted_json: string | null;
  result_json: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
};

const now = () => new Date().toISOString();
const parse = <T>(value: string | null): T | null => value === null ? null : JSON.parse(value) as T;

function immediate<T>(db: Database.Database, work: () => T): T {
  if (db.inTransaction) return work();
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function mapAttempt(row: AttemptRow): GenerationAttempt {
  return {
    id: row.id,
    jobId: row.job_id,
    itemKey: row.item_key,
    attempt: row.attempt,
    reservationId: row.reservation_id,
    state: row.state,
    provider: row.provider,
    providerRequestId: row.provider_request_id,
    submitted: parse<SubmittedGeneration>(row.submitted_json),
    result: parse<GenerationResult>(row.result_json),
    error: parse(row.error_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getAttempt(db: Database.Database, id: string): GenerationAttempt {
  const row = db.prepare('SELECT * FROM generation_attempts WHERE id = ?').get(id) as AttemptRow | undefined;
  if (!row) throw new Error(`generation attempt ${id} not found`);
  return mapAttempt(row);
}

export function latestAttempt(db: Database.Database, jobId: string, itemKey: string): GenerationAttempt | undefined {
  const row = db.prepare('SELECT * FROM generation_attempts WHERE job_id = ? AND item_key = ? ORDER BY attempt DESC LIMIT 1').get(jobId, itemKey) as AttemptRow | undefined;
  return row && mapAttempt(row);
}

export function jobAttempts(db: Database.Database, jobId: string): GenerationAttempt[] {
  return (db.prepare('SELECT * FROM generation_attempts WHERE job_id = ? ORDER BY item_key, attempt').all(jobId) as AttemptRow[]).map(mapAttempt);
}

/**
 * An advisory call (`<item>:check`) judges work its job already finished. Its refusal is recorded on that
 * work by the handler and never fails the job; its spend is still settled or released like any attempt.
 */
export const isAdvisoryItem = (itemKey: string): boolean => itemKey.endsWith(':check');

const WARDROBE_ITEM = ':wardrobe:check';
/** The wardrobe call of a clip check (`shot:<id>:clip:check` -> `shot:<id>:clip:wardrobe:check`): advisory, and part of that check. */
export const wardrobeItemKey = (checkKey: string): string => checkKey.replace(/:check$/, WARDROBE_ITEM);

/** Progress counts the work a job makes. Advisory checks count only in a job that runs checks alone; a wardrobe call is part of its check. */
export function progressCount(itemKeys: Iterable<string>): number {
  const keys = [...new Set(itemKeys)];
  return keys.filter((key) => !isAdvisoryItem(key)).length || keys.filter((key) => !key.endsWith(WARDROBE_ITEM)).length;
}

export type JobOutcome = {
  status: 'queued' | 'recovering' | 'cancel_requested' | 'cancelled' | 'complete' | 'failed';
  phase: 'queued' | 'recovering' | 'complete' | 'failed';
  error: unknown;
};

export function deriveJobOutcome(
  attempts: GenerationAttempt[],
  cancelRequestedAt: string | null,
  failure?: unknown,
  completed = false,
  savedItemIds: ReadonlySet<string> = new Set(),
  recoverable = false,
): JobOutcome {
  const latest = [...new Map(attempts.map((attempt) => [attempt.itemKey, attempt])).values()];
  const ambiguous = latest.find((attempt) => attempt.state === 'submitting' || attempt.state === 'ambiguous');
  if (ambiguous) return { status: 'failed', phase: 'failed', error: needsReconcileError(ambiguous.itemKey) };
  const submitted = latest.find((attempt) => attempt.state === 'submitted' || attempt.state === 'collected');
  if (submitted) {
    return {
      status: cancelRequestedAt ? 'cancel_requested' : 'recovering',
      phase: 'recovering',
      error: failure === undefined ? submitted.error : normalizeError(failure),
    };
  }
  const failed = latest.find((attempt) => attempt.state === 'failed' && !isAdvisoryItem(attempt.itemKey));
  if (failed) return { status: 'failed', phase: 'failed', error: failed.error };
  if (failure !== undefined && !recoverable) return { status: 'failed', phase: 'failed', error: normalizeError(failure) };
  const hasUnsavedSettlement = latest.some((attempt) => attempt.state === 'settled' && !savedItemIds.has(attempt.itemKey));
  if (hasUnsavedSettlement) {
    return { status: 'recovering', phase: 'recovering', error: failure === undefined ? null : normalizeError(failure) };
  }
  if (cancelRequestedAt) return { status: 'cancelled', phase: 'failed', error: { code: 'cancelled', message: 'job cancelled' } };
  if (latest.length > 0 && latest.every((attempt) => attempt.state === 'settled')) {
    return { status: 'complete', phase: 'complete', error: null };
  }
  if (recoverable) return { status: 'recovering', phase: 'recovering', error: failure === undefined ? null : normalizeError(failure) };
  if (failure !== undefined) return { status: 'failed', phase: 'failed', error: normalizeError(failure) };
  return completed ? { status: 'complete', phase: 'complete', error: null } : { status: 'queued', phase: 'queued', error: null };
}

type FinalizeJobOptions = {
  failure?: unknown;
  completed?: boolean;
  recoverable?: boolean;
  result?: unknown;
  nextAttemptAt?: string | null;
};

type FinalizeJobRow = {
  status: JobOutcome['status'] | 'running';
  cancel_requested_at: string | null;
  progress_current: number;
  progress_total: number;
  result_json: string | null;
  error_json: string | null;
};

const terminalStatuses = new Set<JobOutcome['status']>(['cancelled', 'complete', 'failed']);

function savedItemIds(result: unknown): Set<string> {
  const value = typeof result === 'string' ? parse<{ savedItemIds?: string[] }>(result) : result as { savedItemIds?: string[] } | null;
  return new Set(value?.savedItemIds ?? []);
}

export function finalizeJob(db: Database.Database, jobId: string, options: FinalizeJobOptions = {}): JobOutcome {
  return immediate(db, () => {
    const job = db.prepare(`
      SELECT status, cancel_requested_at, progress_current, progress_total, result_json, error_json
      FROM jobs WHERE id = ?
    `).get(jobId) as FinalizeJobRow | undefined;
    if (!job) throw new Error(`job ${jobId} not found`);

    const wasTerminal = terminalStatuses.has(job.status as JobOutcome['status']);
    const result = options.result === undefined ? job.result_json : JSON.stringify(options.result);
    const saved = savedItemIds(options.result === undefined ? job.result_json : options.result);
    let outcome = wasTerminal
      ? {
          status: job.status as Extract<JobOutcome['status'], 'cancelled' | 'complete' | 'failed'>,
          phase: job.status === 'complete' ? 'complete' as const : 'failed' as const,
          error: parse(job.error_json),
        }
      : deriveJobOutcome(
          jobAttempts(db, jobId), job.cancel_requested_at, options.failure, options.completed,
          saved, options.recoverable,
        );

    if (wasTerminal || terminalStatuses.has(outcome.status) || job.cancel_requested_at) {
      releaseReservedAttempts(db, jobId, 'job_terminal');
      if (!wasTerminal) {
        outcome = deriveJobOutcome(
          jobAttempts(db, jobId), job.cancel_requested_at, options.failure, options.completed,
          saved, options.recoverable,
        );
      }
    }

    const attempts = jobAttempts(db, jobId);
    const progress = progressCount(attempts.filter((attempt) => attempt.state === 'settled').map((attempt) => attempt.itemKey));
    const reserved = activeReservationsForJob(db, jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0);
    const progressCurrent = outcome.status === 'complete' ? job.progress_total : Math.max(job.progress_current, progress);
    const nextAttemptAt = outcome.status === 'recovering' || outcome.status === 'cancel_requested'
      ? options.nextAttemptAt ?? null
      : null;
    db.prepare(`
      UPDATE jobs
      SET status = ?, phase = ?, progress_current = ?, reserved_usd_micros = ?, result_json = ?, error_json = ?,
        next_attempt_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      outcome.status,
      outcome.phase,
      progressCurrent,
      reserved,
      result,
      outcome.error === null ? null : JSON.stringify(outcome.error),
      nextAttemptAt,
      now(),
      jobId,
    );
    return outcome;
  });
}

export function isCancellationRequested(db: Database.Database, jobId: string): boolean {
  const job = db.prepare('SELECT cancel_requested_at FROM jobs WHERE id = ?').get(jobId) as { cancel_requested_at: string | null } | undefined;
  if (!job) throw new Error(`job ${jobId} not found`);
  return job.cancel_requested_at !== null;
}

export function mayStartAttempt(db: Database.Database, jobId: string, itemKey: string): boolean {
  if (isCancellationRequested(db, jobId)) return false;
  const existing = latestAttempt(db, jobId, itemKey);
  if (!existing) return true;
  if (existing.state !== 'released') return false;
  const release = db.prepare("SELECT reason FROM spend_entries WHERE reservation_id = ? AND state = 'released'").get(existing.reservationId) as { reason: string | null } | undefined;
  return release?.reason !== 'job cancelled before provider submission';
}

export function ensureAttempts(
  db: Database.Database,
  jobId: string,
  provider: string,
  items: Array<{ itemKey: string; estimate: CostEstimate }>,
): Map<string, GenerationAttempt> {
  return immediate(db, () => {
    const found = new Map<string, GenerationAttempt>();
    const missing: Array<(typeof items)[number] & { attempt: number }> = [];
    for (const item of items) {
      const existing = latestAttempt(db, jobId, item.itemKey);
      const mayStart = mayStartAttempt(db, jobId, item.itemKey);
      if (existing && (existing.state !== 'released' || !mayStart)) found.set(item.itemKey, existing);
      else if (mayStart) missing.push({ ...item, attempt: (existing?.attempt ?? 0) + 1 });
    }
    const reservations = reserveBatch(db, missing.map(({ itemKey, estimate }) => ({
      jobId,
      estimateUsdMicros: estimate.usdMicros,
      model: estimate.model,
      operation: estimate.operation,
      // a wardrobe call settles as part of its clip check; its own kind lets the review count it apart from the checks
      kind: itemKey.endsWith(WARDROBE_ITEM) ? 'wardrobeCheck' : estimate.operation,
      repair: 'repair' in estimate && estimate.repair === true,
    })));
    missing.forEach((item, index) => {
      const timestamp = now();
      const id = randomUUID();
      db.prepare(`
        INSERT INTO generation_attempts
          (id, job_id, item_key, attempt, reservation_id, state, provider, provider_request_id, submitted_json, result_json, error_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'reserved', ?, NULL, NULL, NULL, NULL, ?, ?)
      `).run(id, jobId, item.itemKey, item.attempt, reservations[index].reservationId, provider, timestamp, timestamp);
      found.set(item.itemKey, getAttempt(db, id));
    });
    projectJob(db, jobId);
    return found;
  });
}

function transition(
  db: Database.Database,
  attemptId: string,
  from: AttemptState | AttemptState[],
  to: AttemptState,
  update: { providerRequestId?: string | null; submitted?: SubmittedGeneration | null; result?: GenerationResult | null; error?: unknown } = {},
): GenerationAttempt {
  const allowed = Array.isArray(from) ? from : [from];
  const placeholders = allowed.map(() => '?').join(',');
  const current = getAttempt(db, attemptId);
  const providerRequestId = update.providerRequestId === undefined ? current.providerRequestId : update.providerRequestId;
  const submitted = update.submitted === undefined ? current.submitted : update.submitted;
  const result = update.result === undefined ? current.result : update.result;
  const error = update.error === undefined ? current.error : update.error;
  const changed = db.prepare(`
    UPDATE generation_attempts
    SET state = ?, provider_request_id = ?, submitted_json = ?, result_json = ?, error_json = ?, updated_at = ?
    WHERE id = ? AND state IN (${placeholders})
  `).run(to, providerRequestId, submitted === null ? null : JSON.stringify(submitted), result === null ? null : JSON.stringify(result), error === null ? null : JSON.stringify(error), now(), attemptId, ...allowed);
  if (!changed.changes) throw new Error(`attempt ${attemptId} cannot transition from ${current.state} to ${to}`);
  return getAttempt(db, attemptId);
}

export function markSubmitting(db: Database.Database, attemptId: string): GenerationAttempt {
  return immediate(db, () => transition(db, attemptId, 'reserved', 'submitting', { error: null }));
}

export function markSubmitted(db: Database.Database, attemptId: string, submitted: SubmittedGeneration): GenerationAttempt {
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    if (attempt.state !== 'submitting') throw new Error(`attempt ${attempt.id} cannot persist a submission from ${attempt.state}`);
    if (submitted.reservationId !== attempt.reservationId || submitted.provider !== attempt.provider) {
      throw new Error(`provider submission does not match attempt ${attempt.id}`);
    }
    markSpendSubmitted(db, attempt.reservationId, submitted.requestId);
    return transition(db, attemptId, 'submitting', 'submitted', { providerRequestId: submitted.requestId, submitted, error: null });
  });
}

export function markCollected(db: Database.Database, attemptId: string, result: GenerationResult): GenerationAttempt {
  return immediate(db, () => transition(db, attemptId, 'submitted', 'collected', { result, error: null }));
}

export function markAttemptError(db: Database.Database, attemptId: string, state: 'ambiguous' | 'failed', error: unknown): GenerationAttempt {
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    const updated = transition(db, attemptId, attempt.state, state, { error: normalizeError(error) });
    projectJob(db, attempt.jobId, state === 'ambiguous' ? needsReconcileError(attempt.itemKey) : normalizeError(error));
    return updated;
  });
}

export function markProviderTerminalFailure(
  db: Database.Database,
  attemptId: string,
  error: unknown,
  confirmedNoCharge = false,
): GenerationAttempt {
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    const reservation = activeReservationsForJob(db, attempt.jobId).find((item) => item.reservationId === attempt.reservationId);
    if (!reservation) throw new Error(`attempt ${attempt.id} has no active reservation`);
    transition(db, attemptId, ['submitting', 'submitted'], 'failed', { error: normalizeError(error) });
    return reconcileAttempt(db, attemptId, confirmedNoCharge
      ? { action: 'release', reason: 'provider confirmed no charge after terminal error' }
      : { action: 'settle', actualUsdMicros: reservation.estimateUsdMicros, reason: 'provider charge unknown after terminal error; settled at reserved amount' });
  });
}

export function saveAttemptError(db: Database.Database, attemptId: string, error: unknown): void {
  const attempt = getAttempt(db, attemptId);
  db.prepare('UPDATE generation_attempts SET error_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(normalizeError(error)), now(), attemptId);
  projectJob(db, attempt.jobId, normalizeError(error));
}

export type GenerationOutputFailure = {
  actualUsdMicros: number;
  providerRequestId: string;
  model: string;
  message: string;
  usage?: LlmUsage;
  outputErrorKind: OutputErrorKind;
  media?: MediaDelivery & { seed?: number };
  repair?: { invalidOutput: string; issues: string[]; repairAllowed: boolean };
};

export function commitOutputFailureSettlement(
  db: Database.Database,
  attemptId: string,
  failure: GenerationOutputFailure,
): GenerationAttempt {
  if (!Number.isSafeInteger(failure.actualUsdMicros) || failure.actualUsdMicros < 0) {
    throw new TypeError('generation output error actualUsdMicros must be a non-negative integer');
  }
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    if (attempt.state === 'settled' && (attempt.error as { code?: string } | null)?.code === 'generation_output_error') return attempt;
    if (attempt.state !== 'submitted' || !attempt.providerRequestId) throw new Error(`attempt ${attempt.id} cannot settle an output failure from ${attempt.state}`);
    if (failure.providerRequestId !== attempt.providerRequestId) {
      throw new Error(`provider output error request id ${failure.providerRequestId} does not match ${attempt.providerRequestId}`);
    }
    settle(db, attempt.reservationId, failure.actualUsdMicros, failure.providerRequestId);
    const error = {
      code: 'generation_output_error',
      name: 'GenerationOutputError',
      message: failure.message,
      outputErrorKind: failure.outputErrorKind,
      actualUsdMicros: failure.actualUsdMicros,
      providerRequestId: failure.providerRequestId,
      model: failure.model,
      ...(failure.media ? { media: failure.media } : {}),
      ...(failure.usage ? { usage: failure.usage } : {}),
      ...(failure.repair ? { repair: failure.repair } : {}),
    };
    const updated = transition(db, attempt.id, 'submitted', 'settled', { error });
    projectJob(db, attempt.jobId, error);
    return updated;
  });
}

export function commitSettlement(db: Database.Database, attemptId: string): GenerationResult {
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    if (attempt.state === 'settled' && attempt.result) return attempt.result;
    if (attempt.state !== 'collected' || !attempt.result || !attempt.providerRequestId) throw new Error(`attempt ${attempt.id} is not ready to settle`);
    settle(db, attempt.reservationId, attempt.result.actualUsdMicros, attempt.providerRequestId);
    transition(db, attempt.id, 'collected', 'settled');
    const row = db.prepare('SELECT result_json FROM jobs WHERE id = ?').get(attempt.jobId) as { result_json: string | null };
    const stored = row.result_json ? JSON.parse(row.result_json) as unknown : null;
    const result = stored && typeof stored === 'object' ? stored as { items?: Record<string, unknown> } : {};
    const items = { ...(result.items ?? {}), [attempt.itemKey]: attempt.result };
    db.prepare('UPDATE jobs SET result_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...result, items }), now(), attempt.jobId);
    projectJob(db, attempt.jobId);
    return attempt.result;
  });
}

/** Frees the job's reserved attempts, or only those of `itemKeys`: a call that was never sent costs nothing. */
export function releaseReservedAttempts(db: Database.Database, jobId: string, reason: string, itemKeys?: readonly string[]): number {
  return immediate(db, () => {
    const attempts = jobAttempts(db, jobId).filter((attempt) => attempt.state === 'reserved' && (!itemKeys || itemKeys.includes(attempt.itemKey)));
    // a release of some items that finds none changes nothing: projecting would clear the job's error
    if (itemKeys && !attempts.length) return 0;
    for (const attempt of attempts) {
      release(db, attempt.reservationId, reason);
      transition(db, attempt.id, 'reserved', 'released', { error: { message: reason } });
    }
    projectJob(db, jobId);
    return attempts.length;
  });
}

export function markSubmittingAmbiguous(db: Database.Database, jobId: string): number {
  return immediate(db, () => {
    const attempts = jobAttempts(db, jobId).filter((attempt) => attempt.state === 'submitting' && !attempt.providerRequestId);
    for (const attempt of attempts) transition(db, attempt.id, 'submitting', 'ambiguous', { error: needsReconcileError(attempt.itemKey) });
    if (attempts.length) projectJob(db, jobId, needsReconcileError(attempts[0].itemKey));
    return attempts.length;
  });
}

export type ReconcileAttemptInput =
  | { action: 'release'; reason: string }
  | { action: 'settle'; actualUsdMicros: number; reason: string };

export class AttemptReconcileConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttemptReconcileConflictError';
  }
}

type TerminalSpendRow = {
  state: 'released' | 'settled';
  actual_usd_micros: number | null;
  reason: string | null;
};

function matchingReconciliation(terminal: TerminalSpendRow, input: ReconcileAttemptInput): boolean {
  const state = input.action === 'release' ? 'released' : 'settled';
  if (terminal.state !== state || terminal.reason !== input.reason.trim()) return false;
  return input.action === 'release' || terminal.actual_usd_micros === input.actualUsdMicros;
}

export function reconcileAttempt(
  db: Database.Database,
  attemptId: string,
  input: ReconcileAttemptInput,
): GenerationAttempt {
  if (!input.reason.trim()) throw new TypeError('reconciliation reason is required');
  if (input.action === 'settle' && (!Number.isSafeInteger(input.actualUsdMicros) || input.actualUsdMicros < 0)) {
    throw new TypeError('actualUsdMicros must be a non-negative integer');
  }
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    const terminal = db.prepare(`
      SELECT state, actual_usd_micros, reason FROM spend_entries
      WHERE reservation_id = ? AND state IN ('released', 'settled')
      ORDER BY created_at, id LIMIT 1
    `).get(attempt.reservationId) as TerminalSpendRow | undefined;
    if (terminal) {
      if (!matchingReconciliation(terminal, input)) throw new AttemptReconcileConflictError(`attempt ${attemptId} was already reconciled differently`);
      return attempt;
    }
    if (attempt.state !== 'ambiguous' && attempt.state !== 'failed') {
      throw new AttemptReconcileConflictError(`attempt ${attemptId} in state ${attempt.state} cannot be reconciled`);
    }
    const reason = input.reason.trim();
    if (input.action === 'release') {
      release(db, attempt.reservationId, reason, { confirmedNoCharge: true });
    } else {
      settleManually(db, attempt.reservationId, input.actualUsdMicros, attempt.providerRequestId, reason);
    }
    const priorError = attempt.error as { message?: unknown } | null;
    const reconciled = transition(db, attempt.id, attempt.state, 'failed', {
      error: {
        code: isContentRejection(priorError) ? CONTENT_REJECTION : 'reconciled',
        action: input.action,
        reason,
        message: typeof priorError?.message === 'string' ? priorError.message : reason,
        ...(input.action === 'settle' ? { actualUsdMicros: input.actualUsdMicros } : {}),
      },
    });
    projectJob(db, attempt.jobId, reconciled.error);
    finalizeJob(db, attempt.jobId);
    return reconciled;
  });
}

export function projectJob(db: Database.Database, jobId: string, error?: unknown): void {
  const attempts = jobAttempts(db, jobId);
  const progress = progressCount(attempts.filter((attempt) => attempt.state === 'settled').map((attempt) => attempt.itemKey));
  const reserved = activeReservationsForJob(db, jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0);
  db.prepare('UPDATE jobs SET progress_current = ?, reserved_usd_micros = ?, error_json = ?, updated_at = ? WHERE id = ?')
    .run(progress, reserved, error === undefined ? null : JSON.stringify(error), now(), jobId);
}

export function needsReconcileError(itemKey: string): { code: string; message: string; itemKey: string } {
  return {
    code: 'needs_reconcile',
    message: `submission state for item ${itemKey} is ambiguous; keep its reservation and reconcile it manually before retrying`,
    itemKey,
  };
}

function normalizeError(error: unknown) {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof WritingRepairNeededError ? { code: 'repair_needed' } : {}),
    ...(error instanceof ProviderTerminalError && error.code ? { code: error.code } : {}),
    ...(error instanceof GenerationOutputError ? { outputErrorKind: error.outputErrorKind } : {}),
  };
}
