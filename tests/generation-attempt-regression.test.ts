import { afterEach, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { GenerationProvider, GenerationRequest, GenerationResult, SubmittedGeneration } from '../src/server/providers/types';
import { openDatabase, migrate } from '../src/server/db';
import { createJob } from '../src/server/jobs/store';
import { runGeneration } from '../src/server/jobs/generation';

let db: Database.Database | undefined;
afterEach(() => db?.close());

it('restarts a submitted request without submitting it twice', async () => {
  db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO projects (id, title, logline, target_seconds, provider_mode, created_at, updated_at) VALUES ('p1', 'Test', 'test', 60, 'mock', 'now', 'now')").run();
  const job = createJob(db, { projectId: 'p1', type: 'generation', provider: 'mock', input: {}, progressTotal: 1 });
  const request: GenerationRequest = { kind: 'bible', input: { logline: 'test', targetSeconds: 60 } };
  let submitCount = 0;
  let pollCount = 0;
  const provider: GenerationProvider = {
    name: 'mock',
    estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible' }),
    submit: async (_request, options) => {
      submitCount += 1;
      return { provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId };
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
