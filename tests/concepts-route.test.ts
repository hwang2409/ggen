import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { conceptsRouter } from '../src/server/routes/concepts.js';

let db: ReturnType<typeof openDatabase>;
let server: ReturnType<ReturnType<typeof express>['listen']>;
let baseUrl: string;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  db = openDatabase(':memory:');
  migrate(db);
  app.use('/api', conceptsRouter(db));
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => { db.exec('DELETE FROM concepts; DELETE FROM projects;'); });
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); db.close(); });
async function request(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { response, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) as unknown : null };
}

type JsonRecord = Record<string, unknown>;
const record = (value: unknown) => value as JsonRecord;
const records = (value: unknown) => value as JsonRecord[];

describe('concept routes', () => {
  it('creates up to five manual concepts and lists active concepts', async () => {
    const { response, body } = await request('POST', '/api/concepts', {
      concepts: [{ logline: 'A courier finds a door that remembers her.', castCount: 2, locationCount: 1 }, { logline: 'A lie goes viral.', targetSeconds: 30 }],
    });
    expect(response.status, 'manual concept batch is created').toBe(201);
    expect(records(body)).toHaveLength(2);
    expect(records(body)[0]).toMatchObject({ logline: 'A courier finds a door that remembers her.', tropes: [], targetSeconds: 45, status: 'active', promotedProjectId: null, estimateBasis: { targetSeconds: 45, castCount: 2, maxShots: 12 } });
    expect(records(body)[0].estimatedFirstEpisodeUsdMicros).toBeGreaterThan(0);
    const listed = await request('GET', '/api/concepts');
    expect(listed.body).toHaveLength(2);
  });

  it('rejects an invalid batch atomically at the behavior assertion', async () => {
    const result = await request('POST', '/api/concepts', { concepts: [{ logline: 'kept' }, { logline: '' }] });
    expect(result.response.status, 'invalid rows do not create a partial batch').toBe(400);
    expect((await request('GET', '/api/concepts')).body).toEqual([]);
  });

  it('archives and restores a concept, while promoted concepts cannot be edited', async () => {
    const created = await request('POST', '/api/concepts', { concepts: [{ logline: 'A staged disappearance.' }] });
    const id = String(records(created.body)[0].id);
    const archived = await request('PATCH', `/api/concepts/${id}`, { status: 'archived' });
    expect(record(archived.body).status, 'archive changes the concept state').toBe('archived');
    expect((await request('GET', '/api/concepts')).body).toEqual([]);
    expect((await request('GET', '/api/concepts?status=archived')).body).toHaveLength(1);
    const restored = await request('PATCH', `/api/concepts/${id}`, { status: 'active' });
    expect(record(restored.body).status, 'restore returns the concept to active').toBe('active');

    const promoted = await request('POST', `/api/concepts/${id}/promote`, {});
    expect(promoted.response.status, 'promotion creates a project').toBe(201);
    expect(record(promoted.body).project).toMatchObject({ logline: 'A staged disappearance.', providerMode: 'mock' });
    const retry = await request('POST', `/api/concepts/${id}/promote`, {});
    expect(retry.response.status, 'promotion is idempotent').toBe(200);
    expect(record(record(retry.body).project).id).toBe(record(record(promoted.body).project).id);
    const edit = await request('PATCH', `/api/concepts/${id}`, { logline: 'changed after promotion' });
    expect(edit.response.status, 'promoted concepts are immutable').toBe(409);
  });

  it('does not expose a paid generation or estimate action', async () => {
    const result = await request('POST', '/api/concepts', { concepts: [{ logline: 'No provider calls.' }] });
    const id = String(records(result.body)[0].id);
    expect((await request('POST', `/api/concepts/${id}/generate`, {})).response.status).toBe(404);
    expect((await request('GET', '/api/concepts?status=bad')).response.status).toBe(400);
  });
});
