import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/server';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { createCharacterRepository, createDocumentRepository, createEpisodeRepository, createProjectRepository, createShotRepository } from '../src/server/db/repositories';
import { getJob } from '../src/server/jobs/store';
import { approveCharacterAsset, approveShotAsset, planDocumentStaleness, setDocumentStatus } from '../src/server/pipeline/staleness';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';
import type { Asset, Document, EpisodeSummary, Job, Shot, StalenessImpact } from '../src/shared';
import { serve } from './support/listen';

async function withSeries(test: (fixture: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'ggen-episode-scope-'));
  const db = openDatabase(':memory:');
  try {
    await test(await seed(db, root));
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}

const watch = { slug: 'watch', name: 'Watch', description: 'A small brass pocket watch.' };
const withWatch = { ...sampleBible, props: [watch] };

async function seed(db: ReturnType<typeof openDatabase>, root: string) {
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A courier makes two deliveries.', targetSeconds: 12 });
  const one = project.latestEpisode;
  const two = createEpisodeRepository(db).createNext(project.id);
  const documents = createDocumentRepository(db);
  const shots = createShotRepository(db);
  const storage = createAssetStorage(db, root);
  const bible = documents.create(project.id, { kind: 'bible', content: withWatch });
  setDocumentStatus(db, bible.id, 'approved');
  const characterId = (db.prepare('SELECT id FROM characters WHERE project_id = ?').get(project.id) as { id: string }).id;
  const ref = await storage.put(Buffer.from('ref'), { projectId: project.id, kind: 'character_ref', characterId, mime: 'image/png', provider: 'mock' });
  const watchId = createCharacterRepository(db).list(project.id).find(({ slug }) => slug === watch.slug)!.id;
  const makeWatchRef = () => storage.put(Buffer.from('watch'), { projectId: project.id, kind: 'character_ref', characterId: watchId, mime: 'image/png', provider: 'mock' });
  const watchRef = await makeWatchRef();
  expect(approveCharacterAsset(db, watchId, watchRef.id)).toBe('updated');
  async function makeEpisode(episodeId: string, title: string, foreignShotKey?: string, showsWatch = false) {
    const script = documents.create(project.id, { kind: 'script', episodeId, content: { ...sampleScript, title } });
    expect(setDocumentStatus(db, script.id, 'approved', null)).toMatchObject({ status: 'approved' });
    const list = documents.create(project.id, { kind: 'shot_list', episodeId, content: {
      shots: [0, 1].map((index) => ({ ...sampleShotList.shots[index], castSlugs: [], propSlugs: showsWatch && index === 0 ? ['watch'] : [], subtitle: 'Run.', ...(index === 0 ? { shotKey: foreignShotKey } : {}) })),
    } });
    expect(setDocumentStatus(db, list.id, 'approved', null)).toMatchObject({ status: 'approved' });
    const [shot, missingFrame] = shots.list(project.id, episodeId);
    async function addMedia(source: Shot) {
      const keyframe = await storage.put(Buffer.from('frame'), { projectId: project.id, shotId: source.id, kind: 'keyframe', mime: 'image/png', provider: 'mock', metadata: { referenceAssetIds: showsWatch ? [watchRef.id] : [] } });
      expect(approveShotAsset(db, source.id, keyframe.id, 'keyframe')).toBe('updated');
      const makeClip = () => storage.put(Buffer.from('clip'), { projectId: project.id, shotId: source.id, kind: 'clip', mime: 'video/mp4', provider: 'mock', metadata: { sourceAssetId: keyframe.id } });
      const clip = await makeClip();
      expect(approveShotAsset(db, source.id, clip.id, 'clip')).toBe('updated');
      return { keyframe, clip, makeClip };
    }
    const media = await addMedia(shot);
    const [cut, subtitle] = await storage.putGroup([
      { input: Buffer.from('cut'), meta: { projectId: project.id, episodeId, kind: 'episode', mime: 'video/mp4', provider: 'local', metadata: { sourceClipAssetIds: [media.clip.id] } } },
      { input: Buffer.from('subtitle'), meta: { projectId: project.id, episodeId, kind: 'subtitle', mime: 'application/x-subrip', provider: 'local' } },
    ]);
    return { script, list, shot: shots.list(project.id, episodeId)[0], missingFrame, cut, subtitle, ...media };
  }
  const first = await makeEpisode(one.id, 'First Delivery');
  const second = await makeEpisode(two.id, 'Second Delivery', (first.shot.content as { shotKey: string }).shotKey, true);
  return { db, root, project, one, two, documents, shots, storage, bible, ref, watchRef, watchId, makeWatchRef, first, second, makeEpisode };
}

type Fixture = Awaited<ReturnType<typeof seed>>;
async function withApi({ db, root, project }: Fixture, test: (request: (path: string, body?: unknown, method?: string) => Promise<Response>) => Promise<void>) {
  const server = await serve(createApp({ db, assetsRoot: root }));
  try {
    await test((path, body, method = 'POST') => fetch(`${server.url}/api${path.startsWith('/') ? path : `/projects/${project.id}/${path}`}`, body === undefined ? undefined : {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
  } finally {
    await server.close();
  }
}

it('isolates script and clip approval while keeping project-wide version numbers', () => withSeries(async (f) => {
  const { db, project, one, two, first, second, documents, storage } = f;
  expect([first.script.version, second.script.version, first.list.version, second.list.version]).toEqual([1, 2, 1, 2]);
  expect([first.cut.version, second.cut.version]).toEqual([1, 2]);
  expect(second.shot.content).not.toMatchObject({ shotKey: (first.shot.content as { shotKey: string }).shotKey });
  const freshClip = await second.makeClip();
  expect(approveShotAsset(db, second.shot.id, freshClip.id, 'clip', second.clip.id)).toBe('updated');
  for (const asset of [first.cut, first.subtitle]) expect(storage.get(asset.id)?.staleAt).toBeNull();
  for (const asset of [second.cut, second.subtitle]) expect(storage.get(asset.id)?.staleAt).not.toBeNull();

  const next = documents.create(project.id, { kind: 'script', episodeId: two.id, content: sampleScript });
  expect(next.version).toBe(3);
  const impact = planDocumentStaleness(db, next);
  expect(impact.stale.documents.ids).toEqual([second.list.id]);
  expect(impact.stale.assets.keyframe.ids).toEqual([second.keyframe.id]);
  expect(impact.stale.shots.ids).toEqual([second.shot.id, second.missingFrame.id]);
  expect(setDocumentStatus(db, next.id, 'approved', first.script.id)).toEqual({ conflict: true, currentApprovedId: second.script.id });
  expect(setDocumentStatus(db, next.id, 'approved', second.script.id)).toMatchObject({ status: 'approved', episodeId: two.id });
  expect(documents.get(first.script.id)?.status).toBe('approved');
  expect(documents.get(first.list.id)?.status).toBe('approved');
  expect(documents.get(second.list.id)?.status).toBe('stale');
  expect(f.shots.list(project.id, one.id)).toEqual([first.shot, first.missingFrame]);
  for (const asset of [first.keyframe, first.clip, first.cut, first.subtitle]) expect(storage.get(asset.id)?.staleAt).toBeNull();
  expect(storage.get(freshClip.id)?.staleAt).not.toBeNull();
}));

it('lists only the requested episode plus series rows and exports each cut under its own script title', () => withSeries(async (f) => {
  await withApi(f, async (request) => {
    const ids = (rows: { id: string }[]) => rows.map(({ id }) => id).sort();
    const { first, second, bible, ref, watchRef } = f;
    expect(ids(await (await request('documents?episode=2')).json() as Document[])).toEqual(ids([bible, second.script, second.list]));
    expect(ids(await (await request('shots?episode=2')).json() as Shot[])).toEqual(ids([second.shot, second.missingFrame]));
    expect(ids(await (await request('assets?episode=2')).json() as Asset[])).toEqual(ids([ref, watchRef, second.cut, second.subtitle, second.clip, second.keyframe]));
    for (const [n, cut, name] of [[1, first.cut, 'first-delivery-v1'], [2, second.cut, 'second-delivery-v2']] as const) {
      const status = await request(`export/handoff/status?episode=${n}`);
      expect(await status.json()).toEqual({ available: true });
      const zip = await request(`export/handoff?episode=${n}`);
      expect(zip.status).toBe(200);
      expect(zip.headers.get('content-disposition')).toContain(`${name}-handoff.zip`);
      await zip.arrayBuffer();
      const download = await request(`/assets/${cut.id}?download=1`);
      expect(download.headers.get('content-disposition')).toContain(`${name}.mp4`);
      await download.arrayBuffer();
    }
  });
}));

it('rejects missing episode selectors and rejects a shot from episode 1 before planning episode 2 paid work', () => withSeries(async (f) => {
  await withApi(f, async (request) => {
    for (const route of ['documents', 'shots', 'assets', 'export/handoff/status', 'export/handoff', 'writing-estimate', 'finish-estimate']) {
      expect((await request(route)).status, route).toBe(400);
    }
    const foreign = { kind: 'keyframe', episode: 2, target: { scope: 'shots', shotIds: [f.first.shot.id] } };
    for (const [route, body] of [
      ['generate', foreign], ['estimate', foreign], ['actions/keyframes', { episode: 2, itemIds: [f.first.shot.id] }],
      ['generate', { kind: 'clip', target: { scope: 'shot', shotId: f.second.shot.id } }], ['assemble', {}], ['actions/keyframes', {}],
      ['generate', { kind: 'bible', episode: 2, target: { scope: 'project' } }], ['documents', { kind: 'script', content: sampleScript }],
    ] as const) expect((await request(route, body)).status, route).toBe(400);
    expect(await (await request('jobs')).json()).toEqual([]);
    expect(f.db.prepare('SELECT * FROM spend_entries').all()).toEqual([]);
  });
}));

it('plans only episode-local shots and locks jobs per episode without changing the saved input format', () => withSeries(async (f) => {
  await withApi(f, async (request) => {
    async function start(action: string, episode?: number) {
      const response = await request(`actions/${action}`, episode ? { episode } : {});
      expect(response.status, action).toBe(202);
      return (await response.json() as { jobId: string }).jobId;
    }
    const ep1 = await start('keyframes', 1);
    const ep2 = await start('keyframes', 2);
    expect(ep2).not.toBe(ep1);
    expect(await start('keyframes', 2)).toBe(ep2);
    const job = getJob(f.db, ep2)!;
    expect(job.episodeId).toBe(f.two.id);
    expect(job.input).toMatchObject({ itemIds: [f.second.missingFrame.id] });
    expect(job.input).not.toHaveProperty('episode');
    expect(job.input).not.toHaveProperty('episodeId');
    const local1 = await start('assembly', 1);
    const local2 = await start('assembly', 2);
    expect(getJob(f.db, local2)).toMatchObject({ episodeId: f.two.id, progressTotal: 2, input: { subtitleMode: 'required' } });
    const series = await start('bible');
    const listed = (async (query: string) => (await (await request(`jobs${query}`)).json() as Job[]).map(({ id }) => id).sort());
    expect(await listed('?episode=2')).toEqual([ep2, local2, series].sort());
    expect(await listed('')).toEqual([ep1, ep2, local1, local2, series].sort());
  });
}));


const media = ({ keyframe, clip, cut }: Fixture['first']) => [keyframe, clip, cut];
const continuity = (rows: EpisodeSummary[]) => rows.filter((row) => row.continuityChanged).map((row) => row.number);

it('previews continuity changes without staling later scripts or media; accepting and reverting clear the notices', () => withSeries(async (f) => {
  const { db, project, storage, documents, first, second, one, makeEpisode } = f;
  const three = createEpisodeRepository(db).createNext(project.id);
  const third = await makeEpisode(three.id, 'Third Delivery');
  const four = createEpisodeRepository(db).createNext(project.id);
  documents.create(project.id, { kind: 'script', episodeId: four.id, content: sampleScript });
  await withApi(f, async (request) => {
    const notices = async () => continuity(await (await request('episodes')).json() as EpisodeSummary[]);
    const preview = async (content: unknown) => (await (await request('impact', { documentId: first.script.id, content })).json()) as StalenessImpact;
    if (first.script.kind !== 'script') throw new Error('expected script');
    const original = first.script.content;
    const edited = { ...original, memory: { happened: ['The courier delivers the wrong package.'], openThreads: [], stateChanges: [] } };
    expect(await notices()).toEqual([]);
    expect((await preview({ ...original, beats: original.beats.map((beat) => ({ ...beat, dialogue: 'A different line' })) })).continuity).toEqual({ episodes: [], changes: [] });
    const plan = await preview(edited);
    expect(plan.continuity.episodes).toEqual([2, 3]);
    expect(plan.continuity.changes).toContain('Added: Episode 1 — The courier delivers the wrong package.');
    expect(plan.stale.documents.ids).toEqual([first.list.id]);
    expect(plan.stale.assets.episode.ids).toEqual([first.cut.id]);
    expect(await notices()).toEqual([]);
    for (const asset of media(first)) expect(storage.get(asset.id)?.staleAt).toBeNull();

    const draft = documents.create(project.id, { kind: 'script', episodeId: one.id, content: edited });
    expect(setDocumentStatus(db, draft.id, 'approved', first.script.id)).toMatchObject({ status: 'approved' });
    expect(await notices()).toEqual([2, 3]);
    for (const asset of media(first)) expect(storage.get(asset.id)?.staleAt).not.toBeNull();
    for (const later of [second, third]) {
      expect(documents.get(later.script.id)?.status).toBe('approved');
      expect(documents.get(later.list.id)?.status).toBe('approved');
      for (const asset of media(later)) expect(storage.get(asset.id)?.staleAt).toBeNull();
    }

    expect((await request('episodes/2', { acceptMemory: true }, 'PATCH')).status).toBe(200);
    expect(await notices()).toEqual([3]);
    expect((await preview(original)).continuity.episodes).toEqual([2, 3]);
    expect(setDocumentStatus(db, first.script.id, 'approved', draft.id)).toMatchObject({ status: 'approved' });
    expect(await notices()).toEqual([2]); // episode 2 accepted the edit; episode 3 still has the original digest
  });
}));

it.each(['changed', 'removed'])('a prop addition is harmless and a %s prop stales only the episodes that show it', (change) => withSeries(async (f) => {
  const { db, project, storage, documents, first, second, two, makeEpisode } = f;
  const third = await makeEpisode(createEpisodeRepository(db).createNext(project.id).id, 'Third Delivery');
  const ring = { slug: 'ring', name: 'Ring', description: 'A silver band.' };
  const guide = { ...withWatch, props: [watch, ring] };
  const candidate = documents.create(project.id, { kind: 'bible', content: guide });
  const addition = planDocumentStaleness(db, candidate);
  expect(addition.stale.documents.ids).toEqual([]);
  expect(addition.stale.shots.ids).toEqual([]);
  expect(Object.values(addition.stale.assets).flatMap(({ ids }) => ids)).toEqual([]);
  expect(setDocumentStatus(db, candidate.id, 'approved', f.bible.id)).toMatchObject({ status: 'approved' });
  for (const asset of [...media(first), ...media(second)]) expect(storage.get(asset.id)?.staleAt).toBeNull();

  const ref = f.watchRef;
  const draft = documents.create(project.id, { kind: 'bible', content: { ...guide, props: change === 'removed' ? [ring] : [{ ...watch, description: 'A gleaming silver pocket watch.' }, ring] } });
  const plan = planDocumentStaleness(db, draft);
  expect([...plan.stale.documents.ids].sort()).toEqual([second.list.id, second.script.id].sort());
  expect(plan.stale.shots.ids).toEqual([second.shot.id]);
  expect(plan.subjects[second.shot.id]).toEqual({ kind: 'shot', ordinal: 1, episode: two.number });
  expect([...plan.stale.assets.character_ref.ids, ...plan.history.assets]).toContain(ref.id);
  expect(plan.stale.assets.episode.ids).toEqual([second.cut.id]);
  expect(setDocumentStatus(db, draft.id, 'approved', candidate.id)).toMatchObject({ status: 'approved' });
  for (const document of [first.script, first.list, third.script, third.list]) expect(documents.get(document.id)?.status).toBe('approved');
  for (const document of [second.list, second.script]) expect(documents.get(document.id)?.status).toBe('stale');
  for (const asset of [...media(first), ...media(third)]) expect(storage.get(asset.id)?.staleAt).toBeNull();
  for (const asset of [...media(second), ref]) expect(storage.get(asset.id)?.staleAt).not.toBeNull();
  await withApi(f, async (request) => {
    expect(continuity(await (await request('episodes')).json())).toEqual([]);
  });
}));

it('approving a prop reference previews and stales only the cut and shot outputs that use it', () => withSeries(async (f) => {
  const { storage, first, second, watchId, makeWatchRef } = f;
  const ref = await makeWatchRef();
  await withApi(f, async (request) => {
    const plan = await (await request('impact', { characterId: watchId, assetId: ref.id })).json() as StalenessImpact;
    expect(plan.stale.assets.episode.ids).toEqual([second.cut.id]);
    expect(plan.stale.assets.keyframe.ids).toEqual([second.keyframe.id]);
    expect(plan.stale.shots.ids).toEqual([]);
    expect((await request(`/characters/${watchId}/approved-asset`, { assetId: ref.id }, 'PATCH')).status).toBe(200);
    for (const asset of media(first)) expect(storage.get(asset.id)?.staleAt).toBeNull();
    for (const asset of media(second)) expect(storage.get(asset.id)?.staleAt).not.toBeNull();
  });
}));
