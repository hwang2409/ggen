import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db';
import { createDocumentRepository, createEpisodeRepository, createProjectRepository, createShotRepository } from '../src/server/db/repositories';
import { continuityChanged, foldSeriesMemory, memoryDigest, seriesMemory } from '../src/server/pipeline/series-memory';
import { approveShotAsset, setDocumentStatus } from '../src/server/pipeline/staleness';
import {
  CreateEpisodeResponse, GetEpisodeMemoryResponse, ListEpisodesResponse, Script, SeriesMemory, UpdateEpisodeResponse,
  type ScriptInput,
} from '../src/shared/schema';
import { clean, validate } from '../src/client/screens/workshop/validate';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';
import { createFakeServer } from './support/fakeServer';
import { serve } from './support/listen';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-series-memory-'));
  cleanup.push(dir);
  const db = openDatabase(path.join(dir, 'db.sqlite'));
  const assetsRoot = path.join(dir, 'assets');
  const server = await serve(createApp({ db, assetsRoot }));
  const base = `${server.url}/api`;
  const request = (route: string, init?: RequestInit) =>
    fetch(`${base}${route}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const close = async () => { await server.close(); db.close(); };
  return { db, assetsRoot, request, close };
}

const scriptWith = (title: string, overrides: Partial<ScriptInput> = {}): ScriptInput => ({
  ...sampleScript,
  title,
  ...overrides,
});

describe('series memory fold and digest', () => {
  it('returns empty memory for episode 1 and folds 3 approved scripts including fallback without memory', async () => {
    const app = await setup();
    try {
      const projects = createProjectRepository(app.db);
      const episodes = createEpisodeRepository(app.db);
      const documents = createDocumentRepository(app.db);
      const project = projects.create({ logline: 'A courier uncovers a family ledger.', targetSeconds: 45 });
      const ep1 = project.latestEpisode;
      const ep2 = episodes.createNext(project.id);
      const ep3 = episodes.createNext(project.id);
      episodes.createNext(project.id);

      // Episode 1 memory is always empty.
      expect(SeriesMemory.parse(seriesMemory(app.db, project.id, 1))).toEqual({
        episodes: [],
        openThreads: [],
        characterState: {},
        previousCliffhanger: null,
      });

      const s1 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep1.id,
        content: scriptWith('Ep 1: The Ledger', {
          question: 'Will Mara sign the contract?',
          payoff: { text: 'Mara signs and finds the ledger.', tag: 'payoff' },
          cliffhanger: { text: 'Julian catches her in the study.', tag: 'cliffhanger' },
          memory: {
            happened: ['Mara signed the 90-day contract.', 'Mara found her father’s ledger.'],
            openThreads: ['Who hid the ledger?', 'What will Julian do next?'],
            stateChanges: [
              { slug: 'mara', state: 'Knows the Vances kept the ledger.' },
              { slug: 'unlisted-slug', state: 'Stays in memory even without matching bible slug.' },
            ],
          },
        }),
      });
      setDocumentStatus(app.db, s1.id, 'approved');

      // Episode 2 has NO memory field -> fallback from hook / payoff or last beat / cliffhanger, truncated per schema.
      const longHook = `${'H'.repeat(210)} trailing`;
      const longLastBeat = `${'B'.repeat(215)} end`;
      const longCliff = `${'C'.repeat(220)} cliff`;
      const s2 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep2.id,
        content: scriptWith('Ep 2: The Alibi', {
          hook: { text: longHook, tag: 'hook' },
          beats: [{ visual: 'First beat.' }, { visual: longLastBeat }],
          cliffhanger: { text: longCliff, tag: 'cliffhanger' },
        }),
      });
      setDocumentStatus(app.db, s2.id, 'approved');

      // Memory for episode 3 reads ep 1 + fallback ep 2.
      const mem3 = SeriesMemory.parse(seriesMemory(app.db, project.id, 3));
      expect(mem3.episodes).toEqual([
        { number: 1, title: 'Ep 1: The Ledger', happened: ['Mara signed the 90-day contract.', 'Mara found her father’s ledger.'] },
        { number: 2, title: 'Ep 2: The Alibi', happened: ['H'.repeat(200), 'B'.repeat(200)] },
      ]);
      expect(mem3.openThreads).toEqual(['C'.repeat(200)]);
      expect(mem3.previousCliffhanger).toBe(longCliff);

      // Episode 3 has memory and updates mara's state (latest wins) plus adds julian.
      const s3 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep3.id,
        content: scriptWith('Ep 3: The Deal', {
          cliffhanger: { text: 'Celeste enters with the police.', tag: 'cliffhanger' },
          memory: {
            happened: ['Julian offered Mara an alliance.'],
            openThreads: ['Can Mara trust Julian?', 'Why did Celeste call the police?'],
            stateChanges: [
              { slug: 'mara', state: 'Allied uneasily with Julian.' },
              { slug: 'julian', state: 'Turned against Celeste.' },
            ],
          },
        }),
      });
      setDocumentStatus(app.db, s3.id, 'approved');

      // Unapproved draft on episode 3 must not affect episode 4's memory.
      documents.create(project.id, {
        kind: 'script',
        episodeId: ep3.id,
        content: scriptWith('Ep 3: Unapproved Draft', {
          cliffhanger: { text: 'Should be ignored.', tag: 'cliffhanger' },
        }),
      });

      const mem4 = SeriesMemory.parse(seriesMemory(app.db, project.id, 4));
      expect(mem4).toEqual({
        episodes: [
          { number: 1, title: 'Ep 1: The Ledger', happened: ['Mara signed the 90-day contract.', 'Mara found her father’s ledger.'] },
          { number: 2, title: 'Ep 2: The Alibi', happened: ['H'.repeat(200), 'B'.repeat(200)] },
          { number: 3, title: 'Ep 3: The Deal', happened: ['Julian offered Mara an alliance.'] },
        ],
        openThreads: ['Can Mara trust Julian?', 'Why did Celeste call the police?'],
        characterState: {
          julian: 'Turned against Celeste.',
          mara: 'Allied uneasily with Julian.',
          'unlisted-slug': 'Stays in memory even without matching bible slug.',
        },
        previousCliffhanger: 'Celeste enters with the police.',
      });

      // Digest is stable across differing key insertion orders.
      const reordered: SeriesMemory = {
        previousCliffhanger: mem4.previousCliffhanger,
        characterState: {
          'unlisted-slug': mem4.characterState['unlisted-slug'],
          mara: mem4.characterState.mara,
          julian: mem4.characterState.julian,
        },
        openThreads: [...mem4.openThreads],
        episodes: mem4.episodes.map((ep) => ({ ...(ep.happened ? { happened: [...ep.happened] } : {}), title: ep.title, number: ep.number })),
      };
      expect(memoryDigest(reordered)).toBe(memoryDigest(mem4));
      expect(memoryDigest(mem4)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await app.close();
    }
  });

  it('bounds happened lines to at most the last 8 episodes while keeping older titles and character state', () => {
    const entries = Array.from({ length: 10 }, (_, index) => {
      const n = index + 1;
      return {
        number: n,
        script: scriptWith(`Episode ${n}`, {
          cliffhanger: { text: `Cliffhanger ${n}`, tag: 'cliffhanger' },
          memory: {
            happened: [`Event ${n}`],
            openThreads: [`Thread ${n}`],
            stateChanges: n === 1 ? [{ slug: 'ava', state: 'Started investigation.' }] : [],
          },
        }),
      };
    });

    const memory = SeriesMemory.parse(foldSeriesMemory(entries));
    expect(memory.episodes).toHaveLength(10);
    expect(memory.episodes[0]).toEqual({ number: 1, title: 'Episode 1' });
    expect(memory.episodes[1]).toEqual({ number: 2, title: 'Episode 2' });
    expect('happened' in memory.episodes[0]).toBe(false);
    expect('happened' in memory.episodes[1]).toBe(false);
    for (let i = 2; i < 10; i += 1) {
      expect(memory.episodes[i]).toEqual({ number: i + 1, title: `Episode ${i + 1}`, happened: [`Event ${i + 1}`] });
    }
    expect(memory.characterState).toEqual({ ava: 'Started investigation.' });
    expect(memory.openThreads).toEqual(['Thread 10']);
    expect(memory.previousCliffhanger).toBe('Cliffhanger 10');
  });

  it('uses payoff text before falling back to last beat when memory is absent', () => {
    const memory = SeriesMemory.parse(foldSeriesMemory([{
      number: 1,
      script: scriptWith('Ep 1', {
        hook: { text: 'Hook line.', tag: 'hook' },
        payoff: { text: 'Payoff line.', tag: 'payoff' },
        beats: [{ visual: 'Last beat visual.' }],
        cliffhanger: { text: 'Next question.', tag: 'cliffhanger' },
      }),
    }]));
    expect(memory.episodes[0].happened).toEqual(['Hook line.', 'Payoff line.']);
    expect(memory.openThreads).toEqual(['Next question.']);
  });
});

describe('episodes API, approval digests, and continuityChanged', () => {
  it('enforces 409 before script approval, creates N+1 on 201, tracks digests, and flips/clears continuityChanged', async () => {
    const app = await setup();
    try {
      const projects = createProjectRepository(app.db);
      const episodes = createEpisodeRepository(app.db);
      const documents = createDocumentRepository(app.db);
      const shots = createShotRepository(app.db);
      const storage = createAssetStorage(app.db, app.assetsRoot);
      const project = projects.create({ logline: 'A rival heir hides the will.', targetSeconds: 12 });
      const ep1 = project.latestEpisode;

      // Approve bible so episode summaries reflect story/cast/board/review stages.
      const bible = documents.create(project.id, { kind: 'bible', content: sampleBible });
      setDocumentStatus(app.db, bible.id, 'approved');

      // POST /episodes -> 409 when episode 1 has no approved script.
      const blocked1 = await app.request(`/projects/${project.id}/episodes`, { method: 'POST' });
      expect(blocked1.status).toBe(409);
      expect(await blocked1.json()).toEqual({ error: "approve episode 1's script first" });

      // Draft script on episode 1 is still not enough.
      const s1v1 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep1.id,
        content: scriptWith('First Vow', {
          cliffhanger: { text: 'The will is missing.', tag: 'cliffhanger' },
          memory: {
            happened: ['Ava confronted the lawyer.'],
            openThreads: ['Where is the will?'],
            stateChanges: [{ slug: 'ava', state: 'Suspects her brother.' }],
          },
        }),
      });
      expect((await app.request(`/projects/${project.id}/episodes`, { method: 'POST' })).status).toBe(409);

      // Approving episode 1's script stores its digest and allows creating episode 2.
      setDocumentStatus(app.db, s1v1.id, 'approved');
      const storedEp1 = episodes.get(project.id, 1)!;
      expect(storedEp1.memoryDigest).toBe(memoryDigest(seriesMemory(app.db, project.id, 1)));
      expect(continuityChanged(app.db, storedEp1)).toBe(false);
      // Even with a mismatched/null digest, episode 1 NEVER shows continuityChanged.
      expect(continuityChanged(app.db, { ...storedEp1, memoryDigest: 'stale-digest' })).toBe(false);
      expect(continuityChanged(app.db, { ...storedEp1, memoryDigest: null })).toBe(false);

      // Add approved shot list + keyframe + cut to episode 1 to verify per-episode summary fields.
      const list1 = documents.create(project.id, {
        kind: 'shot_list',
        episodeId: ep1.id,
        content: { shots: [0, 1].map((i) => ({ ...sampleShotList.shots[i], castSlugs: [] })) },
      });
      setDocumentStatus(app.db, list1.id, 'approved');
      const [shot1] = shots.list(project.id, ep1.id);
      const kf1 = await storage.put(Buffer.from('kf'), {
        projectId: project.id, shotId: shot1.id, kind: 'keyframe', mime: 'image/png', provider: 'mock', metadata: { referenceAssetIds: [] },
      });
      approveShotAsset(app.db, shot1.id, kf1.id, 'keyframe');
      const clip1 = await storage.put(Buffer.from('clip'), {
        projectId: project.id, shotId: shot1.id, kind: 'clip', mime: 'video/mp4', provider: 'mock', metadata: { sourceAssetId: kf1.id },
      });
      approveShotAsset(app.db, shot1.id, clip1.id, 'clip');
      await storage.put(Buffer.from('cut'), {
        projectId: project.id, episodeId: ep1.id, kind: 'episode', mime: 'video/mp4', provider: 'local', metadata: { sourceClipAssetIds: [clip1.id] },
      });

      // POST /episodes -> 201 Episode 2.
      const created2Res = await app.request(`/projects/${project.id}/episodes`, { method: 'POST' });
      expect(created2Res.status).toBe(201);
      const ep2 = CreateEpisodeResponse.parse(await created2Res.json());
      expect(ep2.number).toBe(2);
      expect(ep2.memoryDigest).toBeNull();

      // POST /episodes -> 409 because episode 2 has no approved script yet.
      const blocked2 = await app.request(`/projects/${project.id}/episodes`, { method: 'POST' });
      expect(blocked2.status).toBe(409);
      expect(await blocked2.json()).toEqual({ error: "approve episode 2's script first" });

      // GET /episodes shows episode 1 ready (review) and episode 2 at story (reached cast), both continuityChanged=false.
      const initialList = ListEpisodesResponse.parse(await (await app.request(`/projects/${project.id}/episodes`)).json());
      expect(initialList).toEqual([
        {
          id: ep1.id, number: 1, scriptTitle: 'First Vow', stage: 'review', reached: 'review',
          episodeReady: true, thumbnailAssetId: kf1.id, continuityChanged: false,
        },
        {
          id: ep2.id, number: 2, stage: 'story', reached: 'cast',
          episodeReady: false, continuityChanged: false,
        },
      ]);

      // GET /episodes/2/memory returns folded memory from episode 1.
      const ep2Mem = GetEpisodeMemoryResponse.parse(await (await app.request(`/projects/${project.id}/episodes/2/memory`)).json());
      expect(ep2Mem.episodes).toEqual([{ number: 1, title: 'First Vow', happened: ['Ava confronted the lawyer.'] }]);
      expect(ep2Mem.characterState).toEqual({ ava: 'Suspects her brother.' });
      expect(ep2Mem.previousCliffhanger).toBe('The will is missing.');

      // Approve episode 2's script -> stores digest matching current memory.
      const s2v1 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep2.id,
        content: scriptWith('Second Vow', {
          cliffhanger: { text: 'A forged signature appears.', tag: 'cliffhanger' },
          memory: {
            happened: ['Ava broke into the vault.'],
            openThreads: ['Who forged the will?'],
            stateChanges: [{ slug: 'ava', state: 'Has the forged copy.' }],
          },
        }),
      });
      setDocumentStatus(app.db, s2v1.id, 'approved');
      const digestBeforeEdit = memoryDigest(seriesMemory(app.db, project.id, 2));
      expect(episodes.get(project.id, 2)!.memoryDigest).toBe(digestBeforeEdit);

      // POST /episodes now succeeds with episode 3.
      const created3Res = await app.request(`/projects/${project.id}/episodes`, { method: 'POST' });
      expect(created3Res.status).toBe(201);
      expect(CreateEpisodeResponse.parse(await created3Res.json()).number).toBe(3);

      // Edit and approve episode 1's script -> episode 2 continuityChanged flips to true; episode 1 stays false; episode 3 (unapproved) stays false.
      const s1v2 = documents.create(project.id, {
        kind: 'script',
        episodeId: ep1.id,
        content: scriptWith('First Vow Revised', {
          cliffhanger: { text: 'The will was burned.', tag: 'cliffhanger' },
          memory: {
            happened: ['Ava caught the lawyer burning the will.'],
            openThreads: ['Is there another copy?'],
            stateChanges: [{ slug: 'ava', state: 'Knows the lawyer lied.' }],
          },
        }),
      });
      setDocumentStatus(app.db, s1v2.id, 'approved');
      const afterEdit = ListEpisodesResponse.parse(await (await app.request(`/projects/${project.id}/episodes`)).json());
      expect(afterEdit.map((e) => ({ number: e.number, continuityChanged: e.continuityChanged }))).toEqual([
        { number: 1, continuityChanged: false },
        { number: 2, continuityChanged: true },
        { number: 3, continuityChanged: false },
      ]);

      // Reverting episode 1 (re-approving s1v1) clears episode 2's continuityChanged automatically.
      setDocumentStatus(app.db, s1v1.id, 'approved');
      const afterRevert = ListEpisodesResponse.parse(await (await app.request(`/projects/${project.id}/episodes`)).json());
      expect(afterRevert[1].continuityChanged).toBe(false);

      // Re-apply the edit to flip continuityChanged back to true, then clear it via PATCH acceptMemory.
      setDocumentStatus(app.db, s1v2.id, 'approved');
      expect((await (await app.request(`/projects/${project.id}/episodes`)).json() as Array<{ continuityChanged: boolean }>)[1].continuityChanged).toBe(true);

      const acceptedRes = await app.request(`/projects/${project.id}/episodes/2`, {
        method: 'PATCH',
        body: JSON.stringify({ acceptMemory: true }),
      });
      expect(acceptedRes.status).toBe(200);
      const accepted = UpdateEpisodeResponse.parse(await acceptedRes.json());
      expect(accepted.memoryDigest).toBe(memoryDigest(seriesMemory(app.db, project.id, 2)));
      expect(accepted.memoryDigest).not.toBe(digestBeforeEdit);

      const afterAccept = ListEpisodesResponse.parse(await (await app.request(`/projects/${project.id}/episodes`)).json());
      expect(afterAccept[1].continuityChanged).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('validates parameters, returns 404 for unknown resources, and enforces the sample project write guard', async () => {
    const app = await setup();
    try {
      const unknownProject = crypto.randomUUID();
      expect((await app.request(`/projects/${unknownProject}/episodes`)).status).toBe(404);
      expect((await app.request(`/projects/${unknownProject}/episodes`, { method: 'POST' })).status).toBe(404);
      expect((await app.request(`/projects/${unknownProject}/episodes/1`, { method: 'PATCH', body: JSON.stringify({ acceptMemory: true }) })).status).toBe(404);
      expect((await app.request(`/projects/${unknownProject}/episodes/1/memory`)).status).toBe(404);

      const project = createProjectRepository(app.db).create({ logline: 'Validation test.', targetSeconds: 45 });
      expect((await app.request(`/projects/${project.id}/episodes/0/memory`)).status).toBe(400);
      expect((await app.request(`/projects/${project.id}/episodes/abc/memory`)).status).toBe(400);
      expect((await app.request(`/projects/${project.id}/episodes/99/memory`)).status).toBe(404);
      expect((await app.request(`/projects/${project.id}/episodes/1`, { method: 'PATCH', body: JSON.stringify({}) })).status).toBe(400);
      expect((await app.request(`/projects/${project.id}/episodes/1`, { method: 'PATCH', body: JSON.stringify({ acceptMemory: false }) })).status).toBe(400);
      expect((await app.request(`/projects/${project.id}/episodes/99`, { method: 'PATCH', body: JSON.stringify({ acceptMemory: true }) })).status).toBe(404);

      const sample = app.db.prepare('SELECT id FROM projects WHERE is_sample = 1').get() as { id: string } | undefined;
      expect(sample).toBeDefined();
      const postSample = await app.request(`/projects/${sample!.id}/episodes`, { method: 'POST' });
      expect(postSample.status).toBe(403);
      expect(await postSample.json()).toEqual({ error: 'sample project is immutable' });
      const patchSample = await app.request(`/projects/${sample!.id}/episodes/1`, {
        method: 'PATCH',
        body: JSON.stringify({ acceptMemory: true }),
      });
      expect(patchSample.status).toBe(403);
      expect(await patchSample.json()).toEqual({ error: 'sample project is immutable' });
    } finally {
      await app.close();
    }
  });

  it('mirrors the four episode routes in fakeServer', async () => {
    const server = createFakeServer({ seed: false });
    const created = await (server.handle('POST', '/api/projects', { logline: 'Fake server series.' })).json() as { id: string; latestEpisode: { id: string } };
    expect(server.handle('POST', `/api/projects/${created.id}/episodes`, {}).status).toBe(409);

    const s1 = await server.handle('POST', `/api/projects/${created.id}/documents`, {
      kind: 'script',
      episodeId: created.latestEpisode.id,
      content: scriptWith('Fake Ep 1', {
        memory: { happened: ['Started.'], openThreads: ['Next?'], stateChanges: [{ slug: 'lead', state: 'Ready.' }] },
      }),
    }).json() as { id: string };
    expect(server.handle('PATCH', `/api/documents/${s1.id}/status`, { status: 'approved' }).status).toBe(200);

    const ep2Res = server.handle('POST', `/api/projects/${created.id}/episodes`, {});
    expect(ep2Res.status).toBe(201);
    const ep2 = CreateEpisodeResponse.parse(await ep2Res.json());
    expect(ep2.number).toBe(2);

    const mem2 = GetEpisodeMemoryResponse.parse(await server.handle('GET', `/api/projects/${created.id}/episodes/2/memory`, undefined).json());
    expect(mem2.episodes).toEqual([{ number: 1, title: 'Fake Ep 1', happened: ['Started.'] }]);

    const s2 = await server.handle('POST', `/api/projects/${created.id}/documents`, {
      kind: 'script', episodeId: ep2.id, content: scriptWith('Fake Ep 2'),
    }).json() as { id: string };
    expect(server.handle('PATCH', `/api/documents/${s2.id}/status`, { status: 'approved' }).status).toBe(200);

    const s1v2 = await server.handle('POST', `/api/projects/${created.id}/documents`, {
      kind: 'script', episodeId: created.latestEpisode.id,
      content: scriptWith('Fake Ep 1 v2', { memory: { happened: ['Changed.'], openThreads: ['Updated?'], stateChanges: [] } }),
    }).json() as { id: string };
    expect(server.handle('PATCH', `/api/documents/${s1v2.id}/status`, { status: 'approved' }).status).toBe(200);

    const listed = ListEpisodesResponse.parse(await server.handle('GET', `/api/projects/${created.id}/episodes`, undefined).json());
    expect(listed.map((e) => ({ number: e.number, continuityChanged: e.continuityChanged }))).toEqual([
      { number: 1, continuityChanged: false },
      { number: 2, continuityChanged: true },
    ]);

    expect(server.handle('PATCH', `/api/projects/${created.id}/episodes/2`, { acceptMemory: true }).status).toBe(200);
    const afterAccept = ListEpisodesResponse.parse(await server.handle('GET', `/api/projects/${created.id}/episodes`, undefined).json());
    expect(afterAccept[1].continuityChanged).toBe(false);
  });

  it('validates and cleans optional script question, payoff, and memory fields for the workshop editor', () => {
    expect(validate('script', sampleScript)).toEqual({});
    const dirty: ScriptInput = {
      ...sampleScript,
      question: '  Will Ava find the ledger?  ',
      payoff: { text: '  She finds it in the safe.  ', tag: 'payoff' },
      memory: {
        happened: ['  Ava opened the safe. ', ''],
        openThreads: ['', ' Who hid the ledger? '],
        stateChanges: [{ slug: ' ava ', state: ' Holds the ledger. ' }],
      },
    };
    expect(validate('script', dirty)).toEqual({});
    const cleaned = clean('script', dirty);
    expect(Script.parse(cleaned)).toEqual({
      ...sampleScript,
      question: 'Will Ava find the ledger?',
      payoff: { text: 'She finds it in the safe.', tag: 'payoff' },
      memory: {
        happened: ['Ava opened the safe.'],
        openThreads: ['Who hid the ledger?'],
        stateChanges: [{ slug: 'ava', state: 'Holds the ledger.' }],
      },
    });

    const cleared = clean('script', {
      ...sampleScript,
      question: '   ',
      payoff: { text: '   ', tag: 'payoff' },
      memory: { happened: [''], openThreads: ['  '], stateChanges: [] },
    });
    expect(Script.parse(cleared)).toEqual(sampleScript);

    const invalid = validate('script', {
      ...sampleScript,
      question: 'Q'.repeat(301),
      memory: {
        happened: [],
        openThreads: Array.from({ length: 7 }, (_, i) => `Thread ${i + 1}`),
        stateChanges: [{ slug: '', state: '' }],
      },
    });
    expect(invalid.question).toBeDefined();
    expect(invalid['memory.happened']).toBeDefined();
    expect(invalid['memory.openThreads']).toBeDefined();
    expect(invalid['memory.stateChanges.0.slug']).toBeDefined();
    expect(invalid['memory.stateChanges.0.state']).toBeDefined();
  });
});
