import { afterEach, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { GenerationOutputError } from '../src/server/providers/types';
import type { GenerationProvider, GenerationRequest, GenerationResult, SubmittedGeneration } from '../src/server/providers/types';
import { openDatabase, migrate } from '../src/server/db';
import { createJob, getJob, recoverStaleJobs, requestCancellation, updateJob } from '../src/server/jobs/store';
import { ProviderTimeoutError, runGeneration } from '../src/server/jobs/generation';
import { getSpendSummary } from '../src/server/spend';
import { JobRegistry, JobWorker, RecoverableHandlerError, registerGenerationHandler } from '../src/server/jobs/worker';
import { jobAttempts, reconcileAttempt } from '../src/server/jobs/attempts';

let db: Database.Database | undefined;
afterEach(() => db?.close());

it('restarts a submitted request without submitting it twice', async () => {
  db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
  const job = createJob(db, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: {}, progressTotal: 1 });
  const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
  let submitCount = 0;
  let pollCount = 0;
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
    submit: async (_request, options) => {
      submitCount += 1;
      return { provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request };
    },
    poll: async () => {
      pollCount += 1;
      if (pollCount === 1) throw new Error('simulated process stop after submit');
      return { state: 'completed' };
    },
    collect: async (submitted: SubmittedGeneration) => ({
      kind: 'bible', content: {}, actualUsdMicros: 8, model: 'fake', providerRequestId: submitted.requestId,
    } as GenerationResult),
  };

  await expect(runGeneration(db, job.id, provider, request, { timeoutMs: 50 })).rejects.toThrow('simulated process stop after submit');
  await expect(runGeneration(db, job.id, provider, request, { timeoutMs: 50 })).resolves.toMatchObject({ providerRequestId: 'request-1' });
  expect(submitCount, 'restart must poll the saved request instead of creating another paid call').toBe(1);
});

it('does not start a provider call after its deadline has expired', async () => {
  db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
  const job = createJob(db, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: {}, progressTotal: 1 });
  const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
  const unhandledRejections: unknown[] = [];
  const recordUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
  process.on('unhandledRejection', recordUnhandledRejection);
  let pollCount = 0;
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
    submit: async (submittedRequest, options) => ({
      provider: 'mock', requestId: 'request-1', kind: submittedRequest.kind, reservationId: options.reservationId, request: submittedRequest,
    }),
    poll: async () => {
      pollCount += 1;
      throw new Error('transient poll failure');
    },
    collect: async () => { throw new Error('collect must not run'); },
  };

  try {
    await expect(runGeneration(db, job.id, provider, request, { timeoutMs: 0 })).rejects.toBeInstanceOf(ProviderTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandledRejections, 'an expired deadline must not abandon a rejecting provider promise').toEqual([]);
    expect(pollCount, 'an expired deadline must not start a provider call').toBe(0);
  } finally {
    process.off('unhandledRejection', recordUnhandledRejection);
  }
});

it('keeps cancellation durable while submitted batch work recovers', async () => {
  db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
  const job = createJob(db, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: {}, progressTotal: 2 });
  const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
  let submitCount = 0;
  let pollCount = 0;
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
    submit: async (submittedRequest, options) => {
      submitCount += 1;
      return { provider: 'mock', requestId: `request-${submitCount}`, kind: submittedRequest.kind, reservationId: options.reservationId, request: submittedRequest };
    },
    poll: async () => {
      pollCount += 1;
      if (pollCount === 1) {
        requestCancellation(db!, job.id);
        throw new Error('simulated restart after cancellation');
      }
      return { state: 'completed' };
    },
    collect: async (submitted: SubmittedGeneration) => ({
      kind: 'bible', content: {}, actualUsdMicros: 8, model: 'fake', providerRequestId: submitted.requestId,
    } as GenerationResult),
  };
  const items = [{ itemKey: 'submitted', request }, { itemKey: 'untouched', request }];

  await expect(runGeneration(db, job.id, provider, items, { timeoutMs: 50 })).rejects.toThrow('simulated restart after cancellation');
  expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toMatchObject({ polling: 1 });
  await expect(runGeneration(db, job.id, provider, items, { timeoutMs: 50 })).resolves.toHaveProperty('submitted');

  expect(submitCount, 'restart must not submit an item released by cancellation').toBe(1);
  expect(db.prepare("SELECT item_key, count(*) AS count, max(state) AS state FROM generation_attempts GROUP BY item_key ORDER BY item_key").all()).toEqual([
    { item_key: 'submitted', count: 1, state: 'settled' },
    { item_key: 'untouched', count: 1, state: 'released' },
  ]);
  expect(db.prepare("SELECT reserved_usd_micros FROM jobs WHERE id = ?").get(job.id)).toEqual({ reserved_usd_micros: 0 });
  expect(getSpendSummary(db).reservedUsdMicros).toBe(0);
});

it('releases untouched batch reservations when a sibling fails terminally', async () => {
  db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
  const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
  const items = [{ itemKey: 'failed', request }, { itemKey: 'untouched', request }];
  const job = createJob(db, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: items, progressTotal: items.length });
  let submitCount = 0;
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 11_000_000, model: 'fake', operation: 'bible', repair: false }),
    submit: async (submittedRequest, options) => {
      submitCount += 1;
      return { provider: 'mock', requestId: 'request-1', kind: submittedRequest.kind, reservationId: options.reservationId, request: submittedRequest };
    },
    poll: async () => ({ state: 'failed', error: 'provider reported failure' }),
    collect: async () => { throw new Error('collect must not run'); },
  };
  const registry = new JobRegistry();
  registerGenerationHandler(registry, 'generation', provider);

  expect(await new JobWorker(db, registry).runOnce()).toBe(true);

  expect(getJob(db, job.id)).toMatchObject({
    status: 'failed',
    reservedUsdMicros: 0,
    items: [
      { itemKey: 'failed', state: 'failed', providerRequestId: 'request-1' },
      { itemKey: 'untouched', state: 'released', providerRequestId: null },
    ],
  });
  expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 11_000_000, reservedUsdMicros: 0 });
  expect(db.prepare("SELECT reason FROM spend_entries WHERE state = 'released'").get()).toEqual({ reason: 'job_terminal' });
  expect(requestCancellation(db, job.id)).toMatchObject({ status: 'failed', reservedUsdMicros: 0 });
  expect(db.prepare("SELECT count(*) AS count FROM spend_entries WHERE state = 'released'").get()).toEqual({ count: 1 });
  expect(submitCount).toBe(1);
});

function seededRandom(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function assertGenerationInvariants(
  database: Database.Database,
  jobId: string,
  submitsByReservation: Map<string, number>,
  seed: number,
): void {
  const label = `seed ${seed}`;
  for (const [reservationId, count] of submitsByReservation) {
    expect(count, `${label}: reservation ${reservationId} was submitted more than once`).toBe(1);
  }
  const submittedByItem = new Map<string, ReturnType<typeof jobAttempts>>();
  for (const attempt of jobAttempts(database, jobId)) {
    if (!submitsByReservation.has(attempt.reservationId)) continue;
    const attempts = submittedByItem.get(attempt.itemKey) ?? [];
    attempts.push(attempt);
    submittedByItem.set(attempt.itemKey, attempts);
  }
  for (const attempts of submittedByItem.values()) {
    attempts.sort((left, right) => left.attempt - right.attempt);
    for (const previous of attempts.slice(0, -1)) {
      expect(previous.state, `${label}: item ${previous.itemKey} was resubmitted before its earlier attempt was released`).toBe('released');
    }
  }

  const expected = database.prepare(`
    SELECT COALESCE(SUM(spend.estimated_usd_micros), 0) AS value
    FROM generation_attempts attempt
    JOIN spend_entries spend ON spend.id = attempt.reservation_id
    WHERE attempt.job_id = ?
      AND attempt.state IN ('reserved', 'submitting', 'submitted', 'collected', 'ambiguous', 'failed')
      AND NOT EXISTS (
        SELECT 1 FROM spend_entries terminal
        WHERE terminal.reservation_id = spend.id AND terminal.state IN ('released', 'settled')
      )
  `).get(jobId) as { value: number };
  const summary = getSpendSummary(database);
  expect(summary.reservedUsdMicros, `${label}: ledger reservations must match active attempts`).toBe(expected.value);
  expect(summary.settledUsdMicros + summary.reservedUsdMicros, `${label}: spend exceeded the planned cap`).toBeLessThanOrEqual(22_000_000);

  const current = getJob(database, jobId)!;
  if (['complete', 'failed', 'cancelled'].includes(current.status)) {
    expect(jobAttempts(database, jobId).filter((attempt) => attempt.state === 'reserved'), `${label}: terminal job retained an untouched reservation`).toEqual([]);
    const live = jobAttempts(database, jobId).filter((attempt) => ['submitting', 'submitted', 'collected'].includes(attempt.state));
    if (live.length) {
      expect(current.error, `${label}: terminal job retained live work without reconciliation`).toMatchObject({ code: 'needs_reconcile' });
      expect(live.every((attempt) => attempt.providerRequestId !== null), `${label}: reconcile work must expose its request id`).toBe(true);
    }
  }
  if (current.status === 'complete' || current.status === 'cancelled') {
    const saved = new Set((current.result as {savedItemIds?:string[]} | null)?.savedItemIds ?? []);
    const unsaved = jobAttempts(database,jobId)
      .filter((attempt) => attempt.state === 'settled' && !saved.has(attempt.itemKey))
      .map((attempt) => attempt.itemKey);
    expect(unsaved,`${label}: terminal job stranded settled results`).toEqual([]);
  }

  const duplicateSettlement = database.prepare(`
    SELECT reservation_id FROM spend_entries
    WHERE state = 'settled'
    GROUP BY reservation_id HAVING COUNT(*) > 1
  `).get();
  expect(duplicateSettlement, `${label}: a reservation settled more than once`).toBeUndefined();
}

async function assertCrashRecoveryAtTransition(state: 'reserved' | 'submitting' | 'submitted' | 'collected' | 'settled' | 'failed', seed: number): Promise<void> {
  const database = openDatabase(':memory:');
  try {
    migrate(database);
    database.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
    const items = state === 'failed'
      ? [{ itemKey: 'failed', request }, { itemKey: 'untouched', request }]
      : [{ itemKey: 'default', request }];
    const job = createJob(database, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: items, progressTotal: items.length });
    updateJob(database, job.id, { status: 'running' });
    const submits = new Map<string, number>();
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
      submit: async (submittedRequest, options) => {
        submits.set(options.reservationId, (submits.get(options.reservationId) ?? 0) + 1);
        return { provider: 'mock', requestId: `request-${submits.size}`, kind: 'bible', reservationId: options.reservationId, request: submittedRequest };
      },
      poll: async () => state === 'failed'
        ? { state: 'failed', error: 'provider terminal failure' }
        : { state: 'completed' },
      collect: async (submitted) => ({
        kind: 'bible', content: {}, actualUsdMicros: 8, model: 'fake', providerRequestId: submitted.requestId,
      } as GenerationResult),
    };
    let crashed = false;
    await expect(runGeneration(database, job.id, provider, items, {
      onDurableTransitionForTest: (transition) => {
        if (!crashed && transition === state) {
          crashed = true;
          throw new Error(`simulated crash after ${transition}`);
        }
      },
    })).rejects.toThrow(`simulated crash after ${state}`);
    expect(crashed, `seed ${seed}: transition ${state} was not reached`).toBe(true);

    recoverStaleJobs(database, new Date(Date.now() + 1_000));
    const registry = new JobRegistry();
    registry.register('generation', async () => runGeneration(database, job.id, provider, items));
    await new JobWorker(database, registry).runOnce();

    assertGenerationInvariants(database, job.id, submits, seed);
    expect([...submits.values()].every((count) => count === 1), `seed ${seed}: crash duplicated a submit`).toBe(true);
    if (state === 'failed') {
      expect(jobAttempts(database, job.id).find((attempt) => attempt.itemKey === 'untouched')?.state,
        `seed ${seed}: terminal cleanup did not release untouched work`).toBe('released');
    }
  } finally {
    database.close();
  }
}

function assertCancellationFinalizes(seed: number): void {
  const database = openDatabase(':memory:');
  try {
    migrate(database);
    database.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
    const job = createJob(database, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: {}, progressTotal: 2 });
    database.prepare(`
      INSERT INTO spend_entries (id, job_id, state, model, operation, kind, repair, estimated_usd_micros, created_at, updated_at)
      VALUES ('r1', ?, 'reserved', 'fake', 'bible', 'bible', 0, 10, 'now', 'now'),
             ('r2', ?, 'reserved', 'fake', 'bible', 'bible', 0, 10, 'now', 'now')
    `).run(job.id, job.id);
    database.prepare(`
      INSERT INTO generation_attempts (id, job_id, item_key, attempt, reservation_id, state, provider, created_at, updated_at)
      VALUES ('a1', ?, 'one', 1, 'r1', 'reserved', 'mock', 'now', 'now'),
             ('a2', ?, 'two', 1, 'r2', 'reserved', 'mock', 'now', 'now')
    `).run(job.id, job.id);

    expect(requestCancellation(database, job.id), `seed ${seed}: cancellation must finalize immediately`).toMatchObject({
      status: 'cancelled', reservedUsdMicros: 0,
    });
    expect(jobAttempts(database, job.id).map((attempt) => attempt.state)).toEqual(['released', 'released']);
  } finally {
    database.close();
  }
}

// 300 migrated in-memory databases: under 1 s alone, but several seconds on a 2-core ci runner beside the other files
it('preserves job and ledger invariants across 300 seeded failure sequences', { timeout: 30_000 }, async () => {
  const crashTransitions = ['reserved', 'submitting', 'submitted', 'collected', 'settled', 'failed'] as const;
  for (const [seed, transition] of crashTransitions.entries()) await assertCrashRecoveryAtTransition(transition, seed + 1);
  assertCancellationFinalizes(7);
  let outputFailureCount = 0;
  let reconciliationCount = 0;
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = seededRandom(seed);
    const database = openDatabase(':memory:');
    try {
      migrate(database);
      database.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
      const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
      const itemCount = 1 + Math.floor(random() * 4);
      const items = Array.from({ length: itemCount }, (_, index) => ({ itemKey: `item-${index}`, request }));
      const job = createJob(database, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: items, progressTotal: itemCount });
      const submitsByReservation = new Map<string, number>();
      const pollCalls = new Map<string, number>();
      const collectCalls = new Map<string, number>();
      const firstPollOutcome = new Map<string, number>();
      const firstCollectOutcome = new Map<string, number>();
      let requestNumber = 0;
      const provider: GenerationProvider = {
        name: 'mock',
        estimate: () => ({ usdMicros: 5_000_000, model: 'fake', operation: 'bible', repair: false }),
        submit: async (submittedRequest, options) => {
          submitsByReservation.set(options.reservationId, (submitsByReservation.get(options.reservationId) ?? 0) + 1);
          requestNumber += 1;
          if (random() < 0.08) throw new Error('submit outcome unknown');
          const requestId = `request-${requestNumber}`;
          firstPollOutcome.set(requestId, Math.floor(random() * 6));
          firstCollectOutcome.set(requestId, Math.floor(random() * 5));
          return { provider: 'mock', requestId, kind: submittedRequest.kind, reservationId: options.reservationId, request: submittedRequest };
        },
        poll: async (submitted) => {
          const calls = (pollCalls.get(submitted.requestId) ?? 0) + 1;
          pollCalls.set(submitted.requestId, calls);
          if (calls > 1) return { state: 'completed' };
          const outcome = firstPollOutcome.get(submitted.requestId) ?? 4;
          if (outcome === 0) throw new Error('transient poll failure');
          if (outcome === 1) return new Promise(() => undefined);
          if (outcome === 2) return { state: 'failed', error: 'provider terminal failure' };
          if (outcome === 3) return { state: 'failed', error: 'provider terminal failure', confirmedNoCharge: true };
          return { state: 'completed' };
        },
        collect: async (submitted) => {
          const calls = (collectCalls.get(submitted.requestId) ?? 0) + 1;
          collectCalls.set(submitted.requestId, calls);
          const outcome = firstCollectOutcome.get(submitted.requestId);
          if (calls === 1 && outcome === 0) throw new Error('transient collect failure');
          if (calls === 1 && outcome === 1) {
            outputFailureCount += 1;
            throw new GenerationOutputError(4_000_000, submitted.requestId, 'fake', {
              invalidOutput: '{}', issues: ['invalid output'], repairAllowed: true,
            });
          }
          return {
            kind: 'bible', content: {}, actualUsdMicros: 4_000_000, model: 'fake', providerRequestId: submitted.requestId,
          } as GenerationResult;
        },
      };
      let persistenceFailurePending=random() < 0.3;
      let persistenceFailureObserved=false;
      let cancelledDuringPersistenceRecovery=false;
      const persistenceFailureIndex=Math.floor(random()*itemCount);
      const registry = new JobRegistry();
      registry.register('generation', async (_job, context) => {
        const results=await runGeneration(database, job.id, provider, items, { timeoutMs: 2 });
        for (const [index,[itemKey,result]] of Object.entries(results).entries()) {
          if (persistenceFailurePending && index === persistenceFailureIndex) {
            persistenceFailurePending=false;
            persistenceFailureObserved=true;
            throw new RecoverableHandlerError('simulated persistence failure after settlement');
          }
          context.saveItemResult(itemKey,result);
        }
        return {items:results,savedItemIds:Object.keys(results)};
      });

      if (random() < 0.12) requestCancellation(database, job.id);
      assertGenerationInvariants(database, job.id, submitsByReservation, seed);
      for (let step = 0; step < 10; step += 1) {
        if (random() < 0.18) requestCancellation(database, job.id);
        if (random() < 0.25) recoverStaleJobs(database, new Date(Date.now() + 1_000));
        database.prepare("UPDATE jobs SET next_attempt_at = '1970-01-01T00:00:00.000Z' WHERE id = ? AND status IN ('recovering', 'cancel_requested')").run(job.id);
        await new JobWorker(database, registry).runOnce();
        const current=getJob(database,job.id)!;
        if (persistenceFailureObserved && !cancelledDuringPersistenceRecovery && current.status === 'recovering') {
          cancelledDuringPersistenceRecovery=true;
          expect(requestCancellation(database,job.id)?.status,`seed ${seed}: cancellation stranded an unsaved settlement`).toBe('recovering');
        }
        const reconcilable = jobAttempts(database, job.id).find((attempt) =>
          (attempt.state === 'failed' || attempt.state === 'ambiguous')
          && !database.prepare("SELECT 1 FROM spend_entries WHERE reservation_id = ? AND state IN ('released', 'settled')").get(attempt.reservationId));
        if (getJob(database, job.id)!.status === 'failed' && reconcilable && random() < 0.75) {
          const input = random() < 0.5
            ? { action: 'release' as const, reason: `seed ${seed} manual release` }
            : { action: 'settle' as const, actualUsdMicros: 4_000_000, reason: `seed ${seed} manual settlement` };
          reconcileAttempt(database, reconcilable.id, input);
          reconcileAttempt(database, reconcilable.id, input);
          reconciliationCount += 1;
        }
        assertGenerationInvariants(database, job.id, submitsByReservation, seed);
        if (['complete', 'failed', 'cancelled'].includes(getJob(database, job.id)!.status)) break;
      }
      assertGenerationInvariants(database, job.id, submitsByReservation, seed);
      expect(['complete', 'failed', 'cancelled'], `seed ${seed}: sequence did not reach a terminal outcome`).toContain(getJob(database, job.id)!.status);
    } catch (error) {
      throw new Error(`generation invariant failure at seed ${seed}`, { cause: error });
    } finally {
      database.close();
    }
  }
  expect(outputFailureCount, 'seeded sequences must exercise charged invalid output').toBeGreaterThan(0);
  expect(reconciliationCount, 'seeded sequences must exercise manual reconciliation').toBeGreaterThan(0);
});

it.each(['poll', 'collect', 'provider-terminal', 'timeout'] as const)(
  'derives a safe job outcome after %s failure and a worker restart',
  async (failurePoint) => {
    db = openDatabase(':memory:');
    migrate(db);
    db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
    const job = createJob(db, { episodeId: null, projectId: 'p1', type: 'generation', provider: 'mock', input: request, progressTotal: 1 });
    let submitCount = 0;
    let pollCount = 0;
    let collectCount = 0;
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
      submit: async (submittedRequest, options) => {
        submitCount += 1;
        return { provider: 'mock', requestId: 'request-1', kind: submittedRequest.kind, reservationId: options.reservationId, request: submittedRequest };
      },
      poll: async () => {
        pollCount += 1;
        if (pollCount === 1 && failurePoint === 'poll') throw new Error('temporary poll failure');
        if (pollCount === 1 && failurePoint === 'timeout') return new Promise(() => undefined);
        if (failurePoint === 'provider-terminal') return { state: 'failed', error: 'provider reported failure' };
        return { state: 'completed' };
      },
      collect: async (submitted: SubmittedGeneration) => {
        collectCount += 1;
        if (collectCount === 1 && failurePoint === 'collect') throw new Error('temporary collect failure');
        return { kind: 'bible', content: {}, actualUsdMicros: 8, model: 'fake', providerRequestId: submitted.requestId } as GenerationResult;
      },
    };
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generation', provider, { timeoutMs: 10 });

    expect(await new JobWorker(db, registry).runOnce()).toBe(true);
    const afterFailure = getJob(db, job.id)!;
    expect(afterFailure.status, 'submitted work must remain claimable after a transient provider error').toBe(
      failurePoint === 'provider-terminal' ? 'failed' : 'recovering',
    );
    expect(afterFailure.items).toEqual([
      expect.objectContaining({ itemKey: 'default', providerRequestId: 'request-1' }),
    ]);
    expect(afterFailure.error).toMatchObject(failurePoint === 'provider-terminal'
      ? { code: 'reconciled', action: 'settle', actualUsdMicros: 10 }
      : { message: expect.stringContaining(failurePoint === 'timeout' ? 'timeout' : 'temporary') });

    db.prepare("UPDATE jobs SET next_attempt_at = '1970-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);
    expect(await new JobWorker(db, registry).runOnce()).toBe(failurePoint !== 'provider-terminal');

    const final = getJob(db, job.id)!;
    expect(final.status).toBe(failurePoint === 'provider-terminal' ? 'failed' : 'complete');
    expect(submitCount, 'a restart must poll the saved provider request instead of submitting again').toBe(1);
    expect(getSpendSummary(db)).toMatchObject(failurePoint === 'provider-terminal'
      ? { settledUsdMicros: 10, reservedUsdMicros: 0 }
      : { settledUsdMicros: 8, reservedUsdMicros: 0 });
    expect(db.prepare("SELECT count(*) AS count FROM spend_entries WHERE state = 'released'").get()).toEqual({ count: 0 });
  },
);
