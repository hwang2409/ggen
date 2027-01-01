import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ACTIONS, isPipelineAction } from '../../shared/actions.js';
import type { OpenReservation, ProjectSpendResponse, ProjectSpendStage, UpdateSpendSettingsRequest } from '../../shared/schema/spend.js';

export type Reservation = {
  reservationId: string;
  jobId: string;
  estimateUsdMicros: number;
  model: string;
  operation: string;
  kind: string;
  repair: boolean;
};

export type ReserveInput = Omit<Reservation, 'reservationId' | 'kind' | 'repair'> & Partial<Pick<Reservation, 'kind' | 'repair'>>;

export type SpendLineItem = {
  id: string;
  reservationId: string | null;
  jobId: string | null;
  state: string;
  model: string | null;
  operation: string;
  kind: string | null;
  repair: boolean;
  estimatedUsdMicros: number;
  actualUsdMicros: number | null;
  providerRequestId: string | null;
  reason: string | null;
  createdAt: string;
};

export type SpendSummary = {
  settledUsdMicros: number;
  reservedUsdMicros: number;
  unattributedSettledUsdMicros: number;
  unattributedReservedUsdMicros: number;
  plannedCapUsdMicros: number;
  hardCapUsdMicros: number;
  availableToPlannedUsdMicros: number;
  availableToHardUsdMicros: number;
  paidDisabled: boolean;
  /** While paused: the latest settled entry that cost more than its reservation, the one that paused paid work. */
  paidPausedBy: SpendLineItem | null;
  /** When the user last cleared the pause; null before the first resume. */
  paidResumedAt: string | null;
  lineItems: SpendLineItem[];
};

type SettingsRow = {
  planned_cap_usd_micros: number;
  hard_cap_usd_micros: number;
  paid_disabled: number;
  paid_resumed_at: string | null;
};

type EntryRow = {
  id: string;
  reservation_id: string | null;
  job_id: string | null;
  state: string;
  model: string | null;
  operation: string;
  kind: string | null;
  repair: number;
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

export class OpenReservationsError extends Error {
  readonly openReservations: number;

  constructor(readonly open: OpenReservation[]) {
    const count = open.length;
    super(`${count} reservation${count === 1 ? ' is' : 's are'} still open; resume paid generation after ${count === 1 ? 'it settles or is released' : 'they settle or are released'}`);
    this.name = 'OpenReservationsError';
    this.openReservations = count;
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
  if (db.inTransaction) return work();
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
  const row = db.prepare('SELECT planned_cap_usd_micros, hard_cap_usd_micros, paid_disabled, paid_resumed_at FROM settings WHERE id = 1').get() as SettingsRow | undefined;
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
      (id, job_id, state, model, operation, kind, repair, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
    VALUES (?, ?, 'reserved', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)
  `).run(reservationId, input.jobId, input.model, input.operation, input.kind ?? input.operation, Number(input.repair ?? false), input.estimateUsdMicros, timestamp, timestamp);
  return { reservationId, ...input, kind: input.kind ?? input.operation, repair: input.repair ?? false };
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
    kind: entry.kind ?? entry.operation,
    repair: Boolean(entry.repair),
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
        (id, job_id, state, model, operation, kind, repair, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'submitted', ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, NULL)
    `).run(randomUUID(), reservation.jobId, reservation.model, reservation.operation, reservation.kind, Number(reservation.repair), providerRequestId, timestamp, timestamp, reservationId);
  });
}

function settleReservation(
  db: Database.Database,
  reservationId: string,
  actualUsdMicros: number,
  providerRequestId: string | null,
  reason: string | null,
): SpendLineItem {
  assertMicros(actualUsdMicros, 'actualUsdMicros');
  return beginImmediate(db, () => {
    const existing = db.prepare("SELECT * FROM spend_entries WHERE reservation_id = ? AND state = 'settled'").get(reservationId) as EntryRow | undefined;
    if (existing) {
      if (existing.actual_usd_micros !== actualUsdMicros || existing.provider_request_id !== providerRequestId || existing.reason !== reason) {
        throw new ConflictingSettlementError(reservationId);
      }
      return mapLineItem(existing);
    }
    const reservation = activeReservation(db, reservationId, true);
    const submitted = db.prepare("SELECT provider_request_id FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").get(reservationId) as { provider_request_id: string } | undefined;
    if (submitted && submitted.provider_request_id !== providerRequestId) throw new ConflictingSettlementError(reservationId);
    const id = randomUUID();
    const createdAt = now();
    db.prepare(`
      INSERT INTO spend_entries
        (id, job_id, state, model, operation, kind, repair, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'settled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, reservation.jobId, reservation.model, reservation.operation, reservation.kind, Number(reservation.repair), reservation.estimateUsdMicros, actualUsdMicros, providerRequestId, createdAt, createdAt, reservationId, reason);
    if (actualUsdMicros > reservation.estimateUsdMicros) db.prepare('UPDATE settings SET paid_disabled = 1 WHERE id = 1').run();
    return mapLineItem(db.prepare('SELECT * FROM spend_entries WHERE id = ?').get(id) as EntryRow);
  });
}

export function settle(db: Database.Database, reservationId: string, actualUsdMicros: number, providerRequestId: string): SpendLineItem {
  return settleReservation(db, reservationId, actualUsdMicros, providerRequestId, null);
}

export function settleManually(
  db: Database.Database,
  reservationId: string,
  actualUsdMicros: number,
  providerRequestId: string | null,
  reason: string,
): SpendLineItem {
  if (!reason.trim()) throw new TypeError('settlement reason is required');
  return settleReservation(db, reservationId, actualUsdMicros, providerRequestId, reason.trim());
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
        (id, job_id, state, model, operation, kind, repair, estimated_usd_micros, actual_usd_micros, provider_request_id, created_at, updated_at, reservation_id, reason)
      VALUES (?, ?, 'released', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
    `).run(id, reservation.jobId, reservation.model, reservation.operation, reservation.kind, Number(reservation.repair), reservation.estimateUsdMicros, createdAt, createdAt, reservationId, reason);
    return mapLineItem(db.prepare('SELECT * FROM spend_entries WHERE id = ?').get(id) as EntryRow);
  });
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
    kind: row.kind ?? row.operation,
    repair: Boolean(row.repair),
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
    kind: row.kind,
    repair: Boolean(row.repair),
    estimatedUsdMicros: row.estimated_usd_micros,
    actualUsdMicros: row.actual_usd_micros,
    providerRequestId: row.provider_request_id,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

// an entry counts in the first stage that its job's action or its own operation names
function stageFor(action: unknown, operation: string): ProjectSpendStage {
  const byAction = isPipelineAction(action) ? ACTIONS[action].stage : undefined;
  if (byAction === 'references' || operation === 'character_ref') return 'references';
  if (byAction === 'end_frames' || operation === 'end_keyframe') return 'end_frames';
  if (byAction === 'keyframes' || operation === 'keyframe' || operation === 'keyframeCheck') return 'keyframes';
  if (byAction === 'clips' || operation === 'clip' || operation === 'clipCheck') return 'clips';
  if (byAction === 'assembly' || operation === 'assembly') return 'assembly';
  return 'story';
}

export function getProjectSpend(db: Database.Database, projectId: string): ProjectSpendResponse {
  const rows = db.prepare(`
    SELECT e.*, j.input_json FROM spend_entries e
    LEFT JOIN jobs j ON j.id = e.job_id
    WHERE j.project_id = ? AND (
      e.state = 'settled' OR (e.state = 'reserved' AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = e.id AND terminal.state IN ('settled', 'released')
      ))
    ) ORDER BY e.created_at, e.id
  `).all(projectId) as (EntryRow & { input_json: string })[];
  const buckets = new Map<string, { stage: ProjectSpendStage; model: string | null; settledUsdMicros: number; reservedUsdMicros: number }>();
  for (const row of rows) {
    const input = JSON.parse(row.input_json) as { action?: unknown };
    const stage = stageFor(input.action, row.operation);
    const key = `${stage}\u0000${row.model ?? ''}`;
    const bucket = buckets.get(key) ?? { stage, model: row.model, settledUsdMicros: 0, reservedUsdMicros: 0 };
    if (row.state === 'settled') bucket.settledUsdMicros += row.actual_usd_micros ?? 0;
    if (row.state === 'reserved') bucket.reservedUsdMicros += row.estimated_usd_micros;
    buckets.set(key, bucket);
  }
  const result = [...buckets.values()];
  return {
    projectId,
    settledUsdMicros: result.reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0),
    reservedUsdMicros: result.reduce((sum, bucket) => sum + bucket.reservedUsdMicros, 0),
    buckets: result,
  };
}

function lastOverrun(rows: EntryRow[]): SpendLineItem | null {
  const row = rows.filter((entry) => entry.state === 'settled' && (entry.actual_usd_micros ?? 0) > entry.estimated_usd_micros).at(-1);
  return row ? mapLineItem(row) : null;
}

function unattributedTotals(db: Database.Database): { settled: number; reserved: number } {
  const settled = db.prepare(`
    SELECT COALESCE(SUM(e.actual_usd_micros), 0) value
    FROM spend_entries e LEFT JOIN jobs j ON j.id = e.job_id
    WHERE j.id IS NULL AND e.state = 'settled'
  `).get() as { value: number };
  const reserved = db.prepare(`
    SELECT COALESCE(SUM(e.estimated_usd_micros), 0) value
    FROM spend_entries e LEFT JOIN jobs j ON j.id = e.job_id
    WHERE j.id IS NULL AND e.state = 'reserved'
      AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = e.id AND terminal.state IN ('settled', 'released')
      )
  `).get() as { value: number };
  return { settled: settled.value, reserved: reserved.value };
}

/** Returns null if the hard cap would be below committed spend. Serialize with reservations and settlements. */
export function updateSpendSettings(db: Database.Database, caps: UpdateSpendSettingsRequest): SpendSummary | null {
  return beginImmediate(db, () => {
    const { settled, reserved } = totals(db);
    if (caps.hardCapUsdMicros < settled + reserved) return null;
    db.prepare('UPDATE settings SET planned_cap_usd_micros = ?, hard_cap_usd_micros = ? WHERE id = 1')
      .run(caps.plannedCapUsdMicros, caps.hardCapUsdMicros);
    return getSpendSummary(db);
  });
}

/** Reservations with no settled or released row: reserved, or submitted to the provider and not yet answered. */
function openReservations(db: Database.Database): OpenReservation[] {
  const rows = db.prepare(`
    SELECT r.id, r.operation, r.kind, r.model, r.created_at, r.job_id, j.status job_status, j.project_id, p.title project_title,
      EXISTS (SELECT 1 FROM spend_entries s WHERE s.reservation_id = r.id AND s.state = 'submitted') submitted
    FROM spend_entries r LEFT JOIN jobs j ON j.id = r.job_id LEFT JOIN projects p ON p.id = j.project_id
    WHERE r.state = 'reserved'
      AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = r.id AND terminal.state IN ('settled', 'released')
      )
    ORDER BY r.created_at, r.id
  `).all() as Array<{ id: string; operation: string; kind: string | null; model: string | null; created_at: string; job_id: string | null; job_status: string | null; project_id: string | null; project_title: string | null; submitted: number }>;
  return rows.map((row) => ({
    reservationId: row.id, operation: row.operation, kind: row.kind, model: row.model, submitted: Boolean(row.submitted), since: row.created_at,
    jobId: row.job_id, jobStatus: row.job_status, projectId: row.project_id, projectTitle: row.project_title,
  }));
}

/**
 * Clears the pause that an overrun sets. Refused while any reservation is open (reserved or submitted, not settled or
 * released), since that call could overrun too. A no-op when paid work is not paused. A later overrun pauses again.
 */
export function resumePaid(db: Database.Database): void {
  beginImmediate(db, () => {
    if (!settings(db).paid_disabled) return;
    const open = openReservations(db);
    if (open.length > 0) throw new OpenReservationsError(open);
    db.prepare('UPDATE settings SET paid_disabled = 0, paid_resumed_at = ? WHERE id = 1').run(now());
  });
}

export function getSpendSummary(db: Database.Database): SpendSummary {
  const config = settings(db);
  const current = totals(db);
  const unattributed = unattributedTotals(db);
  const rows = db.prepare('SELECT * FROM spend_entries ORDER BY created_at, id').all() as EntryRow[];
  return {
    settledUsdMicros: current.settled,
    reservedUsdMicros: current.reserved,
    unattributedSettledUsdMicros: unattributed.settled,
    unattributedReservedUsdMicros: unattributed.reserved,
    plannedCapUsdMicros: config.planned_cap_usd_micros,
    hardCapUsdMicros: config.hard_cap_usd_micros,
    availableToPlannedUsdMicros: Math.max(0, config.planned_cap_usd_micros - current.settled - current.reserved),
    availableToHardUsdMicros: Math.max(0, config.hard_cap_usd_micros - current.settled - current.reserved),
    paidDisabled: Boolean(config.paid_disabled),
    // the pause is set by an overrun and cleared only by resumePaid, so the latest overrun is the one that set it
    paidPausedBy: config.paid_disabled ? lastOverrun(rows) : null,
    paidResumedAt: config.paid_resumed_at,
    lineItems: rows.map(mapLineItem),
  };
}
