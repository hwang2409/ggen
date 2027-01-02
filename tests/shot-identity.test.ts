// A shot's frames follow the shot, not its number: the public routes, from a finished mock episode through shot-list edits,
// restarts, and repeated approvals. The editor's own `addShotAfter` makes the inserted shot, as the "Add after" button does.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { addShotAfter } from '../src/client/screens/workshop/editors';
import { hasImpact, impactSentence } from '../src/client/screens/workshop/impact';
import { ShotListShot, type Asset, type Document, type EstimateResponse, type ListedShot, type ShotListInput, type StalenessImpact, type BibleInput } from '../src/shared/schema';
import { sampleBible, sampleShotList } from '../src/shared/schema/fixtures';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { serve } from './support/listen.js';
import { shotViews } from '../src/shared/progress';
import type { Production } from '../src/client/data/production';

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry, { recursive: true, force: true }))); });

type Shots = ShotListInput['shots'];

/** One server on one database file; `restart` closes both and opens the same file again, as a process restart does. */
async function start(directory: string) {
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  const generation = createGenerationRuntime(createAssetStorage(db, path.join(directory, 'assets')));
  const worker = createDefaultWorker(db, generation);
  const server = await serve(createApp({ db, assetsRoot: path.join(directory, 'assets'), generation }));
  const request = (route: string, init?: RequestInit) => fetch(`${server.url}/api${route}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const json = async <T>(route: string, init?: RequestInit) => {
    const response = await request(route, init);
    expect(response.status, `${init?.method ?? 'GET'} ${route}: ${response.status === 400 ? await response.clone().text() : ''}`).toBeLessThan(300);
    return await response.json() as T;
  };
  const send = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
  return { db, worker, request, json, send, close: async () => { await server.close(); db.close(); } };
}

/** A finished free episode: every document written by the mock writer and approved, every reference, keyframe, and clip approved, and a cut. */
async function finishedEpisode() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-shot-identity-'));
  cleanup.push(directory);
  let app = await start(directory);
  const project = await app.json<{ id: string; latestEpisode: { id: string } }>('/projects', app.send('POST', { logline: 'A maid fired for a theft she did not commit returns as the heir.' }));
  // which shot action each keyframe was drawn for: a frame on any other shot's content is NB2
  const drawnFor = new Map<string, string>();
  const run = async (body: object) => {
    await app.json(`/projects/${project.id}/generate`, app.send('POST', body));
    expect(await app.worker.runOnce(), `${JSON.stringify(body)} runs`).toBe(true);
  };
  const approveLatest = async (kind: string) => {
    const latest = (await app.json<Document[]>(`/projects/${project.id}/documents?episode=1&kind=${kind}`)).at(-1)!;
    await app.json(`/documents/${latest.id}/status`, app.send('PATCH', { status: 'approved' }));
  };
  const shots = () => app.json<ListedShot[]>(`/projects/${project.id}/shots?episode=1`);
  /** draws and approves a keyframe, then animates and approves a clip, for every listed shot without a current one */
  const produce = async () => {
    const before = new Set((await app.json<Array<{ id: string }>>(`/projects/${project.id}/assets?episode=1&kind=keyframe`)).map(({ id }) => id));
    if ((await app.json<EstimateResponse>(`/projects/${project.id}/estimate`, app.send('POST', { kind: 'keyframe', episode: 1, target: { scope: 'missing' } }))).calls > 0) await run({ kind: 'keyframe', episode: 1, target: { scope: 'missing' } });
    const actions = new Map((await shots()).map((shot) => [shot.id, (shot.content as { action: string }).action]));
    for (const keyframe of await app.json<Array<{ id: string; shotId: string }>>(`/projects/${project.id}/assets?episode=1&kind=keyframe`)) {
      if (before.has(keyframe.id)) continue;
      drawnFor.set(keyframe.id, actions.get(keyframe.shotId)!);
      await app.json(`/shots/${keyframe.shotId}/approved-keyframe`, app.send('PATCH', { assetId: keyframe.id }));
    }
    const clipsBefore = new Set((await app.json<Array<{ id: string }>>(`/projects/${project.id}/assets?episode=1&kind=clip`)).map(({ id }) => id));
    if ((await app.json<EstimateResponse>(`/projects/${project.id}/estimate`, app.send('POST', { kind: 'clip', episode: 1, target: { scope: 'missing' } }))).calls > 0) await run({ kind: 'clip', episode: 1, target: { scope: 'missing' } });
    for (const clip of await app.json<Array<{ id: string; shotId: string }>>(`/projects/${project.id}/assets?episode=1&kind=clip`)) {
      if (!clipsBefore.has(clip.id)) await app.json(`/shots/${clip.shotId}/approved-clip`, app.send('PATCH', { assetId: clip.id }));
    }
  };
  for (const kind of ['bible', 'script', 'shot_list'] as const) {
    await run({ kind, ...(kind === 'bible' ? {} : { episode: 1 }), target: { scope: 'project' } });
    await approveLatest(kind);
  }
  await run({ kind: 'character_ref', target: { scope: 'missing' } });
  for (const reference of await app.json<Array<{ id: string; characterId: string }>>(`/projects/${project.id}/assets?episode=1&kind=character_ref`)) {
    await app.json(`/characters/${reference.characterId}/approved-asset`, app.send('PATCH', { assetId: reference.id }));
  }
  await produce();
  // the cut: assembly needs ffmpeg, and only its staleness matters here
  const recut = () => createAssetStorage(app.db, path.join(directory, 'assets')).put(Buffer.from('episode'), { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'mock' });
  await recut();

  const approvedList = async () => (await app.json<Document[]>(`/projects/${project.id}/documents?episode=1&kind=shot_list`)).find(({ status }) => status === 'approved')!;
  /** what the board reads for each listed shot, in timeline order */
  const board = async () => (await shots()).map((shot) => ({
    id: shot.id, ordinal: shot.ordinal, action: (shot.content as { action: string }).action,
    keyframe: shot.approvedKeyframeAssetId, clip: shot.approvedClipAssetId, clipCurrent: shot.clipCurrent, stale: shot.staleAt !== null,
  }));
  /** saves `content` as a new version, previews its impact as the approval sheet does, and approves it */
  const approveShots = async (content: { shots: unknown[] }) => {
    const draft = await app.json<Document>(`/projects/${project.id}/documents`, app.send('POST', { kind: 'shot_list', episodeId: project.latestEpisode.id, content }));
    const impact = await app.json<StalenessImpact>(`/projects/${project.id}/impact`, app.send('POST', { documentId: draft.id }));
    await app.json(`/documents/${draft.id}/status`, app.send('PATCH', { status: 'approved' }));
    return { draft, impact };
  };
  const cut = async () => (await app.json<Asset[]>(`/projects/${project.id}/assets?episode=1&kind=episode`)).at(-1)!;
  const toDraw = async () => (await app.json<EstimateResponse>(`/projects/${project.id}/estimate`, app.send('POST', { kind: 'keyframe', episode: 1, target: { scope: 'missing' } }))).calls;
  return {
    project, drawnFor, board, approvedList, approveShots, toDraw, cut, recut, produce, run, approveLatest, shots,
    get app() { return app; },
    restart: async () => { await app.close(); app = await start(directory); },
    close: () => app.close(),
  };
}
type Episode = Awaited<ReturnType<typeof finishedEpisode>>;

/** An action the user types into a new shot, with the prompts the approval asks for. */
const typed = (shots: Shots, index: number, action: string): Shots => shots.map((shot, i) => (i === index ? { ...shot, action, imagePrompt: action, motionPrompt: shot.motionPrompt || 'slow push-in' } : shot));

type Row = {
  name: string;
  /** the version to approve, made from the approved one (and, for a restore, from an older version) */
  edit: (shots: Shots, episode: Episode) => Promise<Shots> | Shots;
  /** the board after the approval, in actions: the old shots by their old position (1-based), new shots by their action */
  timeline: (old: string[]) => string[];
  sentence: string;
  /** positions in the new list of shots that need a keyframe and clip */
  fresh: number[];
};

const NEW = 'Ada slips the stolen bracelet into the maid\'s apron.';
const rows: Row[] = [
  {
    name: 'insert a shot after shot 05',
    edit: (shots) => typed(addShotAfter(shots, 4), 5, NEW),
    timeline: (old) => [...old.slice(0, 5), NEW, ...old.slice(5)],
    sentence: 'This approval will add shot 06 and make 1 episode cut stale; the current episode stays playable.',
    fresh: [6],
  },
  {
    name: 'remove the middle shot 05',
    edit: (shots) => shots.filter((_, index) => index !== 4),
    timeline: (old) => old.filter((_, index) => index !== 4),
    sentence: 'This approval will make 1 episode cut stale and take shot 05 out of the episode (kept in history); the current episode stays playable.',
    fresh: [],
  },
  {
    name: 'remove the first shot: the hook moves to the new first shot',
    edit: (shots) => shots.slice(1),
    timeline: (old) => old.slice(1),
    sentence: 'This approval will make 1 episode cut stale and take shot 01 out of the episode (kept in history); the current episode stays playable.',
    fresh: [],
  },
  {
    name: 'add a shot after the last one: the cliffhanger moves to the new last shot',
    edit: (shots) => typed(addShotAfter(shots, shots.length - 1), shots.length, NEW),
    timeline: (old) => [...old, NEW],
    sentence: 'This approval will add shot 12 and make 1 episode cut stale; the current episode stays playable.',
    fresh: [12],
  },
  {
    name: "edit shot 03's line on screen: the cut goes stale, the frames stay current",
    edit: (shots) => shots.map((shot, index) => (index === 2 ? { ...shot, subtitle: 'You knew all along.' } : shot)),
    timeline: (old) => old,
    sentence: "This approval will change shot 03's line and make 1 episode cut stale; the current episode stays playable.",
    fresh: [],
  },
  {
    name: 'restore the first version after shot 05 was removed: shot 05 comes back with its frames',
    edit: async (shots, episode) => {
      await episode.approveShots({ shots: shots.filter((_, index) => index !== 4) });
      const first = (await episode.app.json<Document[]>(`/projects/${episode.project.id}/documents?episode=1&kind=shot_list`)).find(({ version }) => version === 1)!;
      return (first.content as ShotListInput).shots;
    },
    timeline: (old) => old,
    // the removal already made the cut stale
    sentence: 'This approval will add shot 05; the current episode stays playable.',
    fresh: [],
  },
];

describe('addShotAfter', () => {
  it("opens each prop of the new shot in the state the shot before it ends in", () => {
    const shots: Shots = structuredClone(sampleShotList.shots);
    shots[1].propSlugs = ['lantern', 'kite', 'pipe'];
    shots[1].propStates = [
      { slug: 'lantern', state: 'dark' },
      { slug: 'kite', state: 'folded', endState: 'flying high' },
    ];
    const added = addShotAfter(shots, 1)[2];
    expect(added.propSlugs).toEqual(['lantern', 'kite', 'pipe']);
    expect(added.propStates, 'a state only carries; an end state carries over the state; a prop with no state gets none').toEqual([
      { slug: 'lantern', state: 'dark' },
      { slug: 'kite', state: 'flying high' },
    ]);
    expect(addShotAfter(shots, 0)[1], 'a shot before with no prop states gives none').not.toHaveProperty('propStates');
  });
});

describe('a shot keeps its frames when the shot list around it changes', () => {
  it.each(rows)('$name', async (row) => {
    const episode = await finishedEpisode();
    try {
      const before = await episode.board();
      expect(before, 'a finished mock episode has 11 shots, each with a current clip').toHaveLength(11);
      expect(before.every(({ keyframe, clipCurrent }) => keyframe && clipCurrent)).toBe(true);
      const byAction = new Map(before.map((shot) => [shot.action, shot]));

      const edited = await row.edit(((await episode.approvedList()).content as ShotListInput).shots, episode);
      const { draft, impact } = await episode.approveShots({ shots: edited });
      expect.soft(impactSentence('This approval', impact), 'the approval sheet names the change and nothing else goes stale').toBe(row.sentence);

      const expected = row.timeline(before.map(({ action }) => action));
      const check = async (when: string) => {
        const after = await episode.board();
        expect(after.map(({ action }) => action), `${when}: the board lists the new timeline`).toEqual(expected);
        expect(after.map(({ ordinal }) => ordinal), `${when}: numbers are positions 01..N with no gap`).toEqual(expected.map((_, index) => index + 1));
        for (const [index, shot] of after.entries()) {
          const old = row.fresh.includes(index + 1) ? undefined : byAction.get(shot.action);
          if (old) {
            expect({ id: shot.id, keyframe: shot.keyframe, clip: shot.clip, clipCurrent: shot.clipCurrent, stale: shot.stale }, `${when}: shot ${index + 1} keeps its row and approved frames, current`)
              .toEqual({ id: old.id, keyframe: old.keyframe, clip: old.clip, clipCurrent: true, stale: false });
          } else {
            expect({ keyframe: shot.keyframe, clip: shot.clip, clipCurrent: shot.clipCurrent }, `${when}: new shot ${index + 1} shows no frame of another shot`)
              .toEqual({ keyframe: null, clip: null, clipCurrent: false });
          }
          if (shot.keyframe) expect(episode.drawnFor.get(shot.keyframe), `${when}: shot ${index + 1}'s frame was drawn for its own content`).toBe(shot.action);
        }
        expect(after[0].action, `${when}: the hook is the first shot in the timeline`).toBe(expected[0]);
        expect(after.at(-1)!.action, `${when}: the cliffhanger is the last shot in the timeline`).toBe(expected.at(-1));
        expect(await episode.toDraw(), `${when}: generating keyframes draws only the new shots`).toBe(row.fresh.length);
        expect((await episode.cut()).staleAt, `${when}: the cut no longer matches the shot list`).not.toBeNull();
        return after;
      };
      const approved = await check('after approval');

      await episode.restart();
      expect(await check('after a restart'), 'a restart changes nothing').toEqual(approved);

      // a second approval of the same version (a double click, a retry after a lost response) changes nothing
      const again = await episode.app.json<StalenessImpact>(`/projects/${episode.project.id}/impact`, episode.app.send('POST', { documentId: draft.id }));
      expect(hasImpact(again), `a repeated approval has no impact: ${impactSentence('This approval', again)}`).toBe(false);
      await episode.app.json(`/documents/${draft.id}/status`, episode.app.send('PATCH', { status: 'approved' }));
      expect(await check('after a repeated approval'), 'a repeated approval changes nothing').toEqual(approved);

      // the new shots are drawn and animated, and only they
      await episode.produce();
      const done = await episode.board();
      expect(done.filter((shot, index) => !row.fresh.includes(index + 1)), 'producing the new shots leaves every other shot as it was').toEqual(approved.filter((_, index) => !row.fresh.includes(index + 1)));
      expect(done.every(({ keyframe, clipCurrent }) => keyframe && clipCurrent), 'then every shot has a current clip').toBe(true);
    } finally {
      await episode.close();
    }
  }, 60_000);

  it('keeps every frame on its own content when the writer rewrites the list without shot keys after an inserted shot', async () => {
    const episode = await finishedEpisode();
    try {
      const before = await episode.board();
      const byAction = new Map(before.map((shot) => [shot.action, shot]));
      const shots = ((await episode.approvedList()).content as ShotListInput).shots;
      await episode.approveShots({ shots: typed(addShotAfter(shots, 2), 3, NEW) });
      await episode.produce();
      const inserted = (await episode.board()).find(({ action }) => action === NEW)!;

      // "Rewrite from vN": the mock writer writes the same approved script again; its shots carry no keys
      await episode.run({ kind: 'shot_list', episode: 1, target: { scope: 'project' } });
      const rewrite = (await episode.app.json<Document[]>(`/projects/${episode.project.id}/documents?episode=1&kind=shot_list`)).at(-1)!;
      expect((rewrite.content as ShotListInput).shots.some((shot) => 'shotKey' in shot), 'the writer writes no shot keys').toBe(false);
      const impact = await episode.app.json<StalenessImpact>(`/projects/${episode.project.id}/impact`, episode.app.send('POST', { documentId: rewrite.id }));
      expect.soft(impactSentence('This approval', impact), 'the rewrite drops the inserted shot and stales nothing').toBe('This approval will take shot 04 out of the episode (kept in history); the current episode stays playable.');
      await episode.approveLatest('shot_list');

      const after = await episode.board();
      expect(after.map(({ action }) => action), 'the rewrite is the first list again').toEqual(before.map(({ action }) => action));
      for (const [index, shot] of after.entries()) {
        const old = byAction.get(shot.action)!;
        expect({ id: shot.id, keyframe: shot.keyframe, clipCurrent: shot.clipCurrent }, `shot ${index + 1} matches its old shot by content and keeps its frames`)
          .toEqual({ id: old.id, keyframe: old.keyframe, clipCurrent: true });
        expect(episode.drawnFor.get(shot.keyframe!), `shot ${index + 1}'s frame was drawn for its own content`).toBe(shot.action);
      }
      expect(after.some(({ id }) => id === inserted.id), 'the inserted shot left with its frames').toBe(false);
      expect(await episode.toDraw(), 'nothing needs a new keyframe').toBe(0);

      // a rewrite that changes one shot's content: that shot is new, and no other shot's frame moves onto it
      const changed = ((await episode.approvedList()).content as ShotListInput).shots.map((shot, index) => ({ ...shot, shotKey: undefined, ...(index === 6 ? { action: 'Ada burns the ledger.', imagePrompt: 'Ada burns the ledger.' } : {}) }));
      const changedImpact = (await episode.approveShots({ shots: changed })).impact;
      expect(changedImpact.added.shots, 'a keyless shot with new content is a new shot').toEqual([7]);
      expect.soft(impactSentence('This approval', changedImpact), 'the sheet reads the new shot as a replacement').toBe('This approval will replace shot 07; the current episode stays playable.');
      const rewritten = await episode.board();
      expect({ keyframe: rewritten[6].keyframe, clipCurrent: rewritten[6].clipCurrent }, 'the changed shot shows no frame of another shot').toEqual({ keyframe: null, clipCurrent: false });
      for (const shot of rewritten.filter((_, index) => index !== 6)) expect(episode.drawnFor.get(shot.keyframe!), 'the other shots keep their own frames').toBe(shot.action);
    } finally {
      await episode.close();
    }
  }, 60_000);
});

describe('a shot list with two shots under one key', () => {
  it('is rejected, so no two shots can write to one row', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-shot-identity-'));
    cleanup.push(directory);
    const app = await start(directory);
    try {
      const project = await app.json<{ id: string; latestEpisode: { id: string } }>('/projects', app.send('POST', { logline: 'A maid fired for a theft she did not commit returns as the heir.' }));
      const shotKey = randomUUID();
      const shots = sampleShotList.shots.map((shot, index) => ({ ...shot, shotKey: index < 2 ? shotKey : randomUUID() }));
      const response = await app.request(`/projects/${project.id}/documents`, app.send('POST', { kind: 'shot_list', episodeId: project.latestEpisode.id, content: { shots } }));
      expect({ status: response.status, body: await response.text() }, 'the duplicate key is refused').toMatchObject({ status: 400, body: expect.stringContaining('shot keys must be unique') });
      expect(await app.json<Document[]>(`/projects/${project.id}/documents?episode=1&kind=shot_list`), 'nothing was saved').toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('captions', () => {
  it('make the cut stale, and only the cut, when an approval puts back lines the captions job rewrote', async () => {
    const episode = await finishedEpisode();
    try {
      // the hook without its line: the mock captions job writes the script's hook onto it
      const approved = ((await episode.approvedList()).content as ShotListInput).shots;
      await episode.approveShots({ shots: approved.map((shot, index) => (index === 0 ? { ...shot, dialogue: undefined, subtitle: undefined } : shot)) });
      const listed = ((await episode.approvedList()).content as ShotListInput).shots;
      await episode.run({ kind: 'captions', episode: 1, target: { scope: 'project' } });
      const line = (shot: unknown) => JSON.stringify([(shot as { dialogue?: string }).dialogue, (shot as { subtitle?: string }).subtitle]);
      const captioned = await episode.shots();
      const rewritten = captioned.filter((shot, index) => line(shot.content) !== line(listed[index]));
      expect(rewritten.length, 'the mock captions job rewrote a line').toBeGreaterThan(0);
      await episode.recut();
      const before = await episode.board();

      // the same keyed shots again, as an unrelated edit saves them: their older lines go back on the rows
      const { impact } = await episode.approveShots({ shots: listed });
      expect.soft(impactSentence('This approval', impact), 'the sheet names the shot whose line goes back and the stale cut').toBe("This approval will change shot 01's line and make 1 episode cut stale; the current episode stays playable.");
      expect((await episode.cut()).staleAt, 'the cut burns in lines the shots no longer have').not.toBeNull();
      expect(await episode.board(), 'every shot keeps its frames, current').toEqual(before);
      expect(await episode.toDraw(), 'nothing needs a new keyframe').toBe(0);
      const after = new Map((await episode.shots()).map((shot) => [shot.id, shot]));
      for (const shot of rewritten) {
        expect(line(after.get(shot.id)!.content), 'the approved line is back on the row').toBe(line(listed[shot.ordinal - 1]));
        expect(after.get(shot.id)!.updatedAt > shot.updatedAt, 'a row whose line changed records the write').toBe(true);
      }
    } finally {
      await episode.close();
    }
  }, 60_000);
});

describe('a version waiting for review', () => {
  it('keeps its board review offer after an unrelated shot is removed', async () => {
    const episode = await finishedEpisode();
    try {
      const { app, project } = episode;
      const fourth = (await episode.board())[3];
      await episode.run({ kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: fourth.id } });
      const views = async () => shotViews({
        shots: await app.json<ListedShot[]>(`/projects/${project.id}/shots?episode=1`),
        assets: await app.json<Asset[]>(`/projects/${project.id}/assets?episode=1`),
        jobs: [],
      } as unknown as Production);
      const waiting = (await views()).find(({ shot }) => shot.id === fourth.id)!;
      expect({ approved: waiting.keyframeApproved, isNew: waiting.keyframe?.id !== fourth.keyframe }, 'shot 04 has a new keyframe waiting for review').toEqual({ approved: false, isNew: true });

      const shots = ((await episode.approvedList()).content as ShotListInput).shots;
      await episode.approveShots({ shots: shots.filter((_, index) => index !== 2) });
      const after = (await views()).find(({ shot }) => shot.id === fourth.id)!;
      expect({ ordinal: after.shot.ordinal, keyframe: after.keyframe?.id, approved: after.keyframeApproved }, 'shot 04 moved up to 03 and still offers its waiting keyframe for review')
        .toEqual({ ordinal: 3, keyframe: waiting.keyframe!.id, approved: false });
    } finally {
      await episode.close();
    }
  }, 60_000);
});

type GuideRow = {
  name: string;
  edit: (bible: BibleInput) => BibleInput;
  /** listed shots, by position, whose frames the change reaches */
  reached: (cast: string[][]) => number[];
  sentence: (reached: number) => string;
};
const guideRows: GuideRow[] = [
  {
    name: "one character's wardrobe: only the shots that show them, and only current versions",
    edit: (bible) => ({ ...bible, characters: bible.characters.map((c) => (c.slug === 'rival' ? { ...c, wardrobe: 'black raincoat, silver ring' } : c)) }),
    reached: (cast) => cast.flatMap((slugs, index) => (slugs.includes('rival') ? [index + 1] : [])),
    sentence: (n) => `This approval will make 2 documents, 1 character, ${n} shots, 1 cast reference, ${n} keyframes, ${n} clips and 1 episode cut stale; the current episode stays playable.`,
  },
  {
    name: 'the premise: every shot, still only current versions',
    edit: (bible) => ({ ...bible, premise: `${bible.premise} The heir lied about the theft.` }),
    reached: (cast) => cast.map((_, index) => index + 1),
    sentence: (n) => `This approval will make 2 documents, ${n} shots, ${n} keyframes, ${n} clips and 1 episode cut stale; the current episode stays playable.`,
  },
];

describe('a guide change counts only the current work it makes stale', () => {
  it.each(guideRows)('$name', async (row) => {
    const episode = await finishedEpisode();
    try {
      const { app, project } = episode;
      // shot 02 gets a second keyframe and clip, so its first keyframe is history: never counted, still marked
      const second = (await episode.board())[1];
      await episode.run({ kind: 'keyframe', episode: 1, target: { scope: 'shot', shotId: second.id } });
      const redrawn = (await app.json<Asset[]>(`/projects/${project.id}/assets?episode=1&kind=keyframe`)).find((asset) => asset.shotId === second.id && asset.id !== second.keyframe)!;
      await app.json(`/shots/${second.id}/approved-keyframe`, app.send('PATCH', { assetId: redrawn.id }));
      await episode.produce();
      await episode.recut();

      const before = await episode.board();
      const cast = (await episode.shots()).map((shot) => (shot.content as { castSlugs: string[] }).castSlugs);
      const reached = row.reached(cast);
      const guide = (await app.json<Document[]>(`/projects/${project.id}/documents?episode=1&kind=bible`)).find(({ status }) => status === 'approved')!;
      const draft = await app.json<Document>(`/projects/${project.id}/documents`, app.send('POST', { kind: 'bible', content: row.edit(guide.content as BibleInput) }));
      const impact = await app.json<StalenessImpact>(`/projects/${project.id}/impact`, app.send('POST', { documentId: draft.id }));
      expect(impactSentence('This approval', impact), 'the sheet counts the current script and shot list, the reached shots, and their current frames').toBe(row.sentence(reached.length));
      expect(impact.history.assets, "shot 02's first keyframe is history (its first clip went stale with the redraw)").toContain(second.keyframe);

      await app.json(`/documents/${draft.id}/status`, app.send('PATCH', { status: 'approved' }));
      const after = await episode.board();
      expect(after.map(({ stale, clipCurrent }, index) => ({ shot: index + 1, stale, clipCurrent })), 'the write stales exactly the reached shots')
        .toEqual(before.map((_, index) => ({ shot: index + 1, stale: reached.includes(index + 1), clipCurrent: !reached.includes(index + 1) })));
      const staleOf = (id: string | null) => (app.db.prepare('SELECT stale_at FROM assets WHERE id = ?').get(id) as { stale_at: string | null }).stale_at;
      expect(staleOf(second.keyframe), "shot 02's old keyframe is marked with the write").not.toBeNull();
    } finally {
      await episode.close();
    }
  }, 60_000);
});

describe('migration 0015 on a database built by migrations 0001-0014', () => {
  it('gives every listed shot its key and its position, keeps its frames current, and survives restarts', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-shot-key-migration-'));
    cleanup.push(directory);
    const before0015 = path.join(directory, 'migrations-0001-0014');
    fs.mkdirSync(before0015);
    const migrations = path.resolve('src/server/db/migrations');
    for (const file of fs.readdirSync(migrations).filter((entry) => entry.endsWith('.sql') && entry < '0015')) fs.copyFileSync(path.join(migrations, file), path.join(before0015, file));
    const legacy = new Database(path.join(directory, 'db.sqlite'));
    migrate(legacy, before0015);

    // what 732d439 left: shot 03 removed (retired, its frames stale), the approved list numbered 01 02 04 05 06 07, frames fingerprinted with their ordinal
    const at = '2026-12-01T00:00:00.000Z';
    const projectId = randomUUID();
    legacy.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,created_at,updated_at) VALUES (?, 'The Fired Maid', 'A maid returns.', 'mock', 21, ?, ?)").run(projectId, at, at);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at,approved_at) VALUES (?, ?, 'bible', 1, 'approved', ?, ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify(sampleBible), at, at, at);
    const shots = Array.from({ length: 7 }, (_, index) => ({ ...sampleShotList.shots[0], ordinal: index + 1, castSlugs: [], propSlugs: [], action: `action ${index + 1}` }));
    const kept = shots.filter(({ ordinal }) => ordinal !== 3);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at) VALUES (?, ?, 'shot_list', 1, 'draft', ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify({ shots }), at, at);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at,approved_at) VALUES (?, ?, 'shot_list', 2, 'approved', ?, ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify({ shots: kept }), at, at, at);
    // 732d439's shotFingerprint: the parsed shot without its caption fields, ordinal included
    const legacyFingerprint = (shot: unknown) => {
      const visual: Partial<ShotListInput['shots'][number]> = ShotListShot.parse(shot);
      delete visual.dialogue;
      delete visual.subtitle;
      return createHash('sha256').update(JSON.stringify(visual)).digest('hex');
    };
    const rows = shots.map((shot) => {
      const row = { id: randomUUID(), keyframe: randomUUID(), clip: randomUUID(), shot, retired: shot.ordinal === 3 };
      legacy.prepare('INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,approved_keyframe_asset_id,approved_clip_asset_id,created_at,updated_at,retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, projectId, shot.ordinal, shot.durationSeconds, JSON.stringify(shot), row.keyframe, row.clip, at, at, row.retired ? at : null);
      const asset = legacy.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,local_path,mime_type,cost_usd_micros,metadata_json,created_at,stale_at) VALUES (?, ?, ?, ?, 1, 'mock', ?, ?, 0, ?, ?, ?)");
      asset.run(row.keyframe, projectId, row.id, 'keyframe', `${row.keyframe}.png`, 'image/png', JSON.stringify({ referenceAssetIds: [], shotFingerprint: legacyFingerprint(shot) }), at, row.retired ? at : null);
      asset.run(row.clip, projectId, row.id, 'clip', `${row.clip}.mp4`, 'video/mp4', JSON.stringify({ sourceAssetId: row.keyframe, shotFingerprint: legacyFingerprint(shot) }), at, row.retired ? at : null);
      return row;
    });
    // the bundled sample as 732d439 imported it: shot rows without a shot list
    const sampleId = randomUUID();
    legacy.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,created_at,updated_at,is_sample) VALUES (?, 'The Last Voicemail', 'A voicemail.', 'mock', 45, ?, ?, 1)").run(sampleId, at, at);
    const sampleRows = Array.from({ length: 3 }, (_, index) => ({ id: randomUUID(), clip: randomUUID(), ordinal: index + 1 }));
    for (const row of sampleRows) {
      legacy.prepare("INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,approved_clip_asset_id,created_at,updated_at) VALUES (?, ?, ?, 5, ?, ?, ?, ?)")
        .run(row.id, sampleId, row.ordinal, JSON.stringify({ ordinal: row.ordinal, action: `sample ${row.ordinal}` }), row.clip, at, at);
      legacy.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'clip', 1, 'mock', 'sample.mp4', 'video/mp4', 0, '{}', ?)").run(row.clip, sampleId, row.id, at);
    }
    // a damaged approved list must not stop startup
    const damagedId = randomUUID();
    legacy.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,created_at,updated_at) VALUES (?, 'Damaged', 'A damaged list.', 'mock', 21, ?, ?)").run(damagedId, at, at);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at,approved_at) VALUES (?, ?, 'shot_list', 1, 'approved', ?, ?, ?, ?)").run(randomUUID(), damagedId, '{"shots": [', at, at, at);
    legacy.close();

    let app = await start(directory);
    try {
      expect(app.db.prepare('SELECT content_json FROM documents WHERE project_id = ?').get(damagedId), 'the damaged list is left as it was').toEqual({ content_json: '{"shots": [' });
      const listedRows = rows.filter(({ retired }) => !retired);
      const board = async () => (await app.json<ListedShot[]>(`/projects/${projectId}/shots?episode=1`)).map((shot) => ({
        id: shot.id, ordinal: shot.ordinal, keyframe: shot.approvedKeyframeAssetId, clip: shot.approvedClipAssetId, clipCurrent: shot.clipCurrent, stale: shot.staleAt !== null,
      }));
      const migrated = listedRows.map((row, index) => ({ id: row.id, ordinal: index + 1, keyframe: row.keyframe, clip: row.clip, clipCurrent: true, stale: false }));
      expect(await board(), 'the listed shots are numbered 01..06 and keep their current frames').toEqual(migrated);
      const approved = (await app.json<Document[]>(`/projects/${projectId}/documents?episode=1&kind=shot_list`)).find(({ status }) => status === 'approved')!;
      expect((approved.content as ShotListInput).shots.map(({ shotKey, ordinal, action }) => ({ shotKey, ordinal, action })), 'the approved list names each row by its key, at its position')
        .toEqual(listedRows.map((row, index) => ({ shotKey: row.id, ordinal: index + 1, action: row.shot.action })));
      const sampleKeys = () => app.db.prepare('SELECT id, shot_key, ordinal, approved_clip_asset_id FROM shots WHERE project_id = ? ORDER BY ordinal').all(sampleId);
      expect(sampleKeys(), 'the sample keeps its rows and clips, keyed by their ids').toEqual(sampleRows.map((row) => ({ id: row.id, shot_key: row.id, ordinal: row.ordinal, approved_clip_asset_id: row.clip })));

      // restart: the migration does not run twice, and nothing moves
      await app.close();
      app = await start(directory);
      expect(await board(), 'a restart keeps the migrated board').toEqual(migrated);
      expect((app.db.prepare("SELECT count(*) AS count FROM schema_migrations WHERE version LIKE '0015%'").get() as { count: number }).count).toBe(1);

      // the first edit after the upgrade: a shot inserted after shot 02 is the only one without frames
      const draft = await app.json<Document>(`/projects/${projectId}/documents`, app.send('POST', { kind: 'shot_list', episodeId: approved.episodeId, content: { shots: typed(addShotAfter((approved.content as ShotListInput).shots, 1), 2, NEW) } }));
      await app.json(`/documents/${draft.id}/status`, app.send('PATCH', { status: 'approved' }));
      const edited = await board();
      expect(edited.filter((_, index) => index !== 2), 'every migrated shot keeps its row and current frames, one position later after the insert')
        .toEqual(migrated.map((shot, index) => ({ ...shot, ordinal: index < 2 ? index + 1 : index + 2 })));
      expect({ keyframe: edited[2].keyframe, clipCurrent: edited[2].clipCurrent }).toEqual({ keyframe: null, clipCurrent: false });
      await app.close();
      app = await start(directory);
      expect(await board(), 'and a restart after the edit keeps it').toEqual(edited);
    } finally {
      await app.close();
    }
  }, 30_000);
});

describe('migration 0016 on a database built by migrations 0001-0015', () => {
  it('rewords "Continues from shot NN." as the previous shot, so a renumber cannot point it at itself, and keeps the frames current', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-continuity-migration-'));
    cleanup.push(directory);
    const before0016 = path.join(directory, 'migrations-0001-0015');
    fs.mkdirSync(before0016);
    const migrations = path.resolve('src/server/db/migrations');
    for (const file of fs.readdirSync(migrations).filter((entry) => entry.endsWith('.sql') && entry < '0016')) fs.copyFileSync(path.join(migrations, file), path.join(before0016, file));
    const legacy = new Database(path.join(directory, 'db.sqlite'));
    migrate(legacy, before0016);

    // the Fired Maid after "Add after shot 04" and then "remove shot 01": the added shot is 05 and reads "Continues from shot 05."
    const at = '2026-12-01T00:00:00.000Z';
    const projectId = randomUUID();
    legacy.prepare("INSERT INTO projects (id,title,logline,provider_mode,target_seconds,created_at,updated_at) VALUES (?, 'The Fired Maid', 'A maid returns.', 'mock', 21, ?, ?)").run(projectId, at, at);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at,approved_at) VALUES (?, ?, 'bible', 1, 'approved', ?, ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify(sampleBible), at, at, at);
    const notes = ['rain', 'Same dress as shot 2.', 'rain', 'rain', 'Continues from shot 05.', 'Continues from shot 05.'];
    const ids = notes.map(() => randomUUID());
    const shots = notes.map((continuityNotes, index) => ({ ...sampleShotList.shots[0], ordinal: index + 1, shotKey: ids[index], castSlugs: [], propSlugs: [], action: `action ${index + 1}`, continuityNotes }));
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at) VALUES (?, ?, 'shot_list', 1, 'stale', ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify({ shots }), at, at);
    legacy.prepare("INSERT INTO documents (id,project_id,kind,version,status,content_json,created_at,updated_at,approved_at) VALUES (?, ?, 'shot_list', 2, 'approved', ?, ?, ?, ?)").run(randomUUID(), projectId, JSON.stringify({ shots }), at, at, at);
    // c45c1cc's shotFingerprint: without captions, ordinal, and key
    const fingerprint = (shot: unknown) => {
      const visual: Partial<ShotListInput['shots'][number]> = ShotListShot.parse(shot);
      delete visual.dialogue; delete visual.subtitle; delete visual.ordinal; delete visual.shotKey;
      return createHash('sha256').update(JSON.stringify(visual)).digest('hex');
    };
    for (const [index, shot] of shots.entries()) {
      const keyframe = randomUUID(); const clip = randomUUID();
      legacy.prepare('INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,approved_keyframe_asset_id,approved_clip_asset_id,created_at,updated_at,shot_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ids[index], projectId, shot.ordinal, shot.durationSeconds, JSON.stringify(shot), keyframe, clip, at, at, ids[index]);
      const asset = legacy.prepare("INSERT INTO assets (id,project_id,shot_id,kind,version,provider,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, ?, 1, 'mock', ?, ?, 0, ?, ?)");
      asset.run(keyframe, projectId, ids[index], 'keyframe', `${keyframe}.png`, 'image/png', JSON.stringify({ referenceAssetIds: [], shotFingerprint: fingerprint(shot) }), at);
      asset.run(clip, projectId, ids[index], 'clip', `${clip}.mp4`, 'video/mp4', JSON.stringify({ sourceAssetId: keyframe, shotFingerprint: fingerprint(shot) }), at);
    }
    legacy.close();

    const app = await start(directory);
    try {
      const expected = ['rain', 'Same dress as shot 2.', 'rain', 'rain', 'Continues from the previous shot.', 'Continues from the previous shot.'];
      const listed = await app.json<ListedShot[]>(`/projects/${projectId}/shots?episode=1`);
      expect(listed.map((shot) => (shot.content as Shots[number]).continuityNotes), 'the shot rows the prompt is built from name no number').toEqual(expected);
      expect(listed.map(({ clipCurrent, staleAt }) => ({ clipCurrent, stale: staleAt !== null })), 'every frame stays current').toEqual(shots.map(() => ({ clipCurrent: true, stale: false })));
      const versions = await app.json<Document[]>(`/projects/${projectId}/documents?episode=1&kind=shot_list`);
      expect(versions.map((version) => (version.content as ShotListInput).shots.map(({ continuityNotes }) => continuityNotes)), 'every version reads the same, so compare shows no change').toEqual([expected, expected]);
    } finally {
      await app.close();
    }
  }, 30_000);
});
