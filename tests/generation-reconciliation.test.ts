import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { migrate, openDatabase } from '../src/server/db/index';
import { runGeneration } from '../src/server/jobs/generation';
import { createJob } from '../src/server/jobs/store';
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

describe('provider-confirmed no-charge failures', () => {
  it.each([
    ['true', true, 0, 'provider_confirmed_no_charge'],
    ['false', false, 10, null],
    ['absent', undefined, 10, null],
  ] as const)('handles confirmedNoCharge %s safely', async (_label, confirmedNoCharge, reservedUsdMicros, releaseReason) => {
    const { db, job } = setup();
    const request: GenerationRequest = { kind: 'bible', input: { logline: 'fail', targetSeconds: 60 } };
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: () => ({ usdMicros: 10, model: 'fake', operation: 'bible' }),
      submit: async (submittedRequest, options) => ({
        provider: 'mock', requestId: 'request-1', kind: 'bible', reservationId: options.reservationId, request: submittedRequest,
      } as SubmittedGeneration),
      poll: async () => ({ state: 'failed', error: 'provider failed', confirmedNoCharge } as GenerationStatus),
      collect: async (value) => result(value),
    };

    await expect(runGeneration(db, job.id, provider, request)).rejects.toThrow('provider failed');

    const summary = getSpendSummary(db);
    expect(summary.reservedUsdMicros).toBe(reservedUsdMicros);
    expect(summary.lineItems.find((entry) => entry.state === 'released')?.reason ?? null).toBe(releaseReason);
  });
});
