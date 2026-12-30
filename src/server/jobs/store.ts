import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { deriveJobOutcome, finalizeJob, jobAttempts, markSubmittingAmbiguous, releaseReservedAttempts, type GenerationAttempt, type JobOutcome } from './attempts.js';
import { firstEpisodeId } from '../db/repositories/episodes.js';

export type JobStatus = 'queued' | 'running' | 'recovering' | 'cancel_requested' | 'cancelled' | 'complete' | 'failed';
export type JobPhase = 'queued' | 'generating' | 'downloading' | 'assembling' | 'recovering' | 'complete' | 'failed';

export type JobItem = Pick<GenerationAttempt, 'itemKey' | 'state' | 'providerRequestId' | 'error'>;

export type Job = {
  id: string;
  projectId: string;
  type: string;
  provider: string;
  status: JobStatus;
  phase: JobPhase;
  progressCurrent: number;
  progressTotal: number;
  reservedUsdMicros: number;
  input: unknown;
  result: unknown;
  error: unknown;
  attempt: number;
  heartbeatAt: string | null;
  cancelRequestedAt: string | null;
  nextAttemptAt: string | null;
  items: JobItem[];
  createdAt: string;
  updatedAt: string;
};

type JobRow = {
  id: string;
  project_id: string;
  episode_id: string | null;
  type: string;
  provider: string;
  status: JobStatus;
  phase: JobPhase | null;
  progress_current: number;
  progress_total: number;
  reserved_usd_micros: number;
  input_json: string;
  result_json: string | null;
  error_json: string | null;
  attempt: number;
  heartbeat_at: string | null;
  cancel_requested_at: string | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
};

const now = () => new Date().toISOString();
const parse = (value: string | null): unknown => value === null ? null : JSON.parse(value);

function latestItems(attempts: GenerationAttempt[]): JobItem[] {
  return [...new Map(attempts.map((attempt) => [attempt.itemKey, attempt])).values()].map(({ itemKey, state, providerRequestId, error }) => ({
    itemKey,
    state,
    providerRequestId,
    error,
  }));
}

export function mapJob(row: JobRow, attempts: GenerationAttempt[] = []): Job {
  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    provider: row.provider,
    status: row.status,
    phase: row.phase ?? 'queued',
    progressCurrent: row.progress_current,
    progressTotal: row.progress_total,
    reservedUsdMicros: row.reserved_usd_micros,
    input: parse(row.input_json),
    result: parse(row.result_json),
    error: parse(row.error_json),
    attempt: row.attempt,
    heartbeatAt: row.heartbeat_at,
    cancelRequestedAt: row.cancel_requested_at,
    nextAttemptAt: row.next_attempt_at,
    items: latestItems(attempts),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const EPISODE_JOB_ACTIONS = new Set(['script', 'shot-list', 'captions', 'keyframes', 'clips']);

function isEpisodeJob(type: string, input: unknown): boolean {
  if (type === 'assemble') return true;
  if (type !== 'pipeline') return false;
  const action = input && typeof input === 'object' && 'action' in input ? (input as { action?: unknown }).action : undefined;
  return typeof action === 'string' && EPISODE_JOB_ACTIONS.has(action);
}

export function createJob(db: Database.Database, input: { type: string; projectId: string; episodeId?: string | null; provider: string; input: unknown; progressTotal?: number }): Job {
  const progressTotal = input.progressTotal ?? 1;
  if (!Number.isSafeInteger(progressTotal) || progressTotal < 0) throw new TypeError('progressTotal must be a non-negative integer');
  const id = randomUUID();
  const timestamp = now();
  const episodeId = input.episodeId !== undefined
    ? input.episodeId
    : isEpisodeJob(input.type, input.input)
      ? firstEpisodeId(db, input.projectId)
      : null;
  db.prepare(`
    INSERT INTO jobs
      (id, project_id, episode_id, type, provider, status, progress_current, progress_total, phase, input_json, result_json, error_json, provider_request_id, attempt, reserved_usd_micros, heartbeat_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, 'queued', ?, NULL, NULL, NULL, 0, 0, NULL, ?, ?)
  `).run(id, input.projectId, episodeId, input.type, input.provider, progressTotal, JSON.stringify(input.input), timestamp, timestamp);
  return getJob(db, id)!;
}

export function getJob(db: Database.Database, id: string): Job | undefined {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
  return row && mapJob(row, jobAttempts(db, id));
}

export function getProjectJobs(db: Database.Database, projectId: string): Job[] {
  return (db.prepare('SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC').all(projectId) as JobRow[])
    .map((row) => mapJob(row, jobAttempts(db, row.id)));
}

export function claimNextJob(db: Database.Database): Job | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'recovering', 'cancel_requested') AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT 1").get(now()) as JobRow | undefined;
    if (!row) {
      db.exec('COMMIT');
      return undefined;
    }
    const timestamp = now();
    const phase = row.status === 'queued' ? 'generating' : 'recovering';
    db.prepare("UPDATE jobs SET status = 'running', phase = ?, attempt = attempt + 1, heartbeat_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(phase, timestamp, timestamp, row.id);
    db.exec('COMMIT');
    return getJob(db, row.id);
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function heartbeat(db: Database.Database, id: string, phase?: JobPhase): void {
  const timestamp = now();
  db.prepare('UPDATE jobs SET heartbeat_at = ?, updated_at = ?, phase = COALESCE(?, phase) WHERE id = ?').run(timestamp, timestamp, phase ?? null, id);
}

type MutableJobStatus = Extract<JobStatus, 'queued' | 'running' | 'recovering' | 'cancel_requested'>;
type MutableJobPhase = Exclude<JobPhase, 'complete' | 'failed'>;

export function updateJob(db: Database.Database, id: string, update: {
  status?: MutableJobStatus;
  phase?: MutableJobPhase;
  progressCurrent?: number;
  progressTotal?: number;
  reservedUsdMicros?: number;
  result?: unknown;
  error?: unknown;
  nextAttemptAt?: string | null;
}): Job {
  if (update.status !== undefined && !['queued', 'running', 'recovering', 'cancel_requested'].includes(update.status)) {
    throw new TypeError('terminal job statuses must be written through finalizeJob');
  }
  if (update.phase !== undefined && !['queued', 'generating', 'downloading', 'assembling', 'recovering'].includes(update.phase)) {
    throw new TypeError('terminal job phases must be written through finalizeJob');
  }
  const current = getJob(db, id);
  if (!current) throw new Error(`job ${id} not found`);
  const value = <T>(next: T | undefined, old: T) => next === undefined ? old : next;
  const timestamp = now();
  db.prepare(`
    UPDATE jobs SET status = ?, phase = ?, progress_current = ?, progress_total = ?, reserved_usd_micros = ?,
      result_json = ?, error_json = ?, next_attempt_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    value(update.status, current.status), value(update.phase, current.phase), value(update.progressCurrent, current.progressCurrent),
    value(update.progressTotal, current.progressTotal), value(update.reservedUsdMicros, current.reservedUsdMicros),
    JSON.stringify(value(update.result, current.result)), JSON.stringify(value(update.error, current.error)),
    value(update.nextAttemptAt, current.nextAttemptAt), timestamp, id,
  );
  return getJob(db, id)!;
}

function recoverStaleJob(db: Database.Database, row: JobRow): JobOutcome {
  markSubmittingAmbiguous(db, row.id);
  const outcome = deriveJobOutcome(jobAttempts(db, row.id), row.cancel_requested_at);
  if (outcome.status === 'failed' || outcome.status === 'cancelled' || outcome.status === 'complete' || row.cancel_requested_at) {
    return finalizeJob(db, row.id);
  }
  releaseReservedAttempts(db, row.id, 'requeued after stale heartbeat before submission');
  return finalizeJob(db, row.id);
}

export function recoverStaleJobs(db: Database.Database, staleBefore: Date): { polling: number; requeued: number; needsReconcile: number } {
  const stale = db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'cancel_requested') AND (heartbeat_at IS NULL OR heartbeat_at < ?)").all(staleBefore.toISOString()) as JobRow[];
  const totals = { polling: 0, requeued: 0, needsReconcile: 0 };
  for (const row of stale) {
    const outcome = recoverStaleJob(db, row);
    if (outcome.status === 'recovering' || outcome.status === 'cancel_requested') totals.polling += 1;
    if (outcome.status === 'queued') totals.requeued += 1;
    if (outcome.status === 'failed' && (outcome.error as { code?: string } | null)?.code === 'needs_reconcile') totals.needsReconcile += 1;
  }
  return totals;
}

export function requestCancellation(db: Database.Database, id: string): Job | undefined {
  const job = getJob(db, id);
  if (!job) return undefined;
  if (job.status === 'complete' || job.status === 'failed' || job.status === 'cancelled') {
    finalizeJob(db, id);
    return getJob(db, id)!;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const timestamp = now();
    db.prepare("UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), status = 'cancel_requested', updated_at = ? WHERE id = ?")
      .run(timestamp, timestamp, id);
    markSubmittingAmbiguous(db, id);
    finalizeJob(db, id);
    db.exec('COMMIT');
    return getJob(db, id)!;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
