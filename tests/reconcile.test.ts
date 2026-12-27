import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { migrate, openDatabase } from '../src/server/db';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob, getJob } from '../src/server/jobs/store';
import { createApp } from '../src/server/index';
import type { GenerationProvider, GenerationRequest, GenerationResult, SubmittedGeneration } from '../src/server/providers/types';
import { getSpendSummary } from '../src/server/spend';

const databases: Database.Database[] = [];
const servers: Array<ReturnType<ReturnType<typeof createApp>['listen']>> = [];
const request: GenerationRequest = { kind: 'bible', input: { logline: 'fail', targetSeconds: 60 } };

async function setupFailedAttempt() {
  const db = openDatabase(':memory:');
  migrate(db);
  databases.push(db);
  db.prepare("INSERT INTO projects (id, title, logline, provider_mode, target_seconds, created_at, updated_at) VALUES ('p1', 'Project', 'Logline', 'mock', 60, 'now', 'now')").run();
  const job = createJob(db, { type: 'generate', projectId: 'p1', provider: 'mock', input: request, progressTotal: 1 });
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
    submit: async (submittedRequest, options) => ({
      provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest,
    } as SubmittedGeneration),
    poll: async () => ({ state: 'failed', error: 'provider failed' }),
    collect: async (submitted) => ({
      kind: 'bible', content: {}, actualUsdMicros: 0, model: 'fake', providerRequestId: submitted.requestId,
    } as GenerationResult),
  };
  await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('provider failed');
  const attempt = db.prepare('SELECT id FROM generation_attempts WHERE job_id = ?').get(job.id) as { id: string };
  const server = createApp({ db }).listen(0);
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { db, job, attempt, url };
}

function reconcile(url: string, attemptId: string, body: object) {
  return fetch(`${url}/api/attempts/${attemptId}/reconcile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  while (servers.length) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  while (databases.length) databases.pop()!.close();
});

describe('manual attempt reconciliation', () => {
  it('releases a held reservation once and records the operator reason', async () => {
    const { db, attempt, url } = await setupFailedAttempt();
    const body = { action: 'release', reason: 'fal dashboard confirms no charge' };

    const first = await reconcile(url, attempt.id, body);
    const second = await reconcile(url, attempt.id, body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(getSpendSummary(db).reservedUsdMicros).toBe(0);
    expect(getJob(db, (await first.clone().json() as { jobId: string }).jobId)).toMatchObject({
      status: 'failed', error: { code: 'reconciled', action: 'release', reason: body.reason },
    });
    expect(getSpendSummary(db).lineItems.filter((entry) => entry.state === 'released')).toEqual([
      expect.objectContaining({ reason: body.reason }),
    ]);
  });

  it('settles a held reservation once with the supplied actual amount and reason', async () => {
    const { db, attempt, url } = await setupFailedAttempt();
    const body = { action: 'settle', actualUsdMicros: 7, reason: 'matched against fal balance' };

    const first = await reconcile(url, attempt.id, body);
    const second = await reconcile(url, attempt.id, body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 7, reservedUsdMicros: 0 });
    expect(getSpendSummary(db).lineItems.filter((entry) => entry.state === 'settled')).toEqual([
      expect.objectContaining({ actualUsdMicros: 7, reason: body.reason }),
    ]);
  });

  it('returns 409 outside a reconcilable state', async () => {
    const { db, attempt, url } = await setupFailedAttempt();
    db.prepare("DELETE FROM spend_entries WHERE reservation_id = ? AND state = 'submitted'").run(
      (db.prepare('SELECT reservation_id FROM generation_attempts WHERE id = ?').get(attempt.id) as { reservation_id: string }).reservation_id,
    );
    db.prepare("UPDATE generation_attempts SET state = 'reserved' WHERE id = ?").run(attempt.id);

    const response = await reconcile(url, attempt.id, { action: 'release', reason: 'not allowed' });

    expect(response.status).toBe(409);
    expect(getSpendSummary(db).reservedUsdMicros).toBe(10);
  });

  it('requires actualUsdMicros for settlement', async () => {
    const { attempt, url } = await setupFailedAttempt();

    const response = await reconcile(url, attempt.id, { action: 'settle', reason: 'missing amount' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'settle requires a non-negative integer actualUsdMicros' });
  });
});
