import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generationJobKind } from '../src/client/data/production';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db/index';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server/index';
import { getJob } from '../src/server/jobs/index';
import { planPipelineAction } from '../src/server/pipeline/orchestrator';
import { MockProvider } from '../src/server/providers/mock/index';
import { getProjectSpend, reserve } from '../src/server/spend/index';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';
import { Asset, EstimateResponse, GenerateResponse } from '../src/shared/schema/index';
import { serve } from './support/listen';

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry, { recursive: true, force: true }))); });

async function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-action-vocabulary-'));
  cleanup.push(directory);
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  const storage = createAssetStorage(db, path.join(directory, 'assets'));
  const provider = new MockProvider();
  const generation = createGenerationRuntime(storage, { mock: provider });
  const server = await serve(createApp({ db, generation }));
  const request = (route: string, init?: RequestInit) => fetch(`${server.url}/api${route}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const send = (method: string, route: string, body: unknown) => request(route, { method, body: JSON.stringify(body) });
  const worker = createDefaultWorker(db, generation);
  const close = async () => { await server.close(); db.close(); };
  return { db, storage, provider, request, send, worker, close };
}
type App = Awaited<ReturnType<typeof setup>>;

async function generate(app: App, projectId: string, body: unknown) {
  const response = await app.send('POST', `/projects/${projectId}/generate`, body);
  expect(response.status).toBe(202);
  const { jobId } = GenerateResponse.parse(await response.json());
  expect(await app.worker.runOnce()).toBe(true);
  expect(getJob(app.db, jobId)?.status).toBe('complete');
}

async function createApproved(app: App, projectId: string, episodeId: string, kind: 'bible' | 'script' | 'shot_list', content: unknown) {
  const created = await app.send('POST', `/projects/${projectId}/documents`, { kind, content, ...(kind === 'bible' ? {} : { episodeId }) });
  expect(created.status, kind).toBe(201);
  const { id } = await created.json() as { id: string };
  expect((await app.send('PATCH', `/documents/${id}/status`, { status: 'approved' })).status).toBe(200);
}

async function approveAll(app: App, projectId: string, kind: 'character_ref' | 'keyframe' | 'end_keyframe', only?: (asset: Asset) => boolean) {
  const assets = Asset.array().parse(await (await app.request(`/projects/${projectId}/assets?episode=1&kind=${kind}`)).json()).filter((asset) => !only || only(asset));
  for (const asset of assets) {
    const route = kind === 'character_ref' ? `/characters/${asset.characterId}/approved-asset`
      : kind === 'keyframe' ? `/shots/${asset.shotId}/approved-keyframe` : `/shots/${asset.shotId}/approved-end-keyframe`;
    expect((await app.send('PATCH', route, { assetId: asset.id })).status, route).toBe(200);
  }
}

const shotTarget = (shotId: string) => ({ scope: 'shot', shotId });

describe('gate texts', () => {
  // every gate the board can show: its message and the blockedReason the estimate carries. a reword must fail here
  it('maps every gate to its message and its blockedReason', async () => {
    const app = await setup();
    try {
      const project = await (await app.send('POST', '/projects', { logline: 'A watchmaker keeps a secret.' })).json() as { id: string; latestEpisode: { id: string } };
      const cast = Array.from({ length: 11 }, (_, index) => ({ ...sampleBible.characters[0], slug: index ? `c${index}` : 'ava', name: index ? `Cast ${index}` : 'Ava' }));
      const shots = sampleShotList.shots.map((shot, index) => ({
        ...shot,
        ...(index === 0 ? { propSlugs: ['watch'], endState: 'Ava holds the watch up.' } : {}),
        ...(index === 1 ? { castSlugs: cast.slice(0, 10).map(({ slug }) => slug), endState: 'They all face the door.' } : {}),
        ...(index === 3 ? { castSlugs: cast.map(({ slug }) => slug) } : {}),
      }));
      const deps = { storage: app.storage, providers: { mock: app.provider } };
      const observed: Array<{ gate: string; message: string; blockedReason: string | undefined }> = [];
      const observe = async (gate: string, kind: string, action: Parameters<typeof planPipelineAction>[3], episode: number | undefined, target: { scope: string; shotId?: string } = { scope: 'project' }) => {
        let message = '';
        try { planPipelineAction(app.db, deps, project.id, action, episode, target.shotId ? [target.shotId] : undefined); } catch (error) { message = (error as Error).message; }
        const estimate = EstimateResponse.parse(await (await app.send('POST', `/projects/${project.id}/estimate`, { kind, ...(episode ? { episode } : {}), target })).json());
        observed.push({ gate, message, blockedReason: estimate.blockedReason });
      };

      await observe('bible', 'script', 'script', 1);
      await createApproved(app, project.id, project.latestEpisode.id, 'bible', {
        ...sampleBible, characters: cast, props: [{ slug: 'watch', name: 'Watch', description: 'brushed steel case, cream dial' }],
      });
      await observe('script', 'shot_list', 'shot-list', 1);
      await createApproved(app, project.id, project.latestEpisode.id, 'script', sampleScript);
      await observe('shot list', 'keyframe', 'keyframes', 1, { scope: 'missing' });
      await createApproved(app, project.id, project.latestEpisode.id, 'shot_list', { shots });
      const rows = await (await app.request(`/projects/${project.id}/shots?episode=1`)).json() as Array<{ id: string; ordinal: number }>;
      const shot = (ordinal: number) => shotTarget(rows.find((row) => row.ordinal === ordinal)!.id);

      await observe('character reference', 'keyframe', 'keyframes', 1, shot(3));
      await observe('keyframe references', 'keyframe', 'keyframes', 1, shot(4));
      await observe('end state', 'end_keyframe', 'end-keyframes', 1, shot(3));
      await observe('end frame references', 'end_keyframe', 'end-keyframes', 1, shot(2));
      await observe('clip keyframe', 'clip', 'clips', 1, shot(1));
      await observe('clip to check', 'clip_check', 'clip-checks', 1, shot(1));
      await observe('end frame to check', 'end_keyframe_check', 'end-keyframe-checks', 1, shot(1));

      const subjects = await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{ id: string; slug: string }>;
      const ava = subjects.find(({ slug }) => slug === 'ava')!;
      const watch = subjects.find(({ slug }) => slug === 'watch')!;
      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'character', characterId: ava.id } });
      await approveAll(app, project.id, 'character_ref');
      await observe('prop reference', 'keyframe', 'keyframes', 1, shot(1));
      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'character', characterId: watch.id } });
      await approveAll(app, project.id, 'character_ref', (asset) => asset.characterId === watch.id);
      await observe('end frame keyframe', 'end_keyframe', 'end-keyframes', 1, shot(1));

      await generate(app, project.id, { kind: 'keyframe', episode: 1, target: shot(1) });
      await approveAll(app, project.id, 'keyframe');
      await generate(app, project.id, { kind: 'end_keyframe', episode: 1, target: shot(1) });
      await approveAll(app, project.id, 'end_keyframe');
      app.db.prepare("UPDATE assets SET stale_at = '2026-01-01T00:00:00.000Z' WHERE kind = 'end_keyframe'").run();
      await observe('stale end frame', 'clip', 'clips', 1, shot(1));

      expect(observed).toEqual([
        { gate: 'bible', message: 'bible must be approved first', blockedReason: 'an approved bible is required' },
        { gate: 'script', message: 'script must be approved first', blockedReason: 'an approved script is required' },
        { gate: 'shot list', message: 'shot list must be approved first', blockedReason: 'shot list must be approved first' },
        { gate: 'character reference', message: 'shot 3 needs an approved current reference for Ava', blockedReason: 'an approved character reference is required for Ava' },
        { gate: 'keyframe references', message: 'shot 4 has 11 references; at most 10 are supported', blockedReason: 'shot 4 has 11 references; at most 10 are supported' },
        { gate: 'end state', message: 'shot 3 has no end state; write one in the shot list first', blockedReason: 'an end state in the shot list is required for an end frame' },
        { gate: 'end frame references', message: 'shot 2 has 10 references; an end frame supports at most 9 beside its start frame', blockedReason: 'shot 2 has 10 references; an end frame supports at most 9 beside its start frame' },
        { gate: 'clip keyframe', message: 'shot 1 needs an approved current keyframe', blockedReason: 'an approved keyframe is required for every clip' },
        { gate: 'clip to check', message: 'shot 1 has no current clip to check', blockedReason: 'shot 1 has no current clip to check' },
        { gate: 'end frame to check', message: 'shot 1 has no current end frame to check', blockedReason: 'shot 1 has no current end frame to check' },
        { gate: 'prop reference', message: 'shot 1 needs an approved current prop reference for Watch', blockedReason: 'an approved prop reference is required for Watch' },
        { gate: 'end frame keyframe', message: 'shot 1 needs an approved current keyframe before its end frame', blockedReason: 'an approved current keyframe is required before an end frame' },
        { gate: 'stale end frame', message: 'shot 1 has a stale end frame; redraw the end frame, or clear the end position', blockedReason: 'shot 1 has a stale end frame; redraw the end frame, or clear the end position' },
      ]);
    } finally { await app.close(); }
  }, 30_000);
});

describe('action vocabulary', () => {
  // each pipeline action: the board kind that starts it, the asset kind it makes or checks, its noun, and its spend stage
  const TABLE = [
    { action: 'bible', kind: 'bible', noun: 'a series guide', stage: 'story' },
    { action: 'script', kind: 'script', noun: 'a script', stage: 'story' },
    { action: 'shot-list', kind: 'shot_list', noun: 'a shot list', stage: 'story' },
    { action: 'captions', kind: 'captions', noun: 'a captions', stage: 'story' },
    { action: 'character-references', kind: 'character_ref', noun: 'a reference', stage: 'references' },
    { action: 'keyframes', kind: 'keyframe', noun: 'a keyframe', stage: 'keyframes' },
    { action: 'end-keyframes', kind: 'end_keyframe', noun: 'an end frame', stage: 'end_frames' },
    { action: 'clips', kind: 'clip', noun: 'a clip', stage: 'clips' },
    { action: 'clip-checks', kind: 'clip_check', noun: 'a clip-checks', stage: 'clips' },
    { action: 'end-keyframe-checks', kind: 'end_keyframe_check', noun: 'an end-keyframe-checks', stage: 'end_frames' },
    { action: 'assembly', kind: null, noun: null, stage: 'assembly' },
  ] as const;

  it('maps each action to its kind, asset kind, noun, and spend stage', async () => {
    const app = await setup();
    try {
      const project = await (await app.send('POST', '/projects', { logline: 'A secret.' })).json() as { id: string; latestEpisode: { id: string } };
      const shots = sampleShotList.shots.map((shot, index) => (index < 2 ? { ...shot, endState: 'Ava stands at the roof edge.' } : shot));
      await createApproved(app, project.id, project.latestEpisode.id, 'bible', sampleBible);
      await createApproved(app, project.id, project.latestEpisode.id, 'script', sampleScript);
      await createApproved(app, project.id, project.latestEpisode.id, 'shot_list', { shots });
      const rows = await (await app.request(`/projects/${project.id}/shots?episode=1`)).json() as Array<{ id: string; ordinal: number }>;
      const first = rows.find(({ ordinal }) => ordinal === 1)!.id;
      const [ava] = await (await app.request(`/projects/${project.id}/characters`)).json() as Array<{ id: string }>;
      await generate(app, project.id, { kind: 'character_ref', target: { scope: 'missing' } });
      await approveAll(app, project.id, 'character_ref');
      await generate(app, project.id, { kind: 'keyframe', episode: 1, target: { scope: 'missing' } });
      await approveAll(app, project.id, 'keyframe');
      await generate(app, project.id, { kind: 'end_keyframe', episode: 1, target: shotTarget(first) });
      await approveAll(app, project.id, 'end_keyframe');
      await generate(app, project.id, { kind: 'clip', episode: 1, target: shotTarget(first) });
      // mock media is marked as not checked; unmark it so the checks have work
      app.db.prepare("UPDATE assets SET drift_check_json = NULL WHERE kind IN ('clip', 'end_keyframe')").run();

      // asset kind: a missing batch skips the items that already have a current asset of the action's kind
      const missing = async (kind: string) => EstimateResponse.parse(await (await app.send('POST', `/projects/${project.id}/estimate`, {
        kind, ...(kind === 'character_ref' ? {} : { episode: 1 }), target: { scope: 'missing' },
      })).json());
      const calls = Object.fromEntries(await Promise.all(['character_ref', 'keyframe', 'end_keyframe', 'clip', 'clip_check', 'end_keyframe_check']
        .map(async (kind) => [kind, (await missing(kind)).calls] as const)));
      expect(calls).toEqual({ character_ref: 0, keyframe: 0, end_keyframe: 1, clip: 5, clip_check: 1, end_keyframe_check: 1 });

      // kind -> action, and the action's noun: a running job of exactly that action refuses the request by its noun
      const timestamp = new Date().toISOString();
      const observed = [];
      for (const { action, kind } of TABLE) {
        const seriesWide = action === 'bible' || action === 'character-references';
        const jobId = `job-${action}`;
        app.db.prepare("INSERT INTO jobs (id,project_id,episode_id,type,provider,status,progress_total,input_json,created_at,updated_at) VALUES (?,?,?,'pipeline','mock','running',1,?,?,?)")
          .run(jobId, project.id, seriesWide ? null : project.latestEpisode.id, JSON.stringify({ action, intent: 'explicit', itemIds: [], requests: [], estimates: [] }), timestamp, timestamp);
        reserve(app.db, { jobId, estimateUsdMicros: 1, model: action, operation: 'wardrobeCheck' });
        let noun: string | null = null;
        if (kind) {
          const target = action === 'character-references' ? { scope: 'character', characterId: ava.id }
            : ['bible', 'script', 'shot-list', 'captions'].includes(action) ? { scope: 'project' } : shotTarget(first);
          const refused = await app.send('POST', `/projects/${project.id}/generate`, { kind, ...(seriesWide ? {} : { episode: 1 }), target });
          const body = await refused.json() as { error?: string; blockedReason?: string };
          expect(refused.status, `${kind}: ${JSON.stringify(body)}`).toBe(409);
          expect(body.error).toBe('job_running');
          noun = body.blockedReason!.replace(' job is already running; this one can start when it finishes', '');
        }
        app.db.prepare("UPDATE jobs SET status = 'complete' WHERE id = ?").run(jobId);
        const stage = getProjectSpend(app.db, project.id).buckets.find(({ model }) => model === action)!.stage;
        observed.push({ action, kind: generationJobKind({ type: 'pipeline', input: { action } }), noun, stage });
      }
      expect(observed).toEqual(TABLE);
    } finally { await app.close(); }
  }, 30_000);
});
