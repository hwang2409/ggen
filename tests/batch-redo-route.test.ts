import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db/index';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server/index';
import { getJob } from '../src/server/jobs/index';
import { MockProvider } from '../src/server/providers/mock/index';
import { serve } from './support/listen.js';

// The board's batch redo through the public routes, with the real job worker and the free mock provider: every batch is one
// request and one job, a repeated click joins it, a different request of the same kind waits with a 409 (never a 500), and a
// server restart in the middle keeps the job.
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry, { recursive: true, force: true }))); });

type Shot = { id: string; ordinal: number; staleAt: string | null; clipCurrent: boolean; approvedKeyframeAssetId: string | null; approvedClipAssetId: string | null; content: Record<string, unknown> };
type Asset = { id: string; shotId: string | null; characterId: string | null; kind: string; version: number; staleAt: string | null };

/** One server on the database in `directory`; `restart` closes it and opens a new one on the same files, as a process restart would. */
async function start(directory: string) {
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  const assetsRoot = path.join(directory, 'assets');
  const generation = createGenerationRuntime(createAssetStorage(db, assetsRoot), { mock: new MockProvider() });
  const server = await serve(createApp({ db, generation, assetsRoot }));
  // the worker's own runtime on the same files: the default mock provider, and assembly writes under this root
  const worker = createDefaultWorker(db, assetsRoot);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${server.url}/api${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const close = async () => { await server.close(); db.close(); };
  return { db, worker, call, close };
}
type App = Awaited<ReturnType<typeof start>>;

const shotsOf = async (app: App, projectId: string) => (await app.call('GET', `/projects/${projectId}/shots?episode=1`)).body as unknown as Shot[];
const assetsOf = async (app: App, projectId: string, kind: string) => (await app.call('GET', `/projects/${projectId}/assets?episode=1&kind=${kind}`)).body as unknown as Asset[];
const newest = (assets: Asset[], shotId: string) => assets.filter((a) => a.shotId === shotId).sort((a, b) => b.version - a.version)[0];

/** POST generate; returns the status and the job id when one was queued. */
async function generate(app: App, projectId: string, body: unknown) {
  const response = await app.call('POST', `/projects/${projectId}/generate`, body);
  return { status: response.status, jobId: response.body.jobId as string | undefined, body: response.body };
}
/** Runs queued work until the worker is idle. */
async function drain(app: App) { while (await app.worker.runOnce()); }

async function approveDocuments(app: App, projectId: string) {
  for (const kind of ['bible', 'script', 'shot_list'] as const) {
    expect((await generate(app, projectId, { kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } })).status).toBe(202);
    await drain(app);
    const documents = (await app.call('GET', `/projects/${projectId}/documents?episode=1&kind=${kind}`)).body as unknown as Array<{ id: string }>;
    expect((await app.call('PATCH', `/documents/${documents.at(-1)!.id}/status`, { status: 'approved' })).status).toBe(200);
  }
  expect((await generate(app, projectId, { kind: 'character_ref', target: { scope: 'missing' } })).status).toBe(202);
  await drain(app);
  for (const ref of await assetsOf(app, projectId, 'character_ref')) {
    expect((await app.call('PATCH', `/characters/${ref.characterId}/approved-asset`, { assetId: ref.id })).status).toBe(200);
  }
}

/** The board's review: approve each shot's newest `kind`, expecting the version it shows as approved now (the compare-and-set). */
async function review(app: App, projectId: string, kind: 'keyframe' | 'clip', shots: Shot[]) {
  const assets = await assetsOf(app, projectId, kind);
  for (const shot of shots) {
    const expectedApprovedId = kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId;
    const response = await app.call('PATCH', `/shots/${shot.id}/approved-${kind}`, { assetId: newest(assets, shot.id).id, expectedApprovedId });
    expect(response.status, `approve ${kind} of shot ${shot.ordinal}`).toBe(200);
  }
}

const batch = (kind: 'keyframe' | 'clip', shots: Shot[]) => ({ kind, episode: 1, target: { scope: 'shots', shotIds: shots.map((s) => s.id) } });

describe('batch redo through the public routes', () => {
  it('finish, story change, redo keyframes, review, redo clips, review, rebuild: each batch one job, a repeat joins it, a restart keeps it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-batch-redo-'));
    cleanup.push(directory);
    let app = await start(directory);
    try {
      const project = (await app.call('POST', '/projects', { logline: 'A lighthouse keeper hides a witness.', targetSeconds: 12 })).body as { id: string; latestEpisode: { id: string } };
      await approveDocuments(app, project.id);
      let shots = await shotsOf(app, project.id);
      expect(shots.length).toBeGreaterThan(2);

      // the finished episode: every keyframe and clip approved, one edit cut
      for (const kind of ['keyframe', 'clip'] as const) {
        expect((await generate(app, project.id, batch(kind, shots))).status).toBe(202);
        await drain(app);
        await review(app, project.id, kind, shots);
        shots = await shotsOf(app, project.id);
      }
      expect((await app.call('POST', `/projects/${project.id}/assemble`, { episode: 1 })).status).toBe(202);
      await drain(app);
      expect((await assetsOf(app, project.id, 'episode')).map((e) => e.version), 'edit v1 is cut').toEqual([1]);

      // the story change: a new shot list version with every action rewritten, approved; every shot goes stale
      const list = ((await app.call('GET', `/projects/${project.id}/documents?episode=1&kind=shot_list`)).body as unknown as Array<{ content: { shots: Array<{ action: string }> } }>).at(-1)!;
      const content = { ...list.content, shots: list.content.shots.map((s) => ({ ...s, action: `${s.action} The fog has lifted.` })) };
      const created = await app.call('POST', `/projects/${project.id}/documents`, { kind: 'shot_list', episodeId: project.latestEpisode.id, content });
      expect(created.status).toBe(201);
      expect((await app.call('PATCH', `/documents/${created.body.id as string}/status`, { status: 'approved' })).status).toBe(200);
      shots = await shotsOf(app, project.id);
      expect(shots.every((s) => s.staleAt !== null), 'every shot is stale after the change').toBe(true);

      type Step = [name: string, run: () => Promise<unknown>, expected: unknown];
      let keyframeJob = '';
      const steps: Step[] = [
        ['Redo N stale keyframes: one request, one job for every shot', async () => {
          const started = await generate(app, project.id, batch('keyframe', shots));
          keyframeJob = started.jobId!;
          return { status: started.status, items: (getJob(app.db, keyframeJob)?.input as { itemIds: string[] }).itemIds };
        }, { status: 202, items: shots.map((s) => s.id) }],
        ['a duplicate click joins the same job', async () => {
          const again = await generate(app, project.id, batch('keyframe', shots));
          return { status: again.status, same: again.jobId === keyframeJob };
        }, { status: 202, same: true }],
        ['a server restart mid-job keeps the job, and the repeat still joins it', async () => {
          await app.close();
          app = await start(directory);
          const again = await generate(app, project.id, batch('keyframe', shots));
          await drain(app);
          return { status: again.status, same: again.jobId === keyframeJob, job: getJob(app.db, keyframeJob)?.status };
        }, { status: 202, same: true, job: 'complete' }],
        ['review the redone keyframes: each approval replaces the stale approved one', async () => {
          await review(app, project.id, 'keyframe', shots);
          shots = await shotsOf(app, project.id);
          const clips = await assetsOf(app, project.id, 'clip');
          return { stale: shots.filter((s) => s.staleAt !== null).length, clipsStale: shots.every((s) => clips.find((c) => c.id === s.approvedClipAssetId)?.staleAt !== null) };
        }, { stale: 0, clipsStale: true }],
        ['assembly refuses: every approved clip is stale', async () => {
          const refused = await app.call('POST', `/projects/${project.id}/assemble`, { episode: 1 });
          return { status: refused.status, missing: refused.body.missingShotOrdinals, clipCurrent: (await shotsOf(app, project.id)).map((s) => s.clipCurrent) };
        }, { status: 409, missing: shots.map((s) => s.ordinal), clipCurrent: shots.map(() => false) }],
        ['Redo N stale clips: one request, one job', async () => {
          const started = await generate(app, project.id, batch('clip', shots));
          const job = getJob(app.db, started.jobId!);
          await drain(app);
          return { status: started.status, items: (job?.input as { itemIds: string[] }).itemIds.length, done: getJob(app.db, started.jobId!)?.status };
        }, { status: 202, items: shots.length, done: 'complete' }],
        ['review the redone clips, then rebuild', async () => {
          await review(app, project.id, 'clip', shots);
          const rebuilt = await app.call('POST', `/projects/${project.id}/assemble`, { episode: 1 });
          await drain(app);
          const episodes = await assetsOf(app, project.id, 'episode');
          return { status: rebuilt.status, edits: episodes.length, current: episodes.filter((e) => e.staleAt === null).map((e) => e.version), clipCurrent: (await shotsOf(app, project.id)).map((s) => s.clipCurrent) };
        }, { status: 202, edits: 2, current: [2], clipCurrent: shots.map(() => true) }],
        ['a clip that does not name its keyframe (an older row) is not current: the board says what assembly says', async () => {
          const first = (await shotsOf(app, project.id))[0];
          app.db.prepare("UPDATE assets SET metadata_json = json_remove(metadata_json, '$.sourceAssetId') WHERE id = ?").run(first.approvedClipAssetId);
          const refused = await app.call('POST', `/projects/${project.id}/assemble`, { episode: 1 });
          const clip = (await assetsOf(app, project.id, 'clip')).find((c) => c.id === first.approvedClipAssetId);
          return { clipStaleAt: clip?.staleAt, missing: refused.body.missingShotOrdinals, clipCurrent: (await shotsOf(app, project.id)).map((s) => s.clipCurrent) };
        }, { clipStaleAt: null, missing: [shots[0].ordinal], clipCurrent: shots.map((_, i) => i !== 0) }],
      ];
      for (const [name, run, expected] of steps) expect(await run(), name).toEqual(expected);
    } finally { await app.close(); }
  }, 120_000);

  it('partial review: the rest start as one job, and another job of that kind waits with a 409, never a 500', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-batch-redo-'));
    cleanup.push(directory);
    const app = await start(directory);
    try {
      const project = (await app.call('POST', '/projects', { logline: 'A parrot saw the murder.', targetSeconds: 12 })).body as { id: string; latestEpisode: { id: string } };
      await approveDocuments(app, project.id);
      const shots = await shotsOf(app, project.id);
      expect((await generate(app, project.id, { kind: 'keyframe', episode: 1, target: { scope: 'missing' } })).status).toBe(202);
      await drain(app);
      // review mode with shot 03 unticked
      const [held, ...rest] = [shots[2], ...shots.filter((_, i) => i !== 2)];
      await review(app, project.id, 'keyframe', rest);

      type Row = [name: string, body: unknown, expected: { status: number; error?: string; joins?: boolean }];
      let clipJob = '';
      const rows: Row[] = [
        ['Generate N missing clips after a partial review: one job for exactly those shots', batch('clip', rest), { status: 202 }],
        ['a duplicate click joins it', batch('clip', rest), { status: 202, joins: true }],
        ['one of its shots alone joins it too', { kind: 'clip', episode: 1, target: { scope: 'shot', shotId: rest[0].id } }, { status: 202, joins: true }],
        ['the held shot, approved meanwhile, waits for the running clip job: 409', { kind: 'clip', episode: 1, target: { scope: 'shot', shotId: held.id } }, { status: 409, error: 'job_running' }],
      ];
      for (const [name, body, expected] of rows) {
        if (name.startsWith('the held shot')) await review(app, project.id, 'keyframe', [held]);
        const response = await generate(app, project.id, body);
        if (!clipJob && response.jobId) clipJob = response.jobId;
        const observed = { status: response.status, ...(expected.error ? { error: response.body.error } : {}), ...(expected.joins ? { joins: response.jobId === clipJob } : {}) };
        expect(observed, name).toEqual(expected);
      }
      expect((getJob(app.db, clipJob)?.input as { itemIds: string[] }).itemIds).toEqual(rest.map((s) => s.id));
      const refused = await generate(app, project.id, { kind: 'clip', episode: 1, target: { scope: 'shot', shotId: held.id } });
      expect(refused.body).toEqual({ error: 'job_running', activeJobId: clipJob, blockedReason: 'a clip job is already running; this one can start when it finishes' });
      await drain(app);
      expect((await generate(app, project.id, { kind: 'clip', episode: 1, target: { scope: 'shot', shotId: held.id } })).status, 'it starts once the running job is done').toBe(202);
    } finally { await app.close(); }
  }, 120_000);

  it('one shot at a time: a second shot of the same kind waits with a 409 and a reason, never a 500', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-batch-redo-'));
    cleanup.push(directory);
    const app = await start(directory);
    try {
      const project = (await app.call('POST', '/projects', { logline: 'A parrot saw the murder.', targetSeconds: 12 })).body as { id: string; latestEpisode: { id: string } };
      await approveDocuments(app, project.id);
      const [first, second] = await shotsOf(app, project.id);
      expect((await generate(app, project.id, { kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: first.id } })).status).toBe(202);
      const refused = await generate(app, project.id, { kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: second.id } });
      expect({ status: refused.status, error: refused.body.error, blockedReason: refused.body.blockedReason })
        .toEqual({ status: 409, error: 'job_running', blockedReason: 'a keyframe job is already running; this one can start when it finishes' });
    } finally { await app.close(); }
  }, 60_000);
});
