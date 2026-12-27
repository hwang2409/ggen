import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { migrate, openDatabase } from '../src/server/db/index';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob, getJob } from '../src/server/jobs/store';
import { JobRegistry, JobWorker } from '../src/server/jobs/worker';
import { MockProvider } from '../src/server/providers/mock';
import { GenerationOutputError, ProviderTerminalError } from '../src/server/providers/types';
import type {
  CostEstimate, GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, SubmittedGeneration,
} from '../src/server/providers/types';
import { getSpendSummary } from '../src/server/spend';

const databases: Database.Database[] = [];

function setup() {
  const db = openDatabase(':memory:');
  migrate(db);
  databases.push(db);
  db.prepare("INSERT INTO projects (id, title, logline, provider_mode, target_seconds, created_at, updated_at) VALUES ('p1', 'Project', 'Logline', 'mock', 60, 'now', 'now')").run();
  const job = createJob(db, { type: 'generate', projectId: 'p1', provider: 'mock', input: {}, progressTotal: 1 });
  return { db, job };
}

function result(submitted: SubmittedGeneration): GenerationResult {
  return {
    kind: 'bible', content: {}, actualUsdMicros: 8, model: 'fake', providerRequestId: submitted.requestId,
  } as GenerationResult;
}

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe('persisted provider submissions', () => {
  it('passes the identical submitted generation to collect after restart', async () => {
    const { db, job } = setup();
    const request: GenerationRequest = {
      kind: 'bible',
      input: { logline: 'repair this', targetSeconds: 60, repair: { invalidOutput: '{}', issues: ['title is required'] } },
    };
    let submitted: SubmittedGeneration | undefined;
    let pollCount = 0;
    let collected: SubmittedGeneration | undefined;
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: true }) as CostEstimate,
      submit: async (submittedRequest, options) => {
        submitted = {
          provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest,
        } as SubmittedGeneration;
        return submitted;
      },
      poll: async () => {
        pollCount += 1;
        if (pollCount === 1) throw new Error('simulated restart');
        return { state: 'completed' };
      },
      collect: async (value) => {
        collected = value;
        return result(value);
      },
    };

    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('simulated restart');
    await expect(runGeneration(db, job.id, provider, request)).resolves.toMatchObject({ providerRequestId: 'request-1' });

    expect(collected, 'recovery must use the complete provider submission saved before the restart').toEqual(submitted);
    expect(collected).toMatchObject({ request: { input: { repair: { invalidOutput: '{}', issues: ['title is required'] } } } });
  });

  it('records generation kind and repair on every spend entry', async () => {
    const { db, job } = setup();
    const request: GenerationRequest = {
      kind: 'bible',
      input: { logline: 'repair this', targetSeconds: 60, repair: { invalidOutput: '{}', issues: ['invalid'] } },
    };
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: true }) as CostEstimate,
      submit: async (submittedRequest, options) => ({
        provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest,
      } as SubmittedGeneration),
      poll: async () => ({ state: 'completed' }),
      collect: async (value) => result(value),
    };

    await runGeneration(db, job.id, provider, request);

    expect(getSpendSummary(db).lineItems).toHaveLength(3);
    expect(getSpendSummary(db).lineItems.every((entry) => entry.kind === 'bible' && entry.repair)).toBe(true);
  });
});

describe('invalid provider output', () => {
  it('settles the attempt once before rethrowing the repair payload', async () => {
    const { db, job } = setup();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'invalid', targetSeconds: 60 } };
    let rethrown: unknown;
    const provider = new MockProvider({
      invalidOutputFor: () => ({
        invalidOutput: '{"title":null}', issues: ['title is required'], repairAllowed: true,
      }),
    });
    const registry = new JobRegistry();
    registry.register('generate', async () => {
      try {
        return await runGeneration(db, job.id, provider, request);
      } catch (error) {
        rethrown = error;
        throw error;
      }
    });

    await new JobWorker(db, registry).runOnce();

    expect(rethrown).toBeInstanceOf(GenerationOutputError);
    expect(rethrown).toMatchObject({
      actualUsdMicros: 0,
      providerRequestId: expect.any(String),
      model: 'mock',
      repair: { invalidOutput: '{"title":null}', issues: ['title is required'], repairAllowed: true },
    });
    const attempt = db.prepare('SELECT state, error_json FROM generation_attempts WHERE job_id = ?').get(job.id) as { state: string; error_json: string };
    expect(attempt.state).toBe('settled');
    expect(JSON.parse(attempt.error_json)).toMatchObject({
      code: 'generation_output_error', name: 'GenerationOutputError', message: 'generation output was invalid',
      actualUsdMicros: 0, providerRequestId: expect.any(String), model: 'mock',
      repair: { invalidOutput: '{"title":null}', issues: ['title is required'], repairAllowed: true },
    });
    expect(getSpendSummary(db)).toMatchObject({ settledUsdMicros: 0, reservedUsdMicros: 0 });
    expect(getSpendSummary(db).lineItems.filter((entry) => entry.state === 'settled')).toHaveLength(1);
    expect(getJob(db, job.id)).toMatchObject({ status: 'failed', reservedUsdMicros: 0 });
  });
});

describe('provider-confirmed no-charge failures', () => {
  it.each(['submit', 'poll', 'collect'] as const)('releases a terminal validation failure from %s', async (operation) => {
    const { db, job } = setup();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'fail', targetSeconds: 60 } };
    const terminalError = new ProviderTerminalError('provider validation failed', true);
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
      submit: async (submittedRequest, options) => {
        if (operation === 'submit') throw terminalError;
        return { provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest } as SubmittedGeneration;
      },
      poll: async () => {
        if (operation === 'poll') throw terminalError;
        return { state: 'completed' };
      },
      collect: async (value) => {
        if (operation === 'collect') throw terminalError;
        return result(value);
      },
    };

    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('provider validation failed');

    expect(getSpendSummary(db)).toMatchObject({ reservedUsdMicros: 0, settledUsdMicros: 0 });
    expect(getSpendSummary(db).lineItems.find((entry) => entry.state === 'released')).toMatchObject({
      reason: 'provider confirmed no charge after terminal validation error',
    });
    expect(getJob(db, job.id)).toMatchObject({ status: 'failed', items: [{ state: 'failed' }] });
  });

  it.each([
    ['true', true, 'released', 0, 'provider confirmed no charge after terminal validation error'],
    ['false', false, 'settled', 10, 'provider charge unknown after terminal error; settled at reserved amount'],
    ['absent', undefined, 'settled', 10, 'provider charge unknown after terminal error; settled at reserved amount'],
  ] as const)('handles confirmedNoCharge %s safely', async (_label, confirmedNoCharge, terminalState, settledUsdMicros, reason) => {
    const { db, job } = setup();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'fail', targetSeconds: 60 } };
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible', repair: false }),
      submit: async (submittedRequest, options) => ({
        provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest,
      } as SubmittedGeneration),
      poll: async () => ({ state: 'failed', error: 'provider failed', confirmedNoCharge } as GenerationStatus),
      collect: async (value) => result(value),
    };

    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('provider failed');

    const summary = getSpendSummary(db);
    expect(summary).toMatchObject({ reservedUsdMicros: 0, settledUsdMicros });
    expect(summary.lineItems.find((entry) => entry.state === terminalState)).toMatchObject({ reason });
  });
});
