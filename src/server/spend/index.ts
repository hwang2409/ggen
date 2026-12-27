import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type Reservation = {
  reservationId: string;
  jobId: string;
  estimateUsdMicros: number;
  model: string;
  operation: string;
};

export type ReserveInput = Omit<Reservation, 'reservationId'>;

export type SpendLineItem = {
  id: string;
  reservationId: string | null;
  jobId: string | null;
  state: string;
  model: string | null;
  operation: string;
  estimatedUsdMicros: number;
  actualUsdMicros: number | null;
  providerRequestId: string | null;
  reason: string | null;
  createdAt: string;
};

export type SpendSummary = {
  settledUsdMicros: number;
  reservedUsdMicros: number;
  availableToPlannedUsdMicros: number;
  availableToHardUsdMicros: number;
  paidDisabled: boolean;
  lineItems: SpendLineItem[];
};

type SettingsRow = {
  planned_cap_usd_micros: number;
  hard_cap_usd_micros: number;
  paid_disabled: number;
};

type EntryRow = {
  id: string;
  reservation_id: string | null;
  job_id: string | null;
  state: string;
  model: string | null;
  operation: string;
  estimated_usd_micros: number;
  actual_usd_micros: number | null;
  provider_request_id: string | null;
  reason: string | null;
  created_at: string;
};

export class CapExceededError extends Error {
  readonly availableUsdMicros: number;

  constructor(availableUsdMicros: number) {
    super(`spend cap exceeded; ${availableUsdMicros} USD micros available`);
    this.name = 'CapExceededError';
    this.availableUsdMicros = availableUsdMicros;
  }
}

export class PaidDisabledError extends Error {
  constructor() {
    super('paid generation is disabled after a spend invariant breach');
    this.name = 'PaidDisabledError';
  }
}

export class ConflictingSettlementError extends Error {
  constructor(reservationId: string) {
    super(`reservation ${reservationId} was already settled with different details`);
    this.name = 'ConflictingSettlementError';
  }
}

export class InvalidReservationError extends Error {
  constructor(reservationId: string) {
    super(`reservation ${reservationId} is not active`);
    this.name = 'InvalidReservationError';
  }
}

function assertMicros(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative integer`);
}

function now(): string {
  return new Date().toISOString();
}

function beginImmediate<T>(db: Database.Database, work: () => T): T {
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function settings(db: Database.Database): SettingsRow {
  const row = db.prepare('SELECT planned_cap_usd_micros, hard_cap_usd_micros, paid_disabled FROM settings WHERE id = 1').get() as SettingsRow | undefined;
  if (!row) throw new Error('spend settings are missing');
  return row;
}

function totals(db: Database.Database): { settled: number; reserved: number } {
  const settled = db.prepare("SELECT COALESCE(SUM(actual_usd_micros), 0) value FROM spend_entries WHERE state = 'settled'").get() as { value: number };
  const reserved = db.prepare(`
    SELECT COALESCE(SUM(r.estimated_usd_micros), 0) value
    FROM spend_entries r
    WHERE r.state = 'reserved'
      AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = r.id AND terminal.state IN ('settled', 'released')
      )
  `).get() as { value: number };
  return { settled: settled.value, reserved: reserved.value };
}

function insertReservation(db: Database.Database, input: ReserveInput): Reservation {
  const reservationId = randomUUID();
  const timestamp = now();
  db.prepare(`
    INSERT INTO spend_entries
      (id, job_id, state, model, operation, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
    VALUES (?, ?, 'reserved', ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)
  `).run(reservationId, input.jobId, input.model, input.operation, input.estimateUsdMicros, timestamp, timestamp);
  return { reservationId, ...input };
}

function ensureCapacity(db: Database.Database, estimateUsdMicros: number): void {
  const config = settings(db);
  if (config.paid_disabled && estimateUsdMicros > 0) throw new PaidDisabledError();
  const current = totals(db);
  const cap = Math.min(config.planned_cap_usd_micros, config.hard_cap_usd_micros);
  const available = Math.max(0, cap - current.settled - current.reserved);
  if (estimateUsdMicros > available) throw new CapExceededError(available);
}

export function reserve(db: Database.Database, input: ReserveInput): Reservation {
  assertMicros(input.estimateUsdMicros, 'estimateUsdMicros');
  return beginImmediate(db, () => {
    ensureCapacity(db, input.estimateUsdMicros);
    return insertReservation(db, input);
  });
}

export function reserveBatch(db: Database.Database, inputs: ReserveInput[]): Reservation[] {
  for (const input of inputs) assertMicros(input.estimateUsdMicros, 'estimateUsdMicros');
  const total = inputs.reduce((sum, input) => sum + input.estimateUsdMicros, 0);
  if (!Number.isSafeInteger(total)) throw new TypeError('batch estimate exceeds safe integer range');
  return beginImmediate(db, () => {
    ensureCapacity(db, total);
    return inputs.map((input) => insertReservation(db, input));
  });
}

function reservationEntry(db: Database.Database, reservationId: string): EntryRow | undefined {
  return db.prepare("SELECT * FROM spend_entries WHERE id = ? AND state = 'reserved'").get(reservationId) as EntryRow | undefined;
}

function terminalEntry(db: Database.Database, reservationId: string): EntryRow | undefined {
  return db.prepare("SELECT * FROM spend_entries WHERE reservation_id = ? AND state IN ('settled', 'released') ORDER BY created_at, id LIMIT 1").get(reservationId) as EntryRow | undefined;
}

function activeReservation(db: Database.Database, reservationId: string, allowSubmitted: boolean): Reservation {
  const entry = reservationEntry(db, reservationId);
  const submitted = db.prepare("SELECT 1 FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").get(reservationId);
  if (!entry || terminalEntry(db, reservationId) || (submitted && !allowSubmitted)) throw new InvalidReservationError(reservationId);
  return {
    reservationId,
    jobId: entry.job_id ?? '',
    estimateUsdMicros: entry.estimated_usd_micros,
    model: entry.model ?? '',
    operation: entry.operation,
  };
}

export function assertActiveReservation(db: Database.Database, reservationId: string): Reservation {
  return activeReservation(db, reservationId, false);
}

export function markSubmitted(db: Database.Database, reservationId: string, providerRequestId: string): void {
  beginImmediate(db, () => {
    const existing = db.prepare("SELECT provider_request_id FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").get(reservationId) as { provider_request_id: string } | undefined;
    if (existing) {
      if (existing.provider_request_id !== providerRequestId) throw new Error(`reservation ${reservationId} has a different provider request`);
      return;
    }
    const reservation = assertActiveReservation(db, reservationId);
    const timestamp = now();
    db.prepare(`
      INSERT INTO spend_entries
        (id, job_id, state, model, operation, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'submitted', ?, ?, 0, NULL, ?, ?, ?, ?, NULL)
    `).run(randomUUID(), reservation.jobId, reservation.model, reservation.operation, providerRequestId, timestamp, timestamp, reservationId);
    db.prepare('UPDATE jobs SET provider_request_id = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?').run(providerRequestId, timestamp, timestamp, reservation.jobId);
  });
}

export function settle(db: Database.Database, reservationId: string, actualUsdMicros: number, providerRequestId: string): SpendLineItem {
  assertMicros(actualUsdMicros, 'actualUsdMicros');
  return beginImmediate(db, () => {
    const existing = db.prepare("SELECT * FROM spend_entries WHERE reservation_id = ? AND state = 'settled'").get(reservationId) as EntryRow | undefined;
    if (existing) {
      if (existing.actual_usd_micros !== actualUsdMicros || existing.provider_request_id !== providerRequestId) throw new ConflictingSettlementError(reservationId);
      return mapLineItem(existing);
    }
    const reservation = activeReservation(db, reservationId, true);
    const submitted = db.prepare("SELECT provider_request_id FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").get(reservationId) as { provider_request_id: string } | undefined;
    if (submitted && submitted.provider_request_id !== providerRequestId) throw new ConflictingSettlementError(reservationId);
    const id = randomUUID();
    const createdAt = now();
    db.prepare(`
      INSERT INTO spend_entries
        (id, job_id, state, model, operation, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'settled', ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(id, reservation.jobId, reservation.model, reservation.operation, reservation.estimateUsdMicros, actualUsdMicros, providerRequestId, createdAt, createdAt, reservationId);
    if (actualUsdMicros > reservation.estimateUsdMicros) db.prepare('UPDATE settings SET paid_disabled = 1 WHERE id = 1').run();
    return mapLineItem(db.prepare('SELECT * FROM spend_entries WHERE id = ?').get(id) as EntryRow);
  });
}

export function release(db: Database.Database, reservationId: string, reason: string, options: { confirmedNoCharge?: boolean } = {}): SpendLineItem {
  if (!reason.trim()) throw new TypeError('release reason is required');
  return beginImmediate(db, () => {
    const existing = db.prepare("SELECT * FROM spend_entries WHERE reservation_id = ? AND state = 'released'").get(reservationId) as EntryRow | undefined;
    if (existing) return mapLineItem(existing);
    const reservation = activeReservation(db, reservationId, true);
    const submitted = db.prepare("SELECT 1 FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").get(reservationId);
    if (submitted && !options.confirmedNoCharge) throw new Error('submitted reservations require confirmedNoCharge before release');
    const id = randomUUID();
    const createdAt = now();
    db.prepare(`
      INSERT INTO spend_entries
        (id, job_id, state, model, operation, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'released', ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
    `).run(id, reservation.jobId, reservation.model, reservation.operation, reservation.estimateUsdMicros, createdAt, createdAt, reservationId, reason);
    return mapLineItem(db.prepare('SELECT * FROM spend_entries WHERE id = ?').get(id) as EntryRow);
  });
}

export function isProviderRequestSettled(db: Database.Database, jobId: string, providerRequestId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM spend_entries settled
    JOIN spend_entries reservation ON reservation.id = settled.reservation_id
    WHERE reservation.job_id = ? AND settled.provider_request_id = ? AND settled.state = 'settled'
  `).get(jobId, providerRequestId));
}

export function reservationForProviderRequest(db: Database.Database, jobId: string, providerRequestId: string): Reservation | undefined {
  const row = db.prepare(`
    SELECT r.* FROM spend_entries r
    JOIN spend_entries submitted ON submitted.reservation_id = r.id AND submitted.state = 'submitted'
    WHERE r.job_id = ? AND submitted.provider_request_id = ? AND r.state = 'reserved'
  `).get(jobId, providerRequestId) as EntryRow | undefined;
  if (!row || terminalEntry(db, row.id)) return undefined;
  return {
    reservationId: row.id,
    jobId: row.job_id ?? '',
    estimateUsdMicros: row.estimated_usd_micros,
    model: row.model ?? '',
    operation: row.operation,
  };
}

export function activeReservationsForJob(db: Database.Database, jobId: string): Reservation[] {
  const rows = db.prepare(`
    SELECT r.* FROM spend_entries r
    WHERE r.job_id = ? AND r.state = 'reserved'
      AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = r.id AND terminal.state IN ('settled', 'released')
      )
  `).all(jobId) as EntryRow[];
  return rows.map((row) => ({
    reservationId: row.id,
    jobId: row.job_id ?? '',
    estimateUsdMicros: row.estimated_usd_micros,
    model: row.model ?? '',
    operation: row.operation,
  }));
}

function mapLineItem(row: EntryRow): SpendLineItem {
  return {
    id: row.id,
    reservationId: row.reservation_id,
    jobId: row.job_id,
    state: row.state,
    model: row.model,
    operation: row.operation,
    estimatedUsdMicros: row.estimated_usd_micros,
    actualUsdMicros: row.actual_usd_micros,
    providerRequestId: row.provider_request_id,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export function getSpendSummary(db: Database.Database): SpendSummary {
  const config = settings(db);
  const current = totals(db);
  const rows = db.prepare('SELECT * FROM spend_entries ORDER BY created_at, id').all() as EntryRow[];
  return {
    settledUsdMicros: current.settled,
    reservedUsdMicros: current.reserved,
    availableToPlannedUsdMicros: Math.max(0, config.planned_cap_usd_micros - current.settled - current.reserved),
    availableToHardUsdMicros: Math.max(0, config.hard_cap_usd_micros - current.settled - current.reserved),
    paidDisabled: Boolean(config.paid_disabled),
    lineItems: rows.map(mapLineItem),
  };
}
