import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../src/server/providers/types.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createApp } from '../src/server/index.js';
import { createJob, getJob, recoverStaleJobs, requestCancellation, updateJob } from '../src/server/jobs/store.js';
import { runGeneration } from '../src/server/jobs/generation.js';
import { JobRegistry, JobWorker, registerGenerationHandler } from '../src/server/jobs/worker.js';
import { getSpendSummary, markSubmitted, reserve, reserveBatch } from '../src/server/spend/index.js';
import { MockProvider } from '../src/server/providers/mock/index.js';

const directories: string[] = [];
const servers: Array<ReturnType<ReturnType<typeof createApp>['listen']>> = [];

function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-jobs-'));
  directories.push(directory);
  const db = openDatabase(path.join(directory, 'test.sqlite'));
  migrate(db);
  const timestamp = new Date().toISOString();
  db.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,status,created_at,updated_at) VALUES ('project-1','title','logline','mock',45,'active',?,?)").run(timestamp, timestamp);
  return db;
}

const request: GenerationRequest = { kind: 'bible', input: { logline: 'A promise at midnight', targetSeconds: 45 } };

class FakeProvider implements GenerationProvider {
  readonly name = 'mock' as const;
  submitCount = 0;
  pollState: GenerationStatus['state'] = 'completed';

  estimate() {
    return { usdMicros: 10, model: 'fake', operation: 'bible' as const };
  }

  async submit(value: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    this.submitCount += 1;
    return { provider: this.name, requestId: 'provider-request-1', kind: value.kind, reservationId: options.reservationId };
  }

  async poll(): Promise<GenerationStatus> {
    return { state: this.pollState };
  }

  async collect(submitted: SubmittedGeneration): Promise<GenerationResult> {
    return {
      kind: 'bible',
      content: {
        premise: 'A promise at midnight', genre: 'drama', tropes: [],
        visualRules: { aspect: '9:16', palette: ['blue'], lensLighting: ['soft'] },
        characters: [], relationships: [], locations: [], promises: [], continuityNotes: [],
      },
      actualUsdMicros: 10,
      model: 'fake',
      providerRequestId: submitted.requestId,
    } as GenerationResult;
  }
}

afterEach(async () => {
  while (servers.length) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('durable jobs', () => {
  it('runs mock generation through a zero-cost reservation and settlement', async () => {
    const db = setup();
    const job = createJob(db, { type: 'mock-generate', projectId: 'project-1', provider: 'mock', input: request });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'mock-generate', new MockProvider(), { pollIntervalMs: 0, timeoutMs: 100 });
    await new JobWorker(db, registry).runOnce();

    expect(getJob(db, job.id)).toMatchObject({ status: 'complete', phase: 'complete', reservedUsdMicros: 0 });
    const summary = getSpendSummary(db);
    expect(summary).toMatchObject({ settledUsdMicros: 0, reservedUsdMicros: 0 });
    expect(summary.lineItems.some((item) => item.state === 'settled' && item.actualUsdMicros === 0)).toBe(true);
    db.close();
  });

  it('uses an item reservation from an all-or-nothing batch', async () => {
    const db = setup();
    const provider = new FakeProvider();
    const job = createJob(db, { type: 'generate', projectId: 'project-1', provider: 'mock', input: request, progressTotal: 2 });
    updateJob(db, job.id, { result: { items: { completed: { value: 'kept' } } }, progressCurrent: 1 });
    const reservations = reserveBatch(db, [
      { jobId: job.id, estimateUsdMicros: 10, model: 'fake', operation: 'bible' },
      { jobId: job.id, estimateUsdMicros: 10, model: 'fake', operation: 'bible' },
    ]);

    await runGeneration(db, job.id, provider, request, { reservationId: reservations[0].reservationId, timeoutMs: 100 });

    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 10, reservedUsdMicros: 10 });
    expect(getJob(db, job.id)).toMatchObject({ reservedUsdMicros: 10, result: { items: { completed: { value: 'kept' } } } });
    db.close();
  });

  it('recovers a submitted request by polling without submitting again', async () => {
    const db = setup();
    const provider = new FakeProvider();
    provider.submitCount = 1;
    const job = createJob(db, { type: 'generate', projectId: 'project-1', provider: 'mock', input: request });
    const reservation = reserve(db, { jobId: job.id, estimateUsdMicros: 10, model: 'fake', operation: 'bible' });
    markSubmitted(db, reservation.reservationId, 'provider-request-1');
    updateJob(db, job.id, { status: 'running', phase: 'generating', providerRequestId: 'provider-request-1', reservedUsdMicros: 10 });
    db.prepare("UPDATE jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);

    expect(recoverStaleJobs(db, new Date())).toEqual({ polling: 1, requeued: 0 });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generate', provider, { pollIntervalMs: 0, timeoutMs: 100 });
    await new JobWorker(db, registry).runOnce();

    expect(provider.submitCount).toBe(1);
    expect(getJob(db, job.id)).toMatchObject({ status: 'complete', phase: 'complete', providerRequestId: 'provider-request-1' });
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 10, reservedUsdMicros: 0 });
    db.close();
  });

  it('releases and requeues stale work that was never submitted', () => {
    const db = setup();
    const job = createJob(db, { type: 'generate', projectId: 'project-1', provider: 'mock', input: request });
    reserve(db, { jobId: job.id, estimateUsdMicros: 10, model: 'fake', operation: 'bible' });
    updateJob(db, job.id, { status: 'running', phase: 'generating', reservedUsdMicros: 10 });
    db.prepare("UPDATE jobs SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);

    expect(recoverStaleJobs(db, new Date())).toEqual({ polling: 0, requeued: 1 });
    expect(getJob(db, job.id)).toMatchObject({ status: 'queued', phase: 'queued', reservedUsdMicros: 0 });
    expect(getSpendSummary(db).reservedUsdMicros).toBe(0);
    db.close();
  });

  it('cancels queued work and releases its unsubmitted reservations', () => {
    const db = setup();
    const job = createJob(db, { type: 'generate', projectId: 'project-1', provider: 'mock', input: request });
    reserve(db, { jobId: job.id, estimateUsdMicros: 10, model: 'fake', operation: 'bible' });
    expect(requestCancellation(db, job.id)).toMatchObject({ status: 'cancelled', phase: 'failed', error: { code: 'cancelled' } });
    expect(getSpendSummary(db).reservedUsdMicros).toBe(0);
    db.close();
  });

  it('keeps the reservation when polling times out after submit', async () => {
    const db = setup();
    const provider = new FakeProvider();
    provider.pollState = 'running';
    const job = createJob(db, { type: 'generate', projectId: 'project-1', provider: 'mock', input: request });
    const registry = new JobRegistry();
    registerGenerationHandler(registry, 'generate', provider, { pollIntervalMs: 0, timeoutMs: 0 });
    await new JobWorker(db, registry).runOnce();

    expect(getJob(db, job.id)).toMatchObject({ status: 'failed', phase: 'failed', providerRequestId: 'provider-request-1', reservedUsdMicros: 10 });
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 0, reservedUsdMicros: 10 });
    db.close();
  });

  it('returns phase and item counts from job routes', async () => {
    const db = setup();
    const job = createJob(db, { type: 'batch', projectId: 'project-1', provider: 'mock', input: {}, progressTotal: 3 });
    updateJob(db, job.id, { phase: 'generating', progressCurrent: 1, reservedUsdMicros: 25 });
    const server = createApp({ db }).listen(0);
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const response = await fetch(`http://127.0.0.1:${port}/api/jobs/${job.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: job.id, phase: 'generating', progressCurrent: 1, progressTotal: 3, reservedUsdMicros: 25,
    });
    db.close();
  });
});
