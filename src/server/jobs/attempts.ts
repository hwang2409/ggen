import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { CostEstimate, GenerationResult } from '../providers/types.js';
import { activeReservationsForJob, markSubmitted as markSpendSubmitted, release, reserveBatch, settle } from '../spend/index.js';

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
  const failed = latest.find((attempt) => attempt.state === 'failed');
  if (failed) return { status: 'failed', phase: 'failed', error: failed.error };
  if (latest.length > 0 && latest.every((attempt) => attempt.state === 'settled')) {
    if (cancelRequestedAt) {
      return { status: 'cancelled', phase: 'failed', error: { code: 'cancelled', message: 'job cancelled after submitted work completed' } };
    }
    if (latest.every((attempt) => savedItemIds.has(attempt.itemKey))) {
      return { status: 'complete', phase: 'complete', error: null };
    }
    return { status: 'recovering', phase: 'recovering', error: failure === undefined ? null : normalizeError(failure) };
  }
  if (recoverable) return { status: 'recovering', phase: 'recovering', error: failure === undefined ? null : normalizeError(failure) };
  if (cancelRequestedAt) return { status: 'cancelled', phase: 'failed', error: { code: 'cancelled', message: 'job cancelled' } };
  if (failure !== undefined) return { status: 'failed', phase: 'failed', error: normalizeError(failure) };
  return completed
    ? { status: 'complete', phase: 'complete', error: null }
    : { status: 'queued', phase: 'queued', error: null };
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

function savedItemIds(resultJson: string | null): Set<string> {
  const result = parse<{ savedItemIds?: string[] }>(resultJson);
  return new Set(result?.savedItemIds ?? []);
}

export function finalizeJob(db: Database.Database, jobId: string, options: FinalizeJobOptions = {}): JobOutcome {
  return immediate(db, () => {
    const job = db.prepare(`
      SELECT status, cancel_requested_at, progress_current, progress_total, result_json, error_json
      FROM jobs WHERE id = ?
    `).get(jobId) as FinalizeJobRow | undefined;
    if (!job) throw new Error(`job ${jobId} not found`);

    const wasTerminal = terminalStatuses.has(job.status as JobOutcome['status']);
    let outcome = wasTerminal
      ? {
          status: job.status as Extract<JobOutcome['status'], 'cancelled' | 'complete' | 'failed'>,
          phase: job.status === 'complete' ? 'complete' as const : 'failed' as const,
          error: parse(job.error_json),
        }
      : deriveJobOutcome(
          jobAttempts(db, jobId), job.cancel_requested_at, options.failure, options.completed,
          savedItemIds(job.result_json), options.recoverable,
        );

    if (wasTerminal || terminalStatuses.has(outcome.status) || job.cancel_requested_at) {
      releaseReservedAttempts(db, jobId, 'job_terminal');
      if (!wasTerminal) {
        outcome = deriveJobOutcome(
          jobAttempts(db, jobId), job.cancel_requested_at, options.failure, options.completed,
          savedItemIds(job.result_json), options.recoverable,
        );
      }
    }

    const attempts = jobAttempts(db, jobId);
    const progress = new Set(attempts.filter((attempt) => attempt.state === 'settled').map((attempt) => attempt.itemKey)).size;
    const reserved = activeReservationsForJob(db, jobId).reduce((sum, reservation) => sum + reservation.estimateUsdMicros, 0);
    const result = options.result === undefined ? job.result_json : JSON.stringify(options.result);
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
    const reservations = reserveBatch(db, missing.map(({ estimate }) => ({
      jobId,
      estimateUsdMicros: estimate.usdMicros,
      model: estimate.model,
      operation: estimate.operation,
    })));
    missing.forEach((item, index) => {
      const timestamp = now();
      const id = randomUUID();
      db.prepare(`
        INSERT INTO generation_attempts
          (id, job_id, item_key, attempt, reservation_id, state, provider, provider_request_id, result_json, error_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'reserved', ?, NULL, NULL, NULL, ?, ?)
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
  update: { providerRequestId?: string | null; result?: GenerationResult | null; error?: unknown } = {},
): GenerationAttempt {
  const allowed = Array.isArray(from) ? from : [from];
  const placeholders = allowed.map(() => '?').join(',');
  const current = getAttempt(db, attemptId);
  const providerRequestId = update.providerRequestId === undefined ? current.providerRequestId : update.providerRequestId;
  const result = update.result === undefined ? current.result : update.result;
  const error = update.error === undefined ? current.error : update.error;
  const changed = db.prepare(`
    UPDATE generation_attempts
    SET state = ?, provider_request_id = ?, result_json = ?, error_json = ?, updated_at = ?
    WHERE id = ? AND state IN (${placeholders})
  `).run(to, providerRequestId, result === null ? null : JSON.stringify(result), error === null ? null : JSON.stringify(error), now(), attemptId, ...allowed);
  if (!changed.changes) throw new Error(`attempt ${attemptId} cannot transition from ${current.state} to ${to}`);
  return getAttempt(db, attemptId);
}

export function markSubmitting(db: Database.Database, attemptId: string): GenerationAttempt {
  return immediate(db, () => transition(db, attemptId, 'reserved', 'submitting', { error: null }));
}

export function markSubmitted(db: Database.Database, attemptId: string, providerRequestId: string): GenerationAttempt {
  return immediate(db, () => {
    const attempt = getAttempt(db, attemptId);
    if (attempt.state !== 'submitting') throw new Error(`attempt ${attempt.id} cannot persist a submission from ${attempt.state}`);
    markSpendSubmitted(db, attempt.reservationId, providerRequestId);
    return transition(db, attemptId, 'submitting', 'submitted', { providerRequestId, error: null });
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
    if (confirmedNoCharge) release(db, attempt.reservationId, 'provider confirmed terminal failure without charge', { confirmedNoCharge: true });
    const projectedError = confirmedNoCharge ? normalizeError(error) : needsReconcileError(attempt.itemKey);
    const updated = transition(db, attemptId, 'submitted', 'failed', { error: projectedError });
    projectJob(db, attempt.jobId, projectedError);
    return updated;
  });
}

export function saveAttemptError(db: Database.Database, attemptId: string, error: unknown): void {
  const attempt = getAttempt(db, attemptId);
  db.prepare('UPDATE generation_attempts SET error_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(normalizeError(error)), now(), attemptId);
  projectJob(db, attempt.jobId, normalizeError(error));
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

export function releaseReservedAttempts(db: Database.Database, jobId: string, reason: string): number {
  return immediate(db, () => {
    const attempts = jobAttempts(db, jobId).filter((attempt) => attempt.state === 'reserved');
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

export function projectJob(db: Database.Database, jobId: string, error?: unknown): void {
  const attempts = jobAttempts(db, jobId);
  const progress = new Set(attempts.filter((attempt) => attempt.state === 'settled').map((attempt) => attempt.itemKey)).size;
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

function normalizeError(error: unknown): { name: string; message: string } {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
  };
}
