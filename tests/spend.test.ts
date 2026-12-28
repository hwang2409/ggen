import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import {
  CapExceededError,
  ConflictingSettlementError,
  InvalidReservationError,
  PaidDisabledError,
  assertActiveReservation,
  getSpendSummary,
  markSubmitted,
  release,
  reserve,
  reserveBatch,
  settle,
} from '../src/server/spend/index.js';

const directories: string[] = [];

function databaseFile() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-spend-'));
  directories.push(directory);
  const filename = path.join(directory, 'test.sqlite');
  const db = openDatabase(filename);
  migrate(db);
  return { db, filename };
}

function reserveInChild(filename: string): Promise<void> {
  const databaseUrl = pathToFileURL(path.resolve('src/server/db/connection.ts')).href;
  const spendUrl = pathToFileURL(path.resolve('src/server/spend/index.ts')).href;
  const script = `
    import { openDatabase } from ${JSON.stringify(databaseUrl)};
    import { CapExceededError, reserve } from ${JSON.stringify(spendUrl)};
    const db = openDatabase(process.env.TEST_DB);
    for (let index = 0; index < 10; index += 1) {
      try { reserve(db, { jobId: 'job-1', estimateUsdMicros: 1, model: 'x', operation: 'clip' }); }
      catch (error) { if (!(error instanceof CapExceededError)) throw error; }
    }
    db.close();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      env: { ...process.env, TEST_DB: filename },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `reservation child exited ${code}`)));
  });
}

function addJob(db: ReturnType<typeof openDatabase>, id = 'job-1') {
  const timestamp = new Date().toISOString();
  db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-1','title','logline','mock',45,'active',?,?)").run(timestamp, timestamp);
  db.prepare("INSERT INTO jobs (id,project_id,type,provider,status,progress_current,progress_total,phase,input_json,attempt,reserved_usd_micros,created_at,updated_at) VALUES (?,'project-1','test','mock','queued',0,1,'queued','{}',0,0,?,?)").run(id, timestamp, timestamp);
}

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('spend ledger', () => {
  it('reserves, settles, and releases idempotently', () => {
    const { db } = databaseFile();
    addJob(db);
    const first = reserve(db, { jobId: 'job-1', estimateUsdMicros: 10_000, model: 'image', operation: 'keyframe' });
    markSubmitted(db, first.reservationId, 'request-1');
    const settled = settle(db, first.reservationId, 9_000, 'request-1');
    expect(settle(db, first.reservationId, 9_000, 'request-1')).toEqual(settled);
    expect(() => settle(db, first.reservationId, 8_000, 'request-1')).toThrow(ConflictingSettlementError);
    expect(() => assertActiveReservation(db, first.reservationId)).toThrow(InvalidReservationError);
    expect(() => assertActiveReservation(db, 'forged-reservation')).toThrow(InvalidReservationError);

    const second = reserve(db, { jobId: 'job-1', estimateUsdMicros: 10_000, model: 'image', operation: 'keyframe' });
    const released = release(db, second.reservationId, 'skipped');
    expect(release(db, second.reservationId, 'skipped again')).toEqual(released);
    expect(() => assertActiveReservation(db, second.reservationId)).toThrow(InvalidReservationError);
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 9_000, reservedUsdMicros: 0 });
    db.close();
  });

  it('requires confirmation before releasing a submitted request', () => {
    const { db } = databaseFile();
    addJob(db);
    const reservation = reserve(db, { jobId: 'job-1', estimateUsdMicros: 10_000, model: 'image', operation: 'keyframe' });
    markSubmitted(db, reservation.reservationId, 'request-1');
    expect(() => assertActiveReservation(db, reservation.reservationId)).toThrow(InvalidReservationError);
    expect(() => release(db, reservation.reservationId, 'cancelled')).toThrow('confirmedNoCharge');
    expect(release(db, reservation.reservationId, 'provider confirmed', { confirmedNoCharge: true }).state).toBe('released');
    db.close();
  });

  it('records an over-estimate settlement and disables later paid reserves', () => {
    const { db } = databaseFile();
    addJob(db);
    const reservation = reserve(db, { jobId: 'job-1', estimateUsdMicros: 10_000, model: 'image', operation: 'keyframe' });
    settle(db, reservation.reservationId, 10_001, 'request-1');
    expect(getSpendSummary(db).paidDisabled).toBe(true);
    expect(() => reserve(db, { jobId: 'job-1', estimateUsdMicros: 1, model: 'image', operation: 'keyframe' })).toThrow(PaidDisabledError);
    expect(reserve(db, { jobId: 'job-1', estimateUsdMicros: 0, model: 'mock', operation: 'keyframe' }).estimateUsdMicros).toBe(0);
    db.close();
  });

  it('reports the configured caps, not what is left, after an overcharge passes both caps', () => {
    const { db } = databaseFile();
    addJob(db);
    db.prepare('UPDATE settings SET planned_cap_usd_micros = 10, hard_cap_usd_micros = 12 WHERE id = 1').run();
    const reservation = reserve(db, { jobId: 'job-1', estimateUsdMicros: 10, model: 'image', operation: 'keyframe' });
    settle(db, reservation.reservationId, 15, 'request-1');
    expect(getSpendSummary(db)).toMatchObject({
      settledUsdMicros: 15, plannedCapUsdMicros: 10, hardCapUsdMicros: 12, availableToPlannedUsdMicros: 0, availableToHardUsdMicros: 0, paidDisabled: true,
    });
    db.close();
  });

  it('shows a zero-cost mock operation in the ledger', () => {
    const { db } = databaseFile();
    addJob(db);
    const reservation = reserve(db, { jobId: 'job-1', estimateUsdMicros: 0, model: 'mock', operation: 'bible' });
    settle(db, reservation.reservationId, 0, 'mock-request');
    const summary = getSpendSummary(db);
    expect(summary).toMatchObject({ settledUsdMicros: 0, reservedUsdMicros: 0 });
    expect(summary.lineItems.some((item) => item.state === 'settled' && item.actualUsdMicros === 0)).toBe(true);
    db.close();
  });

  it('reserves a batch atomically at the cap boundary', () => {
    const { db } = databaseFile();
    addJob(db);
    db.prepare('UPDATE settings SET planned_cap_usd_micros = 10, hard_cap_usd_micros = 20 WHERE id = 1').run();
    expect(reserveBatch(db, [
      { jobId: 'job-1', estimateUsdMicros: 4, model: 'x', operation: 'clip' },
      { jobId: 'job-1', estimateUsdMicros: 6, model: 'x', operation: 'clip' },
    ])).toHaveLength(2);
    expect(() => reserveBatch(db, [
      { jobId: 'job-1', estimateUsdMicros: 0, model: 'x', operation: 'clip' },
      { jobId: 'job-1', estimateUsdMicros: 1, model: 'x', operation: 'clip' },
    ])).toThrow(CapExceededError);
    expect(getSpendSummary(db).lineItems.filter((item) => item.state === 'reserved')).toHaveLength(2);
    db.close();
  });

  it('validates money before writing', () => {
    const { db } = databaseFile();
    addJob(db);
    for (const estimateUsdMicros of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => reserve(db, { jobId: 'job-1', estimateUsdMicros, model: 'x', operation: 'clip' })).toThrow(TypeError);
    }
    expect(getSpendSummary(db).lineItems).toEqual([]);
    db.close();
  });

  it('serializes concurrent reservations from separate processes and connections', async () => {
    const { db, filename } = databaseFile();
    addJob(db);
    db.prepare('UPDATE settings SET planned_cap_usd_micros = 10, hard_cap_usd_micros = 10 WHERE id = 1').run();
    await Promise.all([reserveInChild(filename), reserveInChild(filename)]);
    expect(getSpendSummary(db).reservedUsdMicros).toBe(10);
    expect(getSpendSummary(db).lineItems.filter((item) => item.state === 'reserved')).toHaveLength(10);
    db.close();
  });
});
