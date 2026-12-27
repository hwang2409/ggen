import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { jobAttempts, markSubmittingAmbiguous, releaseReservedAttempts } from './attempts.js';

export type JobStatus = 'queued' | 'running' | 'recovering' | 'cancel_requested' | 'cancelled' | 'complete' | 'failed';
export type JobPhase = 'queued' | 'generating' | 'downloading' | 'assembling' | 'recovering' | 'complete' | 'failed';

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
  createdAt: string;
  updatedAt: string;
};

type JobRow = {
  id: string;
  project_id: string;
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
  created_at: string;
  updated_at: string;
};

const now = () => new Date().toISOString();
const parse = (value: string | null): unknown => value === null ? null : JSON.parse(value);

export function mapJob(row: JobRow): Job {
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createJob(db: Database.Database, input: { type: string; projectId: string; provider: string; input: unknown; progressTotal?: number }): Job {
  const progressTotal = input.progressTotal ?? 1;
  if (!Number.isSafeInteger(progressTotal) || progressTotal < 0) throw new TypeError('progressTotal must be a non-negative integer');
  const id = randomUUID();
  const timestamp = now();
  db.prepare(`
    INSERT INTO jobs
      (id, project_id, type, provider, status, progress_current, progress_total, phase, input_json, result_json, error_json, provider_request_id, attempt, reserved_usd_micros, heartbeat_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'queued', 0, ?, 'queued', ?, NULL, NULL, NULL, 0, 0, NULL, ?, ?)
  `).run(id, input.projectId, input.type, input.provider, progressTotal, JSON.stringify(input.input), timestamp, timestamp);
  return getJob(db, id)!;
}

export function getJob(db: Database.Database, id: string): Job | undefined {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
  return row && mapJob(row);
}

export function getProjectJobs(db: Database.Database, projectId: string): Job[] {
  return (db.prepare('SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC').all(projectId) as JobRow[]).map(mapJob);
}

export function claimNextJob(db: Database.Database): Job | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'recovering', 'cancel_requested') ORDER BY created_at LIMIT 1").get() as JobRow | undefined;
    if (!row) {
      db.exec('COMMIT');
      return undefined;
    }
    const timestamp = now();
    const phase = row.status === 'queued' ? 'generating' : 'recovering';
    db.prepare("UPDATE jobs SET status = 'running', phase = ?, attempt = attempt + 1, heartbeat_at = ?, updated_at = ? WHERE id = ?").run(phase, timestamp, timestamp, row.id);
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

export function updateJob(db: Database.Database, id: string, update: {
  status?: JobStatus;
  phase?: JobPhase;
  progressCurrent?: number;
  progressTotal?: number;
  reservedUsdMicros?: number;
  result?: unknown;
  error?: unknown;
}): Job {
  const current = getJob(db, id);
  if (!current) throw new Error(`job ${id} not found`);
  const value = <T>(next: T | undefined, old: T) => next === undefined ? old : next;
  const timestamp = now();
  db.prepare(`
    UPDATE jobs SET status = ?, phase = ?, progress_current = ?, progress_total = ?, reserved_usd_micros = ?,
      result_json = ?, error_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    value(update.status, current.status), value(update.phase, current.phase), value(update.progressCurrent, current.progressCurrent),
    value(update.progressTotal, current.progressTotal), value(update.reservedUsdMicros, current.reservedUsdMicros),
    JSON.stringify(value(update.result, current.result)), JSON.stringify(value(update.error, current.error)), timestamp, id,
  );
  return getJob(db, id)!;
}

export function recoverStaleJobs(db: Database.Database, staleBefore: Date): { polling: number; requeued: number; needsReconcile: number } {
  const stale = db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'cancel_requested') AND (heartbeat_at IS NULL OR heartbeat_at < ?)").all(staleBefore.toISOString()) as JobRow[];
  let polling = 0;
  let requeued = 0;
  let needsReconcile = 0;
  for (const row of stale) {
    if (markSubmittingAmbiguous(db, row.id)) {
      db.prepare("UPDATE jobs SET status = 'failed', phase = 'failed', updated_at = ? WHERE id = ?").run(now(), row.id);
      needsReconcile += 1;
      continue;
    }
    const cancellationRequested = row.cancel_requested_at !== null;
    const released = releaseReservedAttempts(db, row.id, cancellationRequested
      ? 'job cancelled before provider submission'
      : 'requeued after stale heartbeat before submission');
    const attempts = jobAttempts(db, row.id);
    if (attempts.some((attempt) => attempt.state === 'ambiguous')) {
      db.prepare("UPDATE jobs SET status = 'failed', phase = 'failed', updated_at = ? WHERE id = ?").run(now(), row.id);
      needsReconcile += 1;
      continue;
    }
    if (attempts.some((attempt) => attempt.state === 'submitted' || attempt.state === 'collected')) {
      db.prepare("UPDATE jobs SET status = ?, phase = 'recovering', updated_at = ? WHERE id = ?")
        .run(cancellationRequested ? 'cancel_requested' : 'recovering', now(), row.id);
      polling += 1;
      continue;
    }
    if (!released && attempts.length > 0 && attempts.every((attempt) => attempt.state === 'settled')) {
      db.prepare("UPDATE jobs SET status = ?, phase = ?, updated_at = ? WHERE id = ?")
        .run(cancellationRequested ? 'cancelled' : 'complete', cancellationRequested ? 'failed' : 'complete', now(), row.id);
      continue;
    }
    db.prepare('UPDATE jobs SET status = ?, phase = ?, updated_at = ? WHERE id = ?')
      .run(cancellationRequested ? 'cancelled' : 'queued', cancellationRequested ? 'failed' : 'queued', now(), row.id);
    if (!cancellationRequested) requeued += 1;
  }
  return { polling, requeued, needsReconcile };
}

export function requestCancellation(db: Database.Database, id: string): Job | undefined {
  const job = getJob(db, id);
  if (!job) return undefined;
  if (job.status === 'complete' || job.status === 'failed' || job.status === 'cancelled') return job;
  db.exec('BEGIN IMMEDIATE');
  try {
    const timestamp = now();
    db.prepare("UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), status = 'cancel_requested', updated_at = ? WHERE id = ?")
      .run(timestamp, timestamp, id);
    releaseReservedAttempts(db, id, 'job cancelled before provider submission');
    let result: Job;
    if (markSubmittingAmbiguous(db, id)) {
      result = updateJob(db, id, { status: 'failed', phase: 'failed' });
    } else if (jobAttempts(db, id).some((attempt) => attempt.state === 'submitted' || attempt.state === 'collected')) {
      result = updateJob(db, id, { status: 'cancel_requested' });
    } else {
      result = updateJob(db, id, { status: 'cancelled', phase: 'failed', error: { code: 'cancelled', message: 'job cancelled' } });
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
