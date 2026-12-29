import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { Project } from '../src/shared/schema/index.js';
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

  it('estimates 13 shots for a 60-second episode', async () => {
    const { response, body } = await request('POST', '/api/concepts', {
      concepts: [{ logline: 'A lie goes viral.', targetSeconds: 60, castCount: 2 }],
    });
    expect(response.status).toBe(201);
    expect(records(body)[0]).toMatchObject({ estimateBasis: { targetSeconds: 60, castCount: 2, maxShots: 13 } });
  });

  it('rejects a sixth active concept and restores atomically at the limit', async () => {
    const first = await request('POST', '/api/concepts', { concepts: Array.from({ length: 5 }, (_, index) => ({ logline: `concept ${index}` })) });
    expect(first.response.status).toBe(201);
    const sixth = await request('POST', '/api/concepts', { concepts: [{ logline: 'sixth' }] });
    expect(sixth.response.status, 'sixth active concept is rejected').toBe(409);
    expect(records((await request('GET', '/api/concepts')).body)).toHaveLength(5);
    const id = String(records(first.body)[0].id);
    await request('PATCH', `/api/concepts/${id}`, { status: 'archived' });
    const replacement = await request('POST', '/api/concepts', { concepts: [{ logline: 'replacement' }] });
    expect(replacement.response.status).toBe(201);
    const restore = await request('PATCH', `/api/concepts/${id}`, { status: 'active' });
    expect(restore.response.status, 'restore cannot exceed the active limit').toBe(409);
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

  it('preserves long loglines, copies tropes and duration, and changes estimates', async () => {
    const logline = `${'A '.repeat(119)}A`;
    const created = await request('POST', '/api/concepts', { concepts: [{ logline, tropes: ['betrayal'], castCount: 1, targetSeconds: 30 }] });
    const id = String(records(created.body)[0].id);
    const shortEstimate = Number(records(created.body)[0].estimatedFirstEpisodeUsdMicros);
    const updated = await request('PATCH', `/api/concepts/${id}`, { castCount: 3, targetSeconds: 60 });
    expect(Number(record(updated.body).estimatedFirstEpisodeUsdMicros)).toBeGreaterThan(shortEstimate);
    const promoted = await request('POST', `/api/concepts/${id}/promote`, {});
    const project = record(promoted.body).project;
    expect(Project.safeParse(project).success, 'promotion returns a valid Project').toBe(true);
    expect(project).toMatchObject({ logline, tropes: ['betrayal'], targetSeconds: 60 });
    expect(String(record(project).title).length).toBeLessThanOrEqual(200);
  });

  it('serializes concurrent promotion to one project with no generation side effects', async () => {
    const created = await request('POST', '/api/concepts', { concepts: [{ logline: 'One project only.' }] });
    const id = String(records(created.body)[0].id);
    const results = await Promise.all(Array.from({ length: 8 }, () => request('POST', `/api/concepts/${id}/promote`, {})));
    expect(results.filter(({ response }) => response.status === 201)).toHaveLength(1);
    expect(results.every(({ response }) => response.status === 201 || response.status === 200)).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number }).count).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS count FROM jobs').get() as { count: number }).count).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS count FROM spend_entries').get() as { count: number }).count).toBe(0);
  });

  it('does not expose a paid generation or estimate action', async () => {
    const result = await request('POST', '/api/concepts', { concepts: [{ logline: 'No provider calls.' }] });
    const id = String(records(result.body)[0].id);
    expect((await request('POST', `/api/concepts/${id}/generate`, {})).response.status).toBe(404);
    expect((await request('GET', '/api/concepts?status=bad')).response.status).toBe(400);
  });
});
