import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { migrate, openDatabase } from '../src/server/db/index';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob, getJob, recoverStaleJobs, requestCancellation, updateJob } from '../src/server/jobs/store';
import { JobRegistry, JobWorker } from '../src/server/jobs/worker';
import { finalizeJob } from '../src/server/jobs/attempts';
import type { GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, SubmittedGeneration } from '../src/server/providers/types';
import { getSpendSummary } from '../src/server/spend/index';

const databases: Database.Database[] = [];
const request: GenerationRequest = { kind: 'bible', input: { logline: 'A secret heir returns.', targetSeconds: 60 } };

function database(): Database.Database {
  const db = openDatabase(':memory:');
  migrate(db);
  databases.push(db);
  db.prepare("INSERT INTO projects (id, title, logline, provider_mode, target_seconds, created_at, updated_at) VALUES ('p1', 'Project', 'Logline', 'mock', 60, 'now', 'now')").run();
  return db;
}

function job(db: Database.Database, progressTotal = 1) {
  return createJob(db, { episodeId: null, type: 'generate', projectId: 'p1', provider: 'mock', input: request, progressTotal });
}

function attempt(db: Database.Database, jobId: string) {
  return db.prepare('SELECT * FROM generation_attempts WHERE job_id = ? ORDER BY attempt DESC LIMIT 1').get(jobId) as {
    id: string; state: string; provider_request_id: string | null; reservation_id: string; result_json: string | null;
  };
}

class FakeProvider implements GenerationProvider {
  readonly name = 'mock' as const;
  submitCount = 0;
  pollCount = 0;
  collectCount = 0;
  submitError: Error | undefined;
  pollError: Error | undefined;
  collectError: Error | undefined;
  failedStatus = false;
  onSubmit: (() => void) | undefined;
  onPoll: (() => void) | undefined;
  submitGate: Promise<void> | undefined;
  pollGate: Promise<void> | undefined;

  estimate(input: GenerationRequest) {
    return { usdMicros: 10, model: 'fake', operation: input.kind, repair: 'repair' in input.input && Boolean(input.input.repair) } as const;
  }

  async submit(input: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    this.onSubmit?.();
    this.submitCount += 1;
    if (this.submitGate) await this.submitGate;
    if (this.submitError) throw this.submitError;
    return { provider: this.name, requestId: `request-${this.submitCount}`, kind: input.kind, reservationId: options.reservationId, request: input };
  }

  async poll(): Promise<GenerationStatus> {
    this.onPoll?.();
    this.pollCount += 1;
    if (this.pollGate) await this.pollGate;
    if (this.pollError) {
      const error = this.pollError;
      this.pollError = undefined;
      throw error;
    }
    return this.failedStatus ? { state: 'failed', error: 'provider failed' } : { state: 'completed' };
  }

  async collect(submitted: SubmittedGeneration): Promise<GenerationResult> {
    this.collectCount += 1;
    if (this.collectError) {
      const error = this.collectError;
      this.collectError = undefined;
      throw error;
    }
    return {
      kind: 'bible',
      content: { title: 'Result' },
      actualUsdMicros: 8,
      model: 'fake',
      providerRequestId: submitted.requestId,
    } as unknown as GenerationResult;
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function reaches(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('test checkpoint timed out')), 1_000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function eventually(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition did not become true before the test deadline');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe('generation attempts', () => {
  it('settles one item atomically and skips duplicate input', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();

    const first = await runGeneration(db, queued.id, provider, request);
    const second = await runGeneration(db, queued.id, provider, request);

    expect(second).toEqual(first);
    expect(provider.submitCount).toBe(1);
    expect(attempt(db, queued.id).state).toBe('settled');
    expect(getSpendSummary(db).settledUsdMicros).toBe(8);
    expect(getJob(db, queued.id)).toMatchObject({ progressCurrent: 1, reservedUsdMicros: 0, result: { items: { default: first } } });
  });

  it('reserves a batch before the first submit and resumes by skipping settled items', async () => {
    const db = database();
    const queued = job(db, 2);
    const provider = new FakeProvider();
    let reservationsAtFirstSubmit = 0;
    provider.onSubmit = () => {
      if (provider.submitCount === 0) {
        reservationsAtFirstSubmit = (db.prepare("SELECT count(*) AS count FROM generation_attempts WHERE state IN ('reserved', 'submitting')").get() as { count: number }).count;
      }
    };

    const items = [{ itemKey: 'a', request }, { itemKey: 'b', request }];
    const first = await runGeneration(db, queued.id, provider, items);
    const second = await runGeneration(db, queued.id, provider, items);

    expect(reservationsAtFirstSubmit).toBe(2);
    expect(second).toEqual(first);
    expect(provider.submitCount).toBe(2);
    expect(getJob(db, queued.id)).toMatchObject({ progressCurrent: 2, reservedUsdMicros: 0 });
  });

  it.each([
    ['after submitting commit', 'submit'],
    ['after submit returns before persist', 'persist'],
    ['after submitted persist', 'poll'],
    ['after collect before persist', 'collect'],
    ['after settle before item-result commit', 'settle'],
  ] as const)('recovers safely from a crash %s', async (_label, point) => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    if (point === 'submit') provider.submitError = new Error('simulated process death');
    if (point === 'persist') db.exec("CREATE TRIGGER crash_submitted BEFORE UPDATE OF state ON generation_attempts WHEN NEW.state = 'submitted' BEGIN SELECT RAISE(ABORT, 'simulated process death'); END");
    if (point === 'poll') provider.pollError = new Error('simulated process death');
    if (point === 'collect') db.exec("CREATE TRIGGER crash_collected BEFORE UPDATE OF state ON generation_attempts WHEN NEW.state = 'collected' BEGIN SELECT RAISE(ABORT, 'simulated process death'); END");
    if (point === 'settle') db.exec("CREATE TRIGGER crash_settled BEFORE UPDATE OF state ON generation_attempts WHEN NEW.state = 'settled' BEGIN SELECT RAISE(ABORT, 'simulated process death'); END");

    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow();
    db.exec('DROP TRIGGER IF EXISTS crash_submitted; DROP TRIGGER IF EXISTS crash_collected; DROP TRIGGER IF EXISTS crash_settled');
    const crashed = attempt(db, queued.id);

    if (point === 'submit' || point === 'persist') {
      expect(crashed.state).toBe('ambiguous');
      await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow('ambiguous');
    } else {
      await expect(runGeneration(db, queued.id, provider, request)).resolves.toMatchObject({ actualUsdMicros: 8 });
      expect(attempt(db, queued.id).state).toBe('settled');
    }
    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db).settledUsdMicros).toBe(point === 'submit' || point === 'persist' ? 0 : 8);
  });

  it.each(['submit', 'poll-status', 'poll-error', 'collect'] as const)('keeps safe ledger state when the provider fails at %s', async (point) => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    if (point === 'submit') provider.submitError = new Error('submit failed');
    if (point === 'poll-status') provider.failedStatus = true;
    if (point === 'poll-error') provider.pollError = new Error('poll failed');
    if (point === 'collect') provider.collectError = new Error('collect failed');

    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow();

    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db).settledUsdMicros).toBe(point === 'poll-status' ? 10 : 0);
    expect(attempt(db, queued.id).state).toBe(point === 'submit' ? 'ambiguous' : point === 'poll-status' ? 'failed' : 'submitted');
  });

  it('releases never-submitted items on restart and requeues them as a new attempt', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    db.exec("CREATE TRIGGER stop_before_submit BEFORE UPDATE OF state ON generation_attempts WHEN NEW.state = 'submitting' BEGIN SELECT RAISE(ABORT, 'stop'); END");
    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow('stop');
    db.exec('DROP TRIGGER stop_before_submit');
    updateJob(db, queued.id, { status: 'running' });

    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 0, requeued: 1, needsReconcile: 0 });
    expect(attempt(db, queued.id).state).toBe('released');
    await expect(runGeneration(db, queued.id, provider, request)).resolves.toMatchObject({ actualUsdMicros: 8 });
    expect(db.prepare('SELECT attempt, state FROM generation_attempts WHERE job_id = ? ORDER BY attempt').all(queued.id)).toEqual([
      { attempt: 1, state: 'released' },
      { attempt: 2, state: 'settled' },
    ]);
    expect(provider.submitCount).toBe(1);
  });

  it('resumes a submitted attempt on restart without submitting twice', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    provider.pollError = new Error('process stopped');
    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow('process stopped');
    updateJob(db, queued.id, { status: 'running' });

    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 1, requeued: 0, needsReconcile: 0 });
    await expect(runGeneration(db, queued.id, provider, request)).resolves.toMatchObject({ actualUsdMicros: 8 });
    expect(provider.submitCount).toBe(1);
  });

  it('marks an interrupted submitting attempt for manual reconciliation on restart', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    provider.submitError = new Error('death');
    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow();
    db.prepare("UPDATE generation_attempts SET state = 'submitting', error_json = NULL WHERE job_id = ?").run(queued.id);
    updateJob(db, queued.id, { status: 'running' });

    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 0, requeued: 0, needsReconcile: 1 });
    expect(attempt(db, queued.id).state).toBe('ambiguous');
    expect(getJob(db, queued.id)).toMatchObject({ status: 'failed', error: { code: 'needs_reconcile' } });
    expect(provider.submitCount).toBe(1);
  });

  it('marks an in-flight submit ambiguous when cancellation races it', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    const entered = deferred();
    const gate = deferred();
    provider.onSubmit = entered.resolve;
    provider.submitGate = gate.promise;
    const running = runGeneration(db, queued.id, provider, request);
    await reaches(entered.promise);
    try {
      expect(requestCancellation(db, queued.id)).toMatchObject({ status: 'failed' });
    } finally {
      gate.resolve();
    }

    await expect(running).rejects.toThrow('ambiguous');
    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 0, requeued: 0, needsReconcile: 0 });
    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow('ambiguous');
    expect(attempt(db, queued.id).state).toBe('ambiguous');
    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db).reservedUsdMicros).toBe(10);
  });

  it('finishes and settles submitted work after cancellation', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    const entered = deferred();
    const gate = deferred();
    provider.onPoll = entered.resolve;
    provider.pollGate = gate.promise;
    const running = runGeneration(db, queued.id, provider, request);
    await reaches(entered.promise);
    try {
      expect(requestCancellation(db, queued.id)).toMatchObject({ status: 'cancel_requested' });
      provider.pollError = new Error('simulated restart');
    } finally {
      gate.resolve();
    }

    await expect(running).rejects.toThrow('simulated restart');
    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 1, requeued: 0, needsReconcile: 0 });
    provider.pollError = undefined;
    await expect(runGeneration(db, queued.id, provider, request)).resolves.toMatchObject({ actualUsdMicros: 8 });
    expect(attempt(db, queued.id).state).toBe('settled');
    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 8, reservedUsdMicros: 0 });
  });

  it('settles collected work instead of releasing it on cancellation', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    db.exec("CREATE TRIGGER pause_settlement BEFORE UPDATE OF state ON generation_attempts WHEN NEW.state = 'settled' BEGIN SELECT RAISE(ABORT, 'pause'); END");
    await expect(runGeneration(db, queued.id, provider, request)).rejects.toThrow('pause');
    db.exec('DROP TRIGGER pause_settlement');
    expect(attempt(db, queued.id).state).toBe('collected');

    expect(requestCancellation(db, queued.id)).toMatchObject({ status: 'cancel_requested' });
    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 1, requeued: 0, needsReconcile: 0 });
    await expect(runGeneration(db, queued.id, provider, request)).resolves.toMatchObject({ actualUsdMicros: 8 });
    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db).settledUsdMicros).toBe(8);
  });

  it('does not change a completed job when cancellation arrives after settlement', async () => {
    const db = database();
    const queued = job(db);
    const provider = new FakeProvider();
    await runGeneration(db, queued.id, provider, request);
    expect(() => updateJob(db, queued.id, { status: 'complete', phase: 'complete' } as unknown as Parameters<typeof updateJob>[2]))
      .toThrow('terminal job statuses must be written through finalizeJob');
    finalizeJob(db, queued.id, { completed: true, result: { savedItemIds: ['default'] } });

    expect(requestCancellation(db, queued.id)).toMatchObject({ status: 'complete' });
    expect(recoverStaleJobs(db, new Date(Date.now() + 1_000))).toEqual({ polling: 0, requeued: 0, needsReconcile: 0 });
    expect(provider.submitCount).toBe(1);
    expect(getSpendSummary(db).settledUsdMicros).toBe(8);
  });

  it('cancellation releases every item that has not started submission', async () => {
    const db = database();
    const queued = job(db, 2);
    requestCancellation(db, queued.id);
    const provider = new FakeProvider();

    await expect(runGeneration(db, queued.id, provider, [{ itemKey: 'a', request }, { itemKey: 'b', request }])).resolves.toEqual({});
    recoverStaleJobs(db, new Date(Date.now() + 1_000));
    await expect(runGeneration(db, queued.id, provider, [{ itemKey: 'a', request }, { itemKey: 'b', request }])).resolves.toEqual({});

    expect(provider.submitCount).toBe(0);
    expect(db.prepare('SELECT count(*) AS count FROM generation_attempts').get()).toEqual({ count: 0 });
    expect(getJob(db, queued.id)?.cancelRequestedAt).not.toBeNull();
    expect(getSpendSummary(db).reservedUsdMicros).toBe(0);
  });

  it('claims queued jobs and stops cleanly', async () => {
    const db = database();
    const queued = createJob(db, { episodeId: null, projectId: 'p1', type: 'quick', provider: 'mock', input: {}, progressTotal: 1 });
    const registry = new JobRegistry();
    registry.register('quick', async () => ({ ok: true }));
    const worker = new JobWorker(db, registry, { intervalMs: 5 });

    worker.start();
    try {
      await eventually(() => getJob(db, queued.id)?.status === 'complete');
    } finally {
      await worker.stop();
    }

    expect(getJob(db, queued.id)).toMatchObject({ status: 'complete', progressCurrent: 1, result: { ok: true } });
  });
});
