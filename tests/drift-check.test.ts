import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { submit, status, result, config } = vi.hoisted(() => ({ submit: vi.fn(), status: vi.fn(), result: vi.fn(), config: vi.fn() }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('@fal-ai/client', () => ({ fal: { config, queue: { submit, status, result } } }));

import { clipCheckOutdated, laterFingerprint, type DriftCheck, type ShotListShot } from '../src/shared/schema';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { createAssetRepository, createDocumentRepository, createProjectRepository } from '../src/server/db/repositories';
import { ensureAttempts, JobRegistry, JobWorker, getJob, recoverStaleJobs, mediaCallKey, requestCancellation } from '../src/server/jobs';
import { enqueuePipelinePlan, planPipelineAction, registerPipelineHandler } from '../src/server/pipeline/orchestrator';
import type { PipelineAction } from '../src/shared/actions';
import { DRIFT_CHECK_REJECTED, DriftCheckOutput, driftCheckShotData, earlyCandidates, judgeDriftCheck, wardrobeFindings, WardrobeCheckOutput, type DriftCheckSubjects } from '../src/server/pipeline/drift-check';
import { approveCharacterAsset, approveShotAsset, isAssetSourceCurrent, setDocumentStatus } from '../src/server/pipeline/staleness';
import { enqueueGeneration, estimateGeneration } from '../src/server/generation/enqueue';
import { getProjectSpend } from '../src/server/spend';
import { resetFalClientForTests } from '../src/server/providers/fal/client';
import { CLIP_CHECK_SYSTEM_PROMPT, END_KEYFRAME_CHECK_SYSTEM_PROMPT, FalVisionProvider, KEYFRAME_CHECK_SYSTEM_PROMPT, WARDROBE_CHECK_SYSTEM_PROMPT } from '../src/server/providers/fal/vision';
import { MockProvider } from '../src/server/providers/mock';
import { ProviderTerminalError, type GenerationProvider, type GenerationRequest } from '../src/server/providers/types';

type Recorded = { case: string; verdict: string; shot: ShotListShot; subjects: DriftCheckSubjects; output: string; usage: { cost: number; completion_tokens: number } };
const recorded = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'drift-check', 'recorded.json'), 'utf8')) as Recorded[];
const strip = vi.fn(async () => Buffer.from('strip'));
const still = vi.fn(async () => Buffer.from('still'));
const ends = vi.fn(async (): Promise<[Buffer, Buffer]> => [Buffer.from('first'), Buffer.from('last')]);

const roots: string[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];
beforeEach(() => { vi.clearAllMocks(); resetFalClientForTests(); process.env.FAL_KEY = 'test'; });
afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

/**
 * fal replies with one recorded router result for every check, and with `wardrobe` for every wardrobe call; `__lead__` in
 * the wardrobe output stands for the slug of the first person the call sent.
 */
function falReplies(data: Record<string, unknown>, wardrobe?: { output: string; usage: Record<string, number> }) {
  let lead = '';
  submit.mockImplementation(async (_endpoint: string, { input }: { input: { system_prompt: string; prompt: string } }) => {
    if (input.system_prompt !== WARDROBE_CHECK_SYSTEM_PROMPT) return { request_id: 'check-1' };
    lead = (JSON.parse(/People \(data\): (.*)/.exec(input.prompt)![1]) as Array<{ slug: string }>)[0].slug;
    return { request_id: 'wardrobe-1' };
  });
  status.mockResolvedValue({ status: 'COMPLETED' });
  result.mockImplementation(async (_endpoint: string, { requestId }: { requestId: string }) => ({
    requestId, data: requestId === 'wardrobe-1' && wardrobe ? { ...wardrobe, output: wardrobe.output.replaceAll('__lead__', lead) } : data,
  }));
}

/** Paid media comes from the mock renderer under the fal name; checks go through the real vision adapter and a stubbed fal client. */
function paidClips(options: { afterClip?: () => void; afterMedia?: (request: GenerationRequest) => void; beforeClip?: (request: GenerationRequest) => void; onMedia?: (request: GenerationRequest) => void; rejects?: (request: GenerationRequest) => boolean } = {}): GenerationProvider {
  const mock = new MockProvider();
  const vision = new FalVisionProvider(strip, still, ends);
  const isCheck = (request: GenerationRequest) => request.kind === 'clipCheck' || request.kind === 'keyframeCheck' || request.kind === 'wardrobeCheck';
  return {
    name: 'fal',
    estimate: (request) => isCheck(request) ? vision.estimate(request) : { usdMicros: 100_000, model: 'test-clip', operation: request.kind, repair: false },
    submit: async (request, reservation) => {
      if (isCheck(request)) return vision.submit(request, reservation);
      if (request.kind === 'clip') options.beforeClip?.(request);
      options.onMedia?.(request);
      return { ...await mock.submit(request, reservation), provider: 'fal' };
    },
    poll: (submitted) => isCheck(submitted.request) ? vision.poll(submitted) : mock.poll(submitted),
    async collect(submitted, state) {
      if (isCheck(submitted.request)) return vision.collect(submitted, state);
      if (options.rejects?.(submitted.request)) throw new ProviderTerminalError('Rejected by the provider’s content check.', false, 'content_rejected');
      const clip = await mock.collect(submitted, state);
      if (submitted.kind === 'clip') options.afterClip?.();
      options.afterMedia?.(submitted.request);
      return clip;
    },
  };
}

function setup(providerMode: 'mock' | 'fal', fal?: GenerationProvider) {
  const root = path.join(os.tmpdir(), `clip-check-${crypto.randomUUID()}`);
  roots.push(root);
  const db = openDatabase(path.join(root, 'db.sqlite'));
  databases.push(db);
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A detective meets her double at midnight.', providerMode: 'mock', targetSeconds: 12 });
  const storage = createAssetStorage(db, path.join(root, 'assets'));
  const pipeline = { providers: { mock: new MockProvider(), ...(fal ? { fal } : {}) }, storage };
  const registry = new JobRegistry();
  registerPipelineHandler(registry, pipeline);
  return { db, project, storage, pipeline, providerMode, worker: new JobWorker(db, registry) };
}
type Context = ReturnType<typeof setup>;

function enqueue(context: Context, action: Exclude<PipelineAction, 'assembly'>, itemIds?: string[]) {
  const plan = planPipelineAction(context.db, context.pipeline, context.project.id, action, action === 'bible' || action === 'character-references' ? undefined : 1, itemIds)!;
  return enqueuePipelinePlan(context.db, context.project.id, action, plan, itemIds ? 'explicit' : 'default');
}

/** A wardrobe answer for every reference sent: nothing changes. */
const CLEAN_WARDROBE = '{"cast":[{"slug":"__lead__","garment":"coat","start":"navy","end":"navy","color":"same","silhouette":"same","hair":"same","note":""}]}';
const COAT_TURNS_GRAY = '{"cast":[{"slug":"__lead__","garment":"Coat","start":"slate blue","end":"gray","color":"differs","silhouette":"same","hair":"same","note":"coat is gray in frame B"}]}';

/** The bible characters in a shot's cast, in cast order. */
function castOf(context: Context, shotId: string) {
  const shot = JSON.parse((context.db.prepare('SELECT content_json FROM shots WHERE id = ?').get(shotId) as { content_json: string }).content_json) as ShotListShot;
  const bible = createDocumentRepository(context.db).list(context.project.id, null, 'bible').at(-1)!.content as { characters: Array<{ slug: string; name: string }> };
  return shot.castSlugs.map((slug) => bible.characters.find((item) => item.slug === slug)!);
}

/** A free preview through the approved cast references; returns shot 1. */
async function readyForKeyframes(context: Context) {
  const { db, project } = context;
  const latest = (kind: 'bible' | 'script' | 'shot_list') => createDocumentRepository(db).list(project.id, project.latestEpisode.id, kind).at(-1)!;
  for (const [action, kind] of [['bible', 'bible'], ['script', 'script'], ['shot-list', 'shot_list']] as const) {
    enqueue(context, action);
    expect(await context.worker.runOnce()).toBe(true);
    setDocumentStatus(db, latest(kind).id, 'approved');
  }
  enqueue(context, 'character-references');
  expect(await context.worker.runOnce()).toBe(true);
  for (const asset of createAssetRepository(db).list(project.id, null, 'character_ref')) approveCharacterAsset(db, asset.characterId!, asset.id);
  return (db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 1').get(project.id) as { id: string }).id;
}

const useConfiguredProvider = (context: Context) =>
  context.db.prepare('UPDATE projects SET provider_mode = ? WHERE id = ?').run(context.providerMode, context.project.id);

/**
 * A free preview through the approved keyframe of shot 1; the project then switches to its configured provider. With
 * `cast` shot 1 keeps its one cast member, whose approved reference its clip's wardrobe call reads; without it the shot has no cast.
 */
async function readyForClips(context: Context, { cast = false } = {}) {
  const { db, project } = context;
  const shot = { id: await readyForKeyframes(context) };
  if (!cast) db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.castSlugs', json('[]')) WHERE id = ?").run(shot.id);
  enqueue(context, 'keyframes', [shot.id]);
  expect(await context.worker.runOnce()).toBe(true);
  const keyframe = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe')[0];
  approveShotAsset(db, shot.id, keyframe.id, 'keyframe');
  useConfiguredProvider(context);
  return shot.id;
}

/** Shots 1 and 2, each with the lead in its cast and an approved keyframe from a free preview; the project then switches to its configured provider. */
async function readyForTwoClips(context: Context) {
  const { db, project } = context;
  await readyForKeyframes(context);
  const ids = (db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 2').all(project.id) as Array<{ id: string }>).map(({ id }) => id);
  const [lead] = castOf(context, ids[0]);
  for (const id of ids) db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.castSlugs', json(?), '$.propSlugs', json('[]')) WHERE id = ?").run(JSON.stringify([lead.slug]), id);
  enqueue(context, 'keyframes', ids);
  expect(await context.worker.runOnce()).toBe(true);
  for (const keyframe of createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe')) approveShotAsset(db, keyframe.shotId!, keyframe.id, 'keyframe');
  useConfiguredProvider(context);
  return ids;
}

/** Every attempt of the job for the given item keys, in key order. */
const attemptsOf = (context: Context, jobId: string, itemKeys: string[]) => context.db.prepare(`SELECT item_key AS itemKey, attempt, state FROM generation_attempts
  WHERE job_id = ? AND item_key IN (${itemKeys.map(() => '?').join()}) ORDER BY item_key, attempt`).all(jobId, ...itemKeys) as Array<{ itemKey: string; attempt: number; state: string }>;

async function runClip(context: Context, shotId: string) {
  const job = enqueue(context, 'clips', [shotId]);
  expect(await context.worker.runOnce()).toBe(true);
  const clip = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip').at(-1);
  const ledger = context.db.prepare('SELECT state, operation, kind, estimated_usd_micros AS estimated, actual_usd_micros AS actual FROM spend_entries WHERE job_id = ? ORDER BY created_at')
    .all(job.id) as Array<{ state: string; operation: string; kind: string; estimated: number; actual: number | null }>;
  return { job: getJob(context.db, job.id)!, clip, ledger };
}

describe('clip check verdicts', () => {
  it.each(recorded.map((item) => [item.case, item] as const))('maps the recorded %s output to its app verdict', async (_, item) => {
    falReplies({ output: item.output, usage: item.usage });
    const vision = new FalVisionProvider(strip);
    const request = { kind: 'clipCheck', input: { shot: item.shot, subjects: item.subjects, keyframe: { assetId: 'key', localPath: 'key.png' }, clip: { assetId: 'clip', localPath: 'clip.mp4' } } } as const;
    const submitted = await vision.submit(request, { reservationId: 'r' });
    const collected = await vision.collect(submitted, await vision.poll(submitted));

    expect(submit).toHaveBeenCalledExactlyOnceWith('openrouter/router/vision', { input: expect.objectContaining({
      model: 'google/gemini-3.8-flash', reasoning: true, system_prompt: CLIP_CHECK_SYSTEM_PROMPT,
      image_urls: [`data:image/jpeg;base64,${Buffer.from('strip').toString('base64')}`],
      prompt: expect.stringMatching(/^Written shot \(data\):\n\{"action":/),
    }) });
    expect(collected).toMatchObject({ kind: 'clipCheck', actualUsdMicros: Math.ceil(item.usage.cost * 1_000_000) });
    if (collected.kind !== 'clipCheck') throw new Error('expected a clip check');
    const judged = judgeDriftCheck('clip', collected.check, item.shot, item.subjects);
    expect(judged.verdict).toBe(item.verdict);
    if (item.case === 'b3') {
      expect(judged.findings).toContainEqual({ kind: 'unexpected', source: 'keyframe', text: 'A broom is in the keyframe. The shot does not name it.' });
    }
    if (item.case === 'a1') expect(judged.findings[0]).toEqual({ kind: 'unexpected', source: 'clip', text: 'A walking person appears in the middle of the clip. This shot has no people.' });
  });
});

describe('end position in the check request', () => {
  const sent = async (kind: 'clipCheck' | 'keyframeCheck', endState?: string) => {
    submit.mockClear();
    falReplies({ output: recorded[0].output, usage: recorded[0].usage });
    const shot = { ...recorded[0].shot, ...(endState ? { endState } : {}) };
    const input = { shot, subjects: recorded[0].subjects, keyframe: { assetId: 'key', localPath: 'key.png' } };
    await new FalVisionProvider(strip, still).submit(kind === 'clipCheck'
      ? { kind, input: { ...input, clip: { assetId: 'clip', localPath: 'clip.mp4' } } }
      : { kind, input }, { reservationId: 'r' });
    const prompt = (submit.mock.calls[0][1] as { input: { prompt: string } }).input.prompt;
    return JSON.parse(prompt.replace(/^Written shot \(data\):\n/, '')) as Record<string, unknown>;
  };

  it('gives the clip check the end position only when the shot sets one, and never the keyframe check', async () => {
    expect(await sent('clipCheck', 'The ferry ends clear of the gate.')).toMatchObject({ endState: 'The ferry ends clear of the gate.' });
    expect(await sent('clipCheck'), 'no end position').not.toHaveProperty('endState');
    expect(await sent('keyframeCheck', 'The ferry ends clear of the gate.'), 'a keyframe shows the start').not.toHaveProperty('endState');
  });
});

describe('checks stored before partly stopped being a finding', () => {
  it('reads an old partly review as the current judge reads it, and keeps unclear and differs checks', () => {
    const { db, project } = setup('fal');
    const assets = createAssetRepository(db);
    const stored = (check: Omit<DriftCheck, 'state' | 'checkedAt'>) => {
      const asset = assets.insertNext({ projectId: project.id, kind: 'keyframe', provider: 'fal', mime: 'image/png' }, crypto.randomUUID(), (version) => `keyframe-${version}.png`);
      assets.setDriftCheck(asset.id, { state: 'done', checkedAt: '2026-12-30T00:00:00.000Z', model: 'google/gemini-3.8-flash', ...check });
      return asset.id;
    };
    const action = (source: 'clip' | 'keyframe', text: string) => ({ verdict: 'review' as const, findings: [{ kind: 'action' as const, source, text }] });
    const partlyClip = stored(action('clip', 'Part of the written action is not visible.'));
    const partlyKeyframe = stored(action('keyframe', 'Not set up in the keyframe: the toggle thrown.'));
    const unclear = stored(action('clip', 'The action is not clear in these frames.'));
    const differs = stored({ verdict: 'differs', findings: [{ kind: 'cast', source: 'clip', text: 'Aya looks different.' }, { kind: 'action', source: 'clip', text: 'Not visible: the toggle thrown.' }] });
    db.prepare('DELETE FROM schema_migrations WHERE version = ?').run('0019_drift_check_partly.sql');
    migrate(db);

    const shot = recorded[0].shot;
    const current = judgeDriftCheck('clip', DriftCheckOutput.parse({ action: { verdict: 'partly', missing: 'the toggle thrown' } }), { ...shot, castSlugs: [], propSlugs: [] });
    expect(current).toEqual({ verdict: 'matches', findings: [] });
    for (const id of [partlyClip, partlyKeyframe]) expect(assets.get(id)!.driftCheck, 'a partly action is no finding under the current judge').toMatchObject(current);
    expect(assets.get(unclear)!.driftCheck).toMatchObject(action('clip', 'The action is not clear in these frames.'));
    expect(assets.get(differs)!.driftCheck).toMatchObject({ verdict: 'differs' });
  });
});

describe('action outcomes', () => {
  const shot = { ...recorded[0].shot, castSlugs: [], propSlugs: [] };
  const judge = (subject: 'clip' | 'keyframe', verdict: string, missing = '') => judgeDriftCheck(subject, DriftCheckOutput.parse({ action: { verdict, missing } }), shot);

  it('flags wrong staging and a missing step, and lets a minor variation pass', () => {
    expect(judge('clip', 'staging_wrong', 'the whole bell floats, not the clapper')).toEqual({ verdict: 'differs', findings: [{ kind: 'action', source: 'clip', text: 'Wrong place or direction: the whole bell floats, not the clapper.' }] });
    expect(judge('clip', 'step_missing', 'the toggle thrown')).toEqual({ verdict: 'differs', findings: [{ kind: 'action', source: 'clip', text: 'The result shows, but not the step: the toggle thrown.' }] });
    expect(judge('keyframe', 'staging_wrong')).toEqual({ verdict: 'differs', findings: [{ kind: 'action', source: 'keyframe', text: 'The keyframe stages the action in the wrong place.' }] });
    expect(judge('clip', 'minor_variation', 'a smaller thrust')).toEqual({ verdict: 'matches', findings: [] });
    expect(judge('clip', 'unclear', 'anything')).toEqual({ verdict: 'review', findings: [{ kind: 'action', source: 'clip', text: 'The action is not clear in these frames.' }] });
  });

  it('flags a change a later shot makes that already shows, with the asset it starts in', () => {
    const early = (subject: 'clip' | 'keyframe', first: string) => judgeDriftCheck(subject, DriftCheckOutput.parse({ action: { verdict: 'shown' }, early: [{ what: 'lit lantern', first }] }), shot);
    expect(early('clip', 'middle')).toEqual({ verdict: 'differs', findings: [{ kind: 'prop', source: 'clip', text: 'A lit lantern shows in the middle of the clip. A later shot makes this happen.' }] });
    expect(early('clip', 'keyframe').findings[0]).toMatchObject({ source: 'keyframe' });
  });

  it('reads a raw output from the old schema, where partly was no finding', () => {
    expect(judge('clip', 'partly', 'the toggle thrown')).toEqual({ verdict: 'matches', findings: [] });
  });
});

describe('the look a check judges a subject by', () => {
  // the kite of a paid episode: its spool and its tail of bows come after the first 160 characters. Cut there, the check
  // called the kite's own spool "not named by the shot" on four keyframes and its bows a change of design.
  const kite = { slug: 'red_kite', name: 'Red Diamond Kite', description: 'The hero kite.',
    neutralAppearance: 'A traditional diamond-shaped kite made of crimson ripstop nylon stretched over a light bamboo spar cross-frame, measuring sixty centimeters tall. A five-meter segmented tail of five white cotton ribbon bows trails from the bottom point, tethered to a cylindrical turned-pine string spool wrapped with eighty meters of bleached braided twine.' };
  const sota = { slug: 'sota', name: 'Sota Morino', role: 'Cautious younger brother', description: 'An earnest 8-year-old boy.',
    wardrobe: 'Faded forest-green fleece pullover hoodie featuring an embroidered white cresting-wave badge on the left chest, tan corduroy trousers, and navy sneakers with beige soles.',
    identityRules: ['Forest-green hoodie with embroidered white wave patch on left chest', 'Rounded dark eyes with thick straight black bangs falling just above the brows', 'Always grips the wooden spool with both gloveless hands'] };
  const shot: ShotListShot = { ...recorded[0].shot, action: 'Sota grips the spool.', castSlugs: ['sota'], propSlugs: ['red_kite'], propStates: [] };

  it('names every part of a prop and the whole wardrobe of a cast member', () => {
    for (const subject of ['keyframe', 'clip'] as const) {
      const sent = driftCheckShotData(shot, { characters: [sota], props: [kite] }, subject);
      expect(sent.props[0].look).toContain('ribbon bows');
      expect(sent.props[0].look).toContain('string spool');
      expect(sent.cast[0].look).toContain('navy sneakers');
    }
  });
});

describe('a light source the shot writes as dark', () => {
  // shot 2 of a paid harbor episode: an edit put out the candle flame, the lantern paper still glowed from inside,
  // and the keyframe check called it a match
  const lantern = { slug: 'paper-lantern', name: 'Festival Paper Lantern', description: 'The ceremonial floating lantern.' };
  const subjects: DriftCheckSubjects = { characters: [], props: [lantern] };
  const shotWith = (state: string, endState?: string): ShotListShot => ({ ...recorded[0].shot, castSlugs: [], propSlugs: ['paper-lantern'],
    propStates: [{ slug: 'paper-lantern', state, ...(endState ? { endState } : {}) }] });
  const UNLIT = 'six-sided crimson paper lantern with central unlit tallow candle on cedar raft';
  const GLOW = /"unlit": true[^]*glow through paper[^]*"wrong_state"/;

  it('asks the judge about every light of a prop written dark, and of no prop written lit or with no light', () => {
    expect(driftCheckShotData(shotWith(UNLIT), subjects, 'keyframe').props[0]).toMatchObject({ unlit: true });
    for (const state of ['the lantern is not yet lit', 'the desk lamp is switched off', 'the lantern stays dark on the raft']) {
      expect(driftCheckShotData(shotWith(state), subjects, 'keyframe').props[0], state).toMatchObject({ unlit: true });
    }
    for (const state of ['six-sided crimson paper lantern glowing warmly from its lit candle', 'an unlit candle inside a glowing lantern', 'resting on the cedar raft', 'dark crimson paper on a cedar raft']) {
      expect(driftCheckShotData(shotWith(state), subjects, 'keyframe').props[0], state).not.toHaveProperty('unlit');
    }
    // dark at the opening, lit at the close: the start keyframe is asked, the end frame is not, nor the clip that spans both
    const lights = shotWith(UNLIT, 'the candle is lit and the paper glows');
    expect(driftCheckShotData(lights, subjects, 'keyframe').props[0]).toMatchObject({ unlit: true });
    expect(driftCheckShotData(lights, subjects, 'end_keyframe').props[0]).not.toHaveProperty('unlit');
    expect(driftCheckShotData(lights, subjects, 'clip').props[0]).not.toHaveProperty('unlit');
    expect(driftCheckShotData(shotWith(UNLIT), subjects, 'clip').props[0]).toMatchObject({ unlit: true });
    for (const prompt of [KEYFRAME_CHECK_SYSTEM_PROMPT, END_KEYFRAME_CHECK_SYSTEM_PROMPT, CLIP_CHECK_SYSTEM_PROMPT]) expect(prompt).toMatch(GLOW);
  });

  it('flags "is off" only for a light source, and not a dimming lamp or a dark place', () => {
    for (const state of ['the lid is off', 'the door is off its hinges', 'the lamp dims', 'hangs in the darkened hallway', 'an unlit candle in a glowing lantern']) {
      expect(driftCheckShotData(shotWith(state), subjects, 'keyframe').props[0], state).not.toHaveProperty('unlit');
    }
    expect(driftCheckShotData(shotWith('the lamp is off'), subjects, 'keyframe').props[0]).toMatchObject({ unlit: true });
  });

  it('asks a clip about no light of a prop its action lights, and the keyframe still is', () => {
    const lit = { ...shotWith(UNLIT), action: 'Mio lights the lantern.' };
    expect(driftCheckShotData(lit, subjects, 'clip').props[0]).not.toHaveProperty('unlit');
    expect(driftCheckShotData(lit, subjects, 'keyframe').props[0]).toMatchObject({ unlit: true });
  });

  it('keeps the light the judge saw in a dark prop finding, and keeps a lit prop finding as before', () => {
    const output = DriftCheckOutput.parse({ action: { verdict: 'shown' }, props: [{ slug: 'paper-lantern', verdict: 'wrong_state', note: 'paper glows warmly from inside' }] });
    expect(judgeDriftCheck('keyframe', output, shotWith(UNLIT), subjects)).toEqual({ verdict: 'differs', findings: [{ kind: 'prop', source: 'keyframe',
      text: `Festival Paper Lantern: the shot says ${UNLIT} at the start (paper glows warmly from inside).` }] });
    expect(judgeDriftCheck('keyframe', output, shotWith('glowing warmly from its lit candle'), subjects).findings[0].text)
      .toBe('Festival Paper Lantern: the shot says glowing warmly from its lit candle at the start.');
  });
});

describe('later actions a check looks for early', () => {
  const shot: ShotListShot = { ...recorded[0].shot, action: 'Mio climbs the tower stairs.', continuityNotes: 'Same coat.', castSlugs: [], propSlugs: [], propStates: [] };
  const subjects: DriftCheckSubjects = { characters: [{ slug: 'mio', name: 'Mio', role: 'keeper', description: 'x', wardrobe: 'coat', identityRules: [] }], props: [] };
  const sent = (written: ShotListShot, later: string[]) => driftCheckShotData(written, subjects, 'keyframe', later).later;

  it('leaves out a state that recurs: lit in shot 1, put out in shot 3, lit again in shot 6', () => {
    // shot 2 shows the lamp lit, which is right: shot 3 puts it out before shot 6 lights it again
    const later = ['Mio switches the lamp off and the room goes dark.', 'Mio waits at the window.', 'Mio winds the clock.', 'Mio lights the lamp again.'];
    expect(sent(shot, later)).toEqual(later.slice(0, 3));
    expect(earlyCandidates(shot, later, subjects)).toEqual(later.slice(0, 3));
  });

  it('leaves out a state that the written shot names in its action, continuity notes, or a prop state', () => {
    const later = ['The lantern ignites into gold light.'];
    expect(sent({ ...shot, action: 'Mio climbs past the glowing lantern.' }, later)).toBeUndefined();
    expect(sent({ ...shot, continuityNotes: 'The lantern is lit.' }, later)).toBeUndefined();
    expect(sent({ ...shot, propStates: [{ slug: 'lantern', state: 'lantern glowing gold' }] }, later)).toBeUndefined();
  });

  it('keeps a change no earlier action undoes, a negated or opposite state, and an undo of another object', () => {
    const later = ['Mio opens the hatch.', 'The lantern ignites into gold light.'];
    expect(sent(shot, later)).toEqual(later);
    expect(sent({ ...shot, continuityNotes: 'The lantern is dark and unlit; no lit lamp is visible.' }, later), 'the h3 shot 2 notes: unlit, and lit only after no').toEqual(later);
    expect(sent(shot, ['Mio switches the radio off.', ...later]), 'a radio going off does not undo the lantern').toEqual(['Mio switches the radio off.', ...later]);
    expect(sent(shot, ['Mio closes the hatch.', 'Mio opens the hatch.']), 'a hatch shut first is not open early').toEqual(['Mio closes the hatch.']);
  });

  // each row: what the written shot says, the later actions, and the later actions a check must still look for
  it.each([
    ['a dim light is no lit lantern (h3)', { continuityNotes: 'The lantern is dark. Dim light from the stairwell.' }, ['The giant lantern ignites.'], ['The giant lantern ignites.']],
    ['a shared place word is no shared object', { action: 'Mio opens the tower door.' }, ['Mio opens the hatch at the tower top.'], ['Mio opens the hatch at the tower top.']],
    ['a radio going off does not undo a lamp in the same tower', {}, ['The tower radio switches off.', 'The tower lamp lights.'], ['The tower radio switches off.', 'The tower lamp lights.']],
    ['a lamp lit only after the shot', { action: 'Before the lamp is lit, Mio climbs the stairs.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp that will be lit later', { continuityNotes: 'The lamp will be lit later.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp lit only at the end of a wait', { action: 'Mio waits by the lamp until it lights.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp no longer lit', { continuityNotes: 'The lamp is no longer lit.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['an unlit lamp', { continuityNotes: 'The lamp is unlit.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp not yet lit', { continuityNotes: 'The lamp is not yet lit.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp the shot names lit', { continuityNotes: 'The lamp is lit up.' }, ['The lamp lights.'], []],
    ['a relight after the lamp goes dark', {}, ['The lamp goes dark.', 'The lamp lights again.'], ['The lamp goes dark.']],
    ['a relight after the lamp dims', {}, ['The lamp dims.', 'The lamp lights again.'], ['The lamp dims.']],
    ['a relight after the lamp flickers out', {}, ['The lamp flickers out.', 'The lamp lights again.'], ['The lamp flickers out.']],
    // a state word before a noun names the state of that noun, not of the verb after it
    ['a glowing lantern that hangs', { action: 'The glowing lantern hangs above Mio.' }, ['The lantern ignites.'], []],
    ['a lit lamp that hangs', { action: 'A lit lamp hangs by the door.' }, ['The lamp lights.'], []],
    ['a lit lantern held up', { action: 'Mio holds the lit lantern up high.' }, ['The lantern ignites.'], []],
    ['an open door that creaks', { action: 'The open door creaks.' }, ['Mio opens the door.'], []],
    ['a broken vase on the floor', { action: 'The broken vase lies on the floor.' }, ['The vase breaks.'], []],
    ['a pronoun names the nearest earlier noun', { action: 'Mio reaches the lamp and it lights.' }, ['The lamp lights.'], []],
    ['a pronoun with no earlier noun names the shot object', { action: 'It lights.' }, ['The lamp lights.'], []],
    ['the bare noun light names no lit state', { continuityNotes: "The lantern's light is faint." }, ['The lantern ignites.'], ['The lantern ignites.']],
    ['a lamp that will be lit, read as the lamp', { continuityNotes: 'The lamp will be lit.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['a lamp not lit yet', { continuityNotes: 'The lamp is not lit yet.' }, ['The lamp lights.'], ['The lamp lights.']],
    // a helper verb ending in s names no object: "was" is not cut to "wa", "has" to "ha"
    ['a lamp that was lit', { continuityNotes: 'The lamp was lit.' }, ['The lamp lights.'], []],
    ['a lamp that has been lit', { continuityNotes: 'The lamp has been lit.' }, ['The lamp lights.'], []],
    // a state set off by commas, with no subject of its own, names the noun before it in the sentence
    ['an appositive state names the noun before it', { action: 'The lantern, glowing, hangs by the door.' }, ['The lantern ignites.'], []],
    ['an appositive state names only the noun before it', { action: 'The lantern, glowing, hangs by the door.' }, ['The lamp lights.'], ['The lamp lights.']],
    ['one verb with two objects names both', { action: 'Mio opens the door and the window.' }, ['The window opens.'], []],
    ['a second verb after and is no second object', { action: 'Mio opens the door and walks out.' }, ['The walk opens.'], ['The walk opens.']],
    // the shot ends in the state: a prop's end state names it as much as its opening state does
    ['a prop end state names the state the shot ends in', { propStates: [{ slug: 'paper-lantern', state: 'unlit', endState: 'lit, the candle burns' }] as ShotListShot['propStates'] }, ['Shiori lights the lantern.'], []],
  ] as const)('%s', (_, written, later, kept) => {
    expect(earlyCandidates({ ...shot, ...written }, later, subjects)).toEqual(kept);
  });
});

describe('outdated clip checks', () => {
  const check: DriftCheck = { state: 'done', verdict: 'matches', findings: [], checkedAt: '2026-12-30T00:00:00.000Z' };
  it('judges a check with no stored later fingerprint on its end position only', () => {
    expect(clipCheckOutdated(check, { shot: {}, later: ['The lamp lights.'], castReferenceIds: [] })).toBe(false);
    expect(clipCheckOutdated({ ...check, laterFingerprint: laterFingerprint([]) }, { shot: {}, later: ['The lamp lights.'], castReferenceIds: [] })).toBe(true);
    expect(clipCheckOutdated(check, { shot: { endState: 'Mio at the door.' }, later: [], castReferenceIds: [] })).toBe(true);
  });

  it('judges a wardrobe call on the references it compared, and one stored before they were recorded without them', () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const compared: DriftCheck = { ...check, wardrobe: { state: 'done', costUsdMicros: 1, referenceAssetIds: [a] } };
    expect(clipCheckOutdated(compared, { shot: {}, later: [], castReferenceIds: [a] })).toBe(false);
    expect(clipCheckOutdated(compared, { shot: {}, later: [], castReferenceIds: [b] }), 'a newly approved reference').toBe(true);
    expect(clipCheckOutdated(compared, { shot: {}, later: [], castReferenceIds: [] }), 'a reference no longer current').toBe(true);
    expect(clipCheckOutdated({ ...check, wardrobe: { state: 'done', costUsdMicros: 1 } }, { shot: {}, later: [], castReferenceIds: [b] })).toBe(false);
  });
});

describe('wardrobe findings', () => {
  const subjects: DriftCheckSubjects = { characters: [{ slug: 'elena', name: 'Elena' } as DriftCheckSubjects['characters'][number]], props: [] };
  const references = [{ slug: 'elena' }];
  const answer = (item: Partial<WardrobeCheckOutput['cast'][number]>) => WardrobeCheckOutput.parse({ cast: [{ slug: 'elena', garment: 'coat', start: '', end: '', color: 'same', silhouette: 'same', hair: 'same', note: '', ...item }] });
  const texts = (output: WardrobeCheckOutput) => wardrobeFindings(output, references, subjects).map(({ text }) => text);

  it('makes no finding for a part the model could not see', () => {
    expect(texts(answer({ color: 'hidden', silhouette: 'hidden', hair: 'hidden' }))).toEqual([]);
  });

  it('makes no finding for a person who is not in the shot references', () => {
    expect(texts({ cast: [{ ...answer({ color: 'differs', hair: 'differs' }).cast[0], slug: 'stranger' }] })).toEqual([]);
  });

  it.each([
    ['dark blue coat', "Elena's coat changes color by the end of the clip."],
    ['Light-Gray Hoodie', "Elena's hoodie changes color by the end of the clip."],
    ['navy', "Elena's clothing changes color by the end of the clip."],
    ['not visible', "Elena's clothing changes color by the end of the clip."],
    ['none', "Elena's clothing changes color by the end of the clip."],
    ['glowing cloak, hidden', "Elena's cloak changes color by the end of the clip."],
    ['faded jeans', "Elena's jeans change color by the end of the clip."],
    ['red dress', "Elena's dress changes color by the end of the clip."],
    ['jacket over shirt', "Elena's jacket changes color by the end of the clip."],
    ['coat, scarf', "Elena's coat changes color by the end of the clip."],
    ['white dress shirt', "Elena's shirt changes color by the end of the clip."],
    ['gray suit jacket over a sweater', "Elena's jacket changes color by the end of the clip."],
    ['striped t-shirt', "Elena's shirt changes color by the end of the clip."],
    ['black tank top', "Elena's top changes color by the end of the clip."],
    ['white sneakers', "Elena's sneakers change color by the end of the clip."],
    ['leather shoes', "Elena's shoes change color by the end of the clip."],
    ['brown boots', "Elena's boots change color by the end of the clip."],
    ['ankle socks', "Elena's socks change color by the end of the clip."],
    ['gray sweatpants', "Elena's sweatpants change color by the end of the clip."],
    ['black tights', "Elena's tights change color by the end of the clip."],
  ])('names only the garment noun of %j, never a color or a visibility word', (garment, text) => {
    expect(texts(answer({ garment, color: 'differs' }))).toEqual([text]);
  });

  it.each([
    ['shape', { silhouette: 'differs' }, ["Elena's clothing changes shape by the end of the clip."]],
    ['hair', { hair: 'differs' }, ["Elena's hair changes by the end of the clip."]],
    ['color, shape, and hair', { color: 'differs', silhouette: 'differs', hair: 'differs' },
      ["Elena's coat changes color by the end of the clip.", "Elena's clothing changes shape by the end of the clip.", "Elena's hair changes by the end of the clip."]],
  ] as const)('says a %s change in its own words', (_, differs, expected) => {
    expect(texts(answer(differs))).toEqual(expected);
  });
});

describe('paid eval script', () => {
  it('prices a run at the measured cost per check, with a default cap that covers every fixture reserve', () => {
    const script = path.join(import.meta.dirname, '..', 'scripts', 'drift-check-eval.ts');
    const run = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 30_000 });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('26 checks at about $0.0084 each (about $0.2184)');
    const cap = Number(/default cap is \$(\d+\.\d+)/.exec(run.stderr)?.[1]);
    const fixtures = path.join(import.meta.dirname, 'fixtures', 'drift-check', 'eval');
    const cases = JSON.parse(fs.readFileSync(path.join(fixtures, 'cases.json'), 'utf8')) as Array<{ id: string; subject: 'clip' | 'keyframe'; image: string; shot: ShotListShot; subjects: DriftCheckSubjects; later?: string[] }>;
    expect(cases).toHaveLength(26);
    const vision = new FalVisionProvider(strip, still);
    const reserves = cases.reduce((sum, item) => {
      const base = { shot: item.shot, subjects: item.subjects, ...(item.later ? { later: item.later } : {}), keyframe: { assetId: item.id, localPath: item.image } };
      const request = item.subject === 'clip' ? { kind: 'clipCheck' as const, input: { ...base, clip: { assetId: item.id, localPath: item.image } } } : { kind: 'keyframeCheck' as const, input: base };
      return sum + vision.estimate(request).usdMicros;
    }, 0);
    expect(Math.round(cap * 1_000_000), 'the default cap stops no fixture run on a new ledger').toBeGreaterThanOrEqual(reserves - 100);
  }, 30_000);
});

describe('automatic clip check', () => {
  it('prices a clip of a shot with no cast as two calls: the clip and its check', async () => {
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const estimate = estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'clip', target: { scope: 'shot', shotId }, episode: 1 })!;
    expect(estimate).toMatchObject({ calls: 2, perCallUsdMicros: [100_000, expect.any(Number)] });
    // modeled maximum: sent bytes, framing, the strip image bound, and 3,000 completion tokens
    expect(estimate.perCallUsdMicros[1]).toBeGreaterThan(27_500);
    expect(estimate.perCallUsdMicros[1]).toBeLessThan(33_500);
  });

  it('prices a clip with cast, and its on-demand check, with the wardrobe call from its real prompt and images', async () => {
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const clip = estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'clip', target: { scope: 'shot', shotId }, episode: 1 })!;
    expect(clip).toMatchObject({ calls: 3, perCallUsdMicros: [100_000, expect.any(Number), expect.any(Number)] });
    // three 432x768 stills (one reference, the first and the last frame) at the per-image bound, and 3,000 completion tokens
    const wardrobe = clip.perCallUsdMicros[2];
    expect(wardrobe).toBeGreaterThan(3 * 1_800 * 1.5 + 3_000 * 7.5);
    expect(wardrobe).toBeLessThan(36_000);
    expect(clip.maxReservationUsdMicros).toBe(clip.perCallUsdMicros.reduce((sum, call) => sum + call, 0));

    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: CLEAN_WARDROBE, usage: { cost: 0.0091, completion_tokens: 700 } });
    await runClip(context, shotId);
    const sent = submit.mock.calls.find(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT)![1] as { input: { prompt: string; image_urls: string[] } };
    const vision = new FalVisionProvider(strip, still, ends);
    const people = JSON.parse(/People \(data\): (.*)/.exec(sent.input.prompt)![1]) as Array<{ slug: string }>;
    expect(sent.input.image_urls).toHaveLength(people.length + 2);
    // the reserve is the estimate of the request sent
    const shot = JSON.parse((context.db.prepare('SELECT content_json FROM shots WHERE id = ?').get(shotId) as { content_json: string }).content_json) as ShotListShot;
    const subjects = { characters: (createDocumentRepository(context.db).list(context.project.id, null, 'bible').at(-1)!.content as { characters: DriftCheckSubjects['characters'] }).characters.filter(({ slug }) => shot.castSlugs.includes(slug)), props: [] };
    const planned = vision.estimate({ kind: 'wardrobeCheck', input: { shot, subjects, references: people.map(({ slug }) => ({ slug, assetId: 'x', localPath: 'x' })), clip: { assetId: 'x', localPath: 'x' } } });
    expect(planned.usdMicros).toBe(wardrobe);

    const recheck = () => estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'clip_check', target: { scope: 'shot', shotId }, episode: 1 })!;
    context.db.prepare('UPDATE assets SET drift_check_json = NULL WHERE kind = ?').run('clip');
    expect(recheck()).toMatchObject({ calls: 2, perCallUsdMicros: [expect.any(Number), wardrobe] });
  });

  it('flags clothing that changes color by the end of the clip, settles both calls as the clip check, and leaves the clip approvable', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: COAT_TURNS_GRAY, usage: { cost: 0.0102, completion_tokens: 820 } });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect([job.progressCurrent, job.progressTotal]).toEqual([1, 1]);
    const lead = castOf(context, shotId)[0];
    expect(clip?.driftCheck).toMatchObject({
      state: 'done', verdict: 'differs', costUsdMicros: Math.ceil(recorded[0].usage.cost * 1_000_000) + 10_200,
      wardrobe: { state: 'done', model: 'google/gemini-3.8-flash', costUsdMicros: 10_200 },
    });
    expect(clip?.driftCheck?.findings).toContainEqual({ kind: 'cast', source: 'clip', text: `${lead.name}'s coat changes color by the end of the clip.` });
    // both calls are reserved and settled at their usage under the clip check
    const settled = ledger.filter(({ state, operation }) => state === 'settled' && operation === 'clipCheck').map(({ actual }) => actual);
    expect(settled).toEqual([Math.ceil(recorded[0].usage.cost * 1_000_000), 10_200]);
    expect(ledger.filter(({ state, operation }) => state === 'reserved' && operation === 'clipCheck')).toHaveLength(2);
    // the wardrobe call keeps its own kind, so the review counts it apart from the drift checks
    expect(ledger.filter(({ state, operation }) => state === 'settled' && operation === 'clipCheck').map(({ kind }) => kind)).toEqual(['clipCheck', 'wardrobeCheck']);
    const wardrobeCall = submit.mock.calls.find(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT)![1] as { input: { model: string; reasoning: boolean; system_prompt: string; prompt: string } };
    expect(wardrobeCall.input).toMatchObject({ model: 'google/gemini-3.8-flash', reasoning: true });
    expect(`${wardrobeCall.input.system_prompt} ${wardrobeCall.input.prompt}`, 'no rule says light changes clothing color').not.toMatch(/\blight|shadow|tint/i);
    // advice only: the clip is approved as any other
    expect(() => approveShotAsset(context.db, shotId, clip!.id, 'clip')).not.toThrow();
  });

  it.each([
    { label: 'malformed', data: { output: '{"cast":[{"slug":"x","color":"maybe"}]}', usage: { cost: 0.0058, completion_tokens: 400 } }, reason: /The wardrobe check returned output that the app could not read/, cost: 5_800 },
    { label: 'empty', data: { output: '{"cast":[]}', usage: { cost: 0.0049, completion_tokens: 300 } }, reason: /could not read/, cost: 4_900 },
  ])('saves a $label wardrobe answer as a failed wardrobe part and keeps the clip check, the clip and the job', async ({ data, reason, cost }) => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, data);
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect(clip?.driftCheck).toMatchObject({ state: 'done', verdict: recorded[0].verdict, wardrobe: { state: 'failed', reason: expect.stringMatching(reason), costUsdMicros: cost } });
    expect(clip?.driftCheck?.findings?.some(({ text }) => /changes (color|shape)|hair changes/.test(text))).toBe(false);
    expect(ledger).toContainEqual(expect.objectContaining({ state: 'settled', operation: 'clipCheck', actual: cost }));
    expect(ledger.filter(({ state }) => state === 'reserved' || state === 'submitted').length, 'no call is retried').toBe(ledger.filter(({ state }) => state === 'settled').length * 2);
  });

  it('sends no wardrobe call for a shot with no cast', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: COAT_TURNS_GRAY, usage: { cost: 0.0102, completion_tokens: 820 } });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status).toBe('complete');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(clip?.driftCheck).toMatchObject({ state: 'done', verdict: recorded[0].verdict });
    expect(clip?.driftCheck).not.toHaveProperty('wardrobe');
    expect(ledger.filter(({ operation }) => operation === 'clipCheck').map(({ state }) => state)).toEqual(['reserved', 'submitted', 'settled']);
  });

  it.each([
    { label: 'malformed', data: { output: '{"observed":"x","action":{"verdict":"maybe"}}', usage: { cost: 0.0062, completion_tokens: 400 } } },
    { label: 'refused', data: null },
  ])('releases the wardrobe call of a $label clip check as soon as the check fails, unsent and unsettled', async ({ data }) => {
    if (data) falReplies(data);
    else {
      submit.mockResolvedValue({ request_id: 'check-1' });
      status.mockResolvedValue({ status: 'COMPLETED' });
      result.mockRejectedValue(Object.assign(new Error('unprocessable'), { status: 422, body: { detail: [{ type: 'content_policy_violation' }] } }));
    }
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { job, clip } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect(clip?.driftCheck).toMatchObject({ state: 'failed' });
    expect(clip?.driftCheck).not.toHaveProperty('wardrobe');
    expect(submit, 'only the clip check is sent').toHaveBeenCalledTimes(1);
    expect(submit.mock.calls.some(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT)).toBe(false);
    const wardrobe = context.db.prepare(`SELECT s.state, s.reason, s.actual_usd_micros AS actual FROM spend_entries s JOIN generation_attempts a ON a.reservation_id = s.reservation_id
      WHERE a.job_id = ? AND a.item_key = ? ORDER BY s.created_at`).all(job.id, `shot:${shotId}:clip:wardrobe:check`) as Array<{ state: string; reason: string | null; actual: number | null }>;
    // released by the failed check, not held until the job ends
    expect(wardrobe).toEqual([{ state: 'released', reason: 'the clip check did not complete', actual: null }]);
  });

  it('sends no wardrobe call for a cast member whose reference is not current', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: CLEAN_WARDROBE, usage: { cost: 0.0091, completion_tokens: 700 } });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { clip } = await runClip(context, shotId);
    expect(submit.mock.calls.filter(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT)).toHaveLength(1);

    // the clip stays current while the reference is stale: only the reference is left out of the on-demand check
    context.db.prepare("UPDATE assets SET stale_at = ? WHERE kind = 'character_ref'").run(new Date().toISOString());
    context.db.prepare("UPDATE assets SET drift_check_json = NULL WHERE id = ?").run(clip!.id);
    submit.mockClear();
    submit.mockResolvedValue({ request_id: 'check-2' });
    result.mockResolvedValue({ requestId: 'check-2', data: { output: recorded[0].output, usage: recorded[0].usage } });
    const plan = planPipelineAction(context.db, context.pipeline, context.project.id, 'clip-checks', 1, [shotId])!;
    expect(plan.estimates, 'priced without a wardrobe call').toHaveLength(1);
    const check = enqueue(context, 'clip-checks', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, check.id)?.status, JSON.stringify(getJob(context.db, check.id)?.error)).toBe('complete');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls.some(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT)).toBe(false);
    expect(createAssetRepository(context.db).get(clip!.id)?.driftCheck).toMatchObject({ state: 'done' });
  });

  it('records the references a wardrobe call compared, and offers the check again once one is no longer current', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: CLEAN_WARDROBE, usage: { cost: 0.0091, completion_tokens: 700 } });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { clip } = await runClip(context, shotId);
    const lead = context.db.prepare('SELECT approved_asset_id AS id FROM characters WHERE project_id = ? AND slug = ?').get(context.project.id, castOf(context, shotId)[0].slug) as { id: string };
    expect(clip?.driftCheck?.wardrobe).toMatchObject({ state: 'done', referenceAssetIds: [lead.id] });
    const planCheck = () => planPipelineAction(context.db, context.pipeline, context.project.id, 'clip-checks', 1, [shotId]);
    expect(planCheck, 'a check of the current references is not offered again').toThrow(/already checked/);

    context.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), lead.id);
    expect(planCheck, 'a check of a reference no longer current is offered again').not.toThrow();
  });

  it.each([
    { label: 'malformed', data: { output: '{"observed":"x","action":{"verdict":"maybe"}}', usage: { cost: 0.0062, completion_tokens: 400 } }, reason: /could not read/ },
    { label: 'truncated', data: { output: '{"observed":"Emi', finish_reason: 'length', usage: { cost: 0.0171, completion_tokens: 3000 } }, reason: /cut off/ },
    // a content-check refusal does not confirm billing: it settles at the reservation
    { label: 'refused', data: null, reason: /content check/ },
  ])('saves a $label check as failed at its settled cost and keeps the clip and job green', async ({ data, reason }) => {
    if (data) falReplies(data);
    else {
      submit.mockResolvedValue({ request_id: 'check-1' });
      status.mockResolvedValue({ status: 'COMPLETED' });
      result.mockRejectedValue(Object.assign(new Error('unprocessable'), { status: 422, body: { detail: [{ type: 'content_policy_violation' }] } }));
    }
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect((job.result as { savedItemIds: string[] }).savedItemIds).toContain(`shot:${shotId}:clip`);
    const reserve = ledger.find(({ state, operation }) => state === 'reserved' && operation === 'clipCheck')!.estimated;
    const cost = data ? Math.ceil(data.usage.cost * 1_000_000) : reserve;
    expect(clip?.driftCheck).toMatchObject({ state: 'failed', reason: expect.stringMatching(reason), costUsdMicros: cost });
    expect(ledger).toContainEqual(expect.objectContaining({ state: 'settled', operation: 'clipCheck', actual: cost }));
    const clips = getProjectSpend(context.db, context.project.id).buckets.filter(({ stage }) => stage === 'clips');
    expect(clips.reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0)).toBe(cost);
  });

  it('ends a check that fal answers with an error as failed, settled at its usage, and completes the job', async () => {
    falReplies({ error: 'upstream model error', usage: { cost: 0.0042, completion_tokens: 300 } });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect(job.nextAttemptAt).toBeNull();
    expect([job.progressCurrent, job.progressTotal]).toEqual([1, 1]);
    expect(clip?.driftCheck).toMatchObject({ state: 'failed', costUsdMicros: 4_200 });
    expect(ledger).toContainEqual(expect.objectContaining({ state: 'settled', operation: 'clipCheck', actual: 4_200 }));
    expect(result).toHaveBeenCalledTimes(1);
  });

  it('backs off when the check result cannot be read yet', async () => {
    submit.mockResolvedValue({ request_id: 'check-1' });
    status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockRejectedValue(new TypeError('fetch failed'));
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const { job, clip } = await runClip(context, shotId);

    expect(job.status).toBe('recovering');
    expect(job.nextAttemptAt).not.toBeNull();
    expect(Date.parse(job.nextAttemptAt!)).toBeGreaterThan(Date.now());
    expect(clip?.driftCheck).toBeNull();
    expect(job.progressCurrent).toBe(1);
  });

  it('runs a check once when the worker stopped after the clip settled and before the check was sent', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    // The database as a crash leaves it: the clip saved, its check reserved, the job still running.
    const root = path.dirname(context.db.name);
    const crashed = path.join(root, 'crashed.sqlite');
    const pathFor = context.storage.pathForTrustedAsset;
    vi.spyOn(context.storage, 'pathForTrustedAsset').mockImplementation((id) => {
      if (!fs.existsSync(crashed) && createAssetRepository(context.db).get(id)?.kind === 'clip') fs.writeFileSync(crashed, context.db.serialize());
      return pathFor(id);
    });
    const { job } = await runClip(context, shotId);
    expect(fs.existsSync(crashed)).toBe(true);

    const db = openDatabase(crashed);
    databases.push(db);
    const checkLedger = () => db.prepare("SELECT state FROM spend_entries WHERE job_id = ? AND operation = 'clipCheck' ORDER BY rowid").all(job.id).map((row) => (row as { state: string }).state);
    expect(getJob(db, job.id)?.status).toBe('running');
    expect(checkLedger()).toEqual(['reserved']);
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: new MockProvider(), fal: paidClips() }, storage: createAssetStorage(db, path.join(root, 'assets')) });
    recoverStaleJobs(db, new Date(Date.now() + 1_000));
    expect(checkLedger()).toEqual(['reserved', 'released']);
    submit.mockClear();
    expect(await new JobWorker(db, registry).runOnce()).toBe(true);

    expect(getJob(db, job.id)?.status).toBe('complete');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(checkLedger()).toEqual(['reserved', 'released', 'reserved', 'submitted', 'settled']);
    const clips = createAssetRepository(db).list(context.project.id, context.project.latestEpisode.id, 'clip');
    expect(clips).toHaveLength(1);
    expect(clips[0].driftCheck).toMatchObject({ state: 'done', verdict: recorded[0].verdict, costUsdMicros: Math.ceil(recorded[0].usage.cost * 1_000_000) });
  });

  it('releases the check reservation when the job is cancelled after the clip settles', async () => {
    let jobId = '';
    const context = setup('fal', paidClips({ afterClip: () => requestCancellation(context.db, jobId) }));
    const shotId = await readyForClips(context);
    jobId = enqueue(context, 'clips', [shotId]).id;
    expect(await context.worker.runOnce()).toBe(true);

    expect(submit).not.toHaveBeenCalled();
    expect(getJob(context.db, jobId)?.status).toBe('cancelled');
    const check = context.db.prepare("SELECT state FROM spend_entries WHERE job_id = ? AND operation = 'clipCheck' ORDER BY created_at").all(jobId);
    expect(check).toEqual([{ state: 'reserved' }, { state: 'released' }]);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip')[0].driftCheck).toBeNull();
  });

  it('offers a clip check again, never on its own, once the end position it judged is edited', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const setEndState = (endState: string) => context.db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.endState', ?) WHERE id = ?").run(endState, shotId);
    setEndState('Emi stands at the door.');
    const { clip } = await runClip(context, shotId);
    expect(clip?.driftCheck).toMatchObject({ state: 'done', endState: 'Emi stands at the door.' });
    const planCheck = () => planPipelineAction(context.db, context.pipeline, context.project.id, 'clip-checks', 1, [shotId]);
    expect(planCheck, 'a check of the current end position is not offered again').toThrow(/already checked/);

    setEndState('Emi sits on the stairs.');
    const checks = () => context.db.prepare("SELECT COUNT(*) AS n FROM spend_entries WHERE operation = 'clipCheck' AND state = 'settled'").get() as { n: number };
    expect(checks().n, 'the edit runs no check by itself').toBe(1);
    expect(planCheck, 'a check of the old end position is offered again').not.toThrow();
    submit.mockResolvedValue({ request_id: 'check-2' });
    result.mockResolvedValue({ requestId: 'check-2', data: { output: recorded[0].output, usage: recorded[0].usage } });
    enqueue(context, 'clip-checks', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    expect(checks().n).toBe(2);
    expect(createAssetRepository(context.db).get(clip!.id)?.driftCheck).toMatchObject({ state: 'done', endState: 'Emi sits on the stairs.' });
  });

  it('sends the later shots to the clip check and the on-demand check, and offers the check again once a later action is edited', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context);
    const later = () => (context.db.prepare('SELECT content_json FROM shots WHERE project_id = ? AND ordinal > 1 ORDER BY ordinal').all(context.project.id) as Array<{ content_json: string }>)
      .map((row) => (JSON.parse(row.content_json) as ShotListShot).action);
    const sentLater = (call: number) => JSON.parse((submit.mock.calls[call][1] as { input: { prompt: string } }).input.prompt.replace(/^Written shot \(data\):\n/, '')).later;
    const { clip } = await runClip(context, shotId);
    expect(later().length).toBeGreaterThan(0);
    expect(sentLater(0), 'the automatic clip check reads the later shots').toEqual(later());
    const judged = later();
    const planCheck = () => planPipelineAction(context.db, context.pipeline, context.project.id, 'clip-checks', 1, [shotId]);
    expect(planCheck, 'a check of the current later shots is not offered again').toThrow(/already checked/);

    context.db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.action', ?) WHERE project_id = ? AND ordinal = 2").run('Emi waves from the far end of the pier.', context.project.id);
    const checks = () => context.db.prepare("SELECT COUNT(*) AS n FROM spend_entries WHERE operation = 'clipCheck' AND state = 'settled'").get() as { n: number };
    expect(checks().n, 'the edit runs no check by itself').toBe(1);
    expect(planCheck, 'a check of the old later shots is offered again').not.toThrow();
    expect(createAssetRepository(context.db).get(clip!.id)?.driftCheck).toMatchObject({ state: 'done', laterFingerprint: laterFingerprint(judged) });
    submit.mockResolvedValue({ request_id: 'check-2' });
    result.mockResolvedValue({ requestId: 'check-2', data: { output: recorded[0].output, usage: recorded[0].usage } });
    enqueue(context, 'clip-checks', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    expect(checks().n).toBe(2);
    expect(later()).toContain('Emi waves from the far end of the pier.');
    expect(sentLater(1), 'the on-demand check reads the edited later shots').toEqual(later());
    expect(createAssetRepository(context.db).get(clip!.id)?.driftCheck).toMatchObject({ state: 'done', laterFingerprint: laterFingerprint(later()) });
  });

  it('skips a queued clip and sends nothing once a cast member it was planned with has another approved reference', async () => {
    const clips: GenerationRequest[] = [];
    const context = setup('fal', paidClips({ beforeClip: (request) => clips.push(request) }));
    const { db, project } = context;
    const shotId = await readyForClips(context, { cast: true });
    const job = enqueue(context, 'clips', [shotId]);

    // A new approved reference for the lead after the clip was queued. The keyframe is pointed at it as well, so the
    // keyframe stays current and only the rule on the cast references the wardrobe call was priced with sees the swap.
    const lead = db.prepare('SELECT id, approved_asset_id AS assetId FROM characters WHERE project_id = ? AND slug = ?').get(project.id, castOf(context, shotId)[0].slug) as { id: string; assetId: string };
    const columns = (db.prepare('PRAGMA table_info(assets)').all() as Array<{ name: string }>).map(({ name }) => name).filter((name) => name !== 'id' && name !== 'version');
    const fresh = crypto.randomUUID();
    db.prepare(`INSERT INTO assets (id, version, ${columns.join()}) SELECT ?, version + 100, ${columns.join()} FROM assets WHERE id = ?`).run(fresh, lead.assetId);
    db.prepare('UPDATE characters SET approved_asset_id = ? WHERE id = ?').run(fresh, lead.id);
    const keyframe = db.prepare('SELECT approved_keyframe_asset_id AS id FROM shots WHERE id = ?').get(shotId) as { id: string };
    db.prepare("UPDATE assets SET metadata_json = json_set(metadata_json, '$.referenceAssetIds', json(?)) WHERE id = ?").run(JSON.stringify([fresh]), keyframe.id);
    expect(isAssetSourceCurrent(db, keyframe.id), 'the keyframe is still current').toBe(true);

    expect(await context.worker.runOnce()).toBe(true);
    expect(clips, 'no clip is sent').toEqual([]);
    expect(submit, 'no check is sent').not.toHaveBeenCalled();
    expect(db.prepare('SELECT COUNT(*) AS n FROM generation_attempts WHERE job_id = ?').get(job.id), 'nothing is reserved').toEqual({ n: 0 });
    expect(createAssetRepository(db).list(project.id, project.latestEpisode.id, 'clip')).toEqual([]);
  });

  it('a clip that fails releases its own check and wardrobe call at once, and keeps the reservations of the next shot', async () => {
    falReplies({ output: recorded[0].output, usage: recorded[0].usage }, { output: CLEAN_WARDROBE, usage: { cost: 0.0091, completion_tokens: 700 } });
    let jobId = '';
    const snapshots: Array<ReturnType<typeof attemptsOf>> = [];
    let keys: string[] = [];
    let clipsSent = 0;
    const context = setup('fal', paidClips({
      // the second clip records the attempts as it is sent
      beforeClip: () => { if (++clipsSent > 1) snapshots.push(attemptsOf(context, jobId, keys)); },
    }));
    const shots = await readyForTwoClips(context);
    // the first clip is paid for but cannot be saved
    vi.spyOn(context.storage, 'put').mockRejectedValueOnce(new Error('disk full'));
    const plan = planPipelineAction(context.db, context.pipeline, context.project.id, 'clips', 1, shots)!;
    // primary clips first, then each clip's check and wardrobe call in shot order
    expect(plan.estimates).toHaveLength(6);
    jobId = enqueuePipelinePlan(context.db, context.project.id, 'clips', plan, 'explicit').id;
    const [first, second] = shots.map((id) => ({ clip: `shot:${id}:clip`, check: `shot:${id}:clip:check`, wardrobe: mediaCallKey('clips', id, 'wardrobe') }));
    keys = [first.check, first.wardrobe, second.clip, second.check, second.wardrobe];
    // the second shot's calls are already reserved when the first clip fails, as after an earlier pass
    ensureAttempts(context.db, jobId, 'fal', [
      { itemKey: second.clip, estimate: plan.estimates[1] }, { itemKey: second.check, estimate: plan.estimates[4] }, { itemKey: second.wardrobe, estimate: plan.estimates[5] },
    ]);

    expect(await context.worker.runOnce()).toBe(true);
    // right after the first clip fails, before the second clip is sent
    expect(snapshots).toEqual([[
      { itemKey: first.check, attempt: 1, state: 'released' },
      { itemKey: first.wardrobe, attempt: 1, state: 'released' },
      { itemKey: second.clip, attempt: 1, state: 'submitting' },
      { itemKey: second.check, attempt: 1, state: 'reserved' },
      { itemKey: second.wardrobe, attempt: 1, state: 'reserved' },
    ].sort((a, b) => a.itemKey.localeCompare(b.itemKey))]);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip').map(({ shotId }) => shotId)).toEqual([shots[1]]);
  });

  it('a clip check that fails releases its own wardrobe call and keeps the reservations of the next shot', async () => {
    const context = setup('fal', paidClips());
    const shots = await readyForTwoClips(context);
    const lead = castOf(context, shots[0])[0].slug;
    const [first, second] = shots.map((id) => ({ check: `shot:${id}:clip:check`, wardrobe: mediaCallKey('clips', id, 'wardrobe') }));
    const keys = [first.check, first.wardrobe, second.check, second.wardrobe];
    let jobId = '';
    let failing = '';
    const snapshots: Array<ReturnType<typeof attemptsOf>> = [];
    // every call gets its own request id; the second call of the on-demand job records the attempts as it is sent
    submit.mockImplementation(async (_endpoint: string, { input }: { input: { system_prompt: string } }) => {
      const id = `${input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT ? 'wardrobe' : 'check'}-${submit.mock.calls.length}`;
      if (jobId && !failing) failing = id;
      else if (jobId) snapshots.push(attemptsOf(context, jobId, keys));
      return { request_id: id };
    });
    status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockImplementation(async (_endpoint: string, { requestId }: { requestId: string }) => ({ requestId, data: requestId === failing
      ? { output: '{"observed":"x","action":{"verdict":"maybe"}}', usage: { cost: 0.0062, completion_tokens: 400 } }
      : requestId.startsWith('wardrobe') ? { output: CLEAN_WARDROBE.replace('__lead__', lead), usage: { cost: 0.0091, completion_tokens: 700 } }
      : { output: recorded[0].output, usage: recorded[0].usage } }));
    const clipJob = enqueue(context, 'clips', shots);
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, clipJob.id)?.status, JSON.stringify(getJob(context.db, clipJob.id)?.error)).toBe('complete');
    context.db.prepare("UPDATE assets SET drift_check_json = NULL WHERE kind = 'clip'").run();

    const plan = planPipelineAction(context.db, context.pipeline, context.project.id, 'clip-checks', 1, shots)!;
    // both checks first, then the wardrobe calls in shot order
    expect(plan.estimates).toHaveLength(4);
    jobId = enqueuePipelinePlan(context.db, context.project.id, 'clip-checks', plan, 'explicit').id;
    // the second shot's calls are already reserved when the first check fails, as after an earlier pass
    ensureAttempts(context.db, jobId, 'fal', [{ itemKey: second.check, estimate: plan.estimates[1] }, { itemKey: second.wardrobe, estimate: plan.estimates[3] }]);

    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, jobId)?.status, JSON.stringify(getJob(context.db, jobId)?.error)).toBe('complete');
    // right after the first check fails (its output cannot be read), as the second check is sent
    expect(snapshots[0]).toEqual([
      { itemKey: first.check, attempt: 1, state: 'settled' },
      { itemKey: first.wardrobe, attempt: 1, state: 'released' },
      { itemKey: second.check, attempt: 1, state: 'submitting' },
      { itemKey: second.wardrobe, attempt: 1, state: 'reserved' },
    ].sort((a, b) => a.itemKey.localeCompare(b.itemKey)));
    const checked = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip');
    expect(checked.find(({ shotId }) => shotId === shots[0])?.driftCheck).toMatchObject({ state: 'failed' });
    expect(checked.find(({ shotId }) => shotId === shots[1])?.driftCheck).toMatchObject({ state: 'done', wardrobe: { state: 'done' } });
  });

  it('marks free preview clips skipped without a check call', async () => {
    const context = setup('mock');
    const shotId = await readyForClips(context);
    const { job, clip, ledger } = await runClip(context, shotId);

    expect(job.status).toBe('complete');
    expect(clip?.driftCheck).toMatchObject({ state: 'skipped', reason: 'free preview clips are not checked', costUsdMicros: 0 });
    expect(submit).not.toHaveBeenCalled();
    expect(ledger.map(({ operation }) => operation)).not.toContain('clipCheck');
  });
});

describe('wardrobe call that does not return findings', () => {
  const checkData = { output: recorded[0].output, usage: recorded[0].usage };
  /** The clip check answers; the wardrobe call's result is what `wardrobe` returns or throws. */
  function wardrobeResult(wardrobe: () => Promise<unknown>, onCheck?: () => void) {
    falReplies(checkData);
    result.mockImplementation(async (_endpoint: string, { requestId }: { requestId: string }) => {
      if (requestId === 'wardrobe-1') return wardrobe();
      onCheck?.();
      return { requestId, data: checkData };
    });
  }
  /** The attempt and ledger rows of the wardrobe call of shot `shotId` in job `jobId`. */
  const wardrobeCall = (context: Context, jobId: string, shotId: string) => {
    const itemKey = `shot:${shotId}:clip:wardrobe:check`;
    const attempt = context.db.prepare('SELECT state FROM generation_attempts WHERE job_id = ? AND item_key = ? ORDER BY attempt DESC LIMIT 1').get(jobId, itemKey) as { state: string };
    const ledger = context.db.prepare(`SELECT s.state, s.estimated_usd_micros AS estimated, s.actual_usd_micros AS actual FROM spend_entries s JOIN generation_attempts a ON a.reservation_id IN (s.id, s.reservation_id)
      WHERE a.job_id = ? AND a.item_key = ? ORDER BY s.rowid`).all(jobId, itemKey) as Array<{ state: string; estimated: number; actual: number | null }>;
    return { attempt: attempt.state, ledger };
  };
  const wardrobeSent = () => submit.mock.calls.some(([, { input }]) => input.system_prompt === WARDROBE_CHECK_SYSTEM_PROMPT);

  it('adds nothing to a done clip check when the job is cancelled before the wardrobe call is sent, and releases it', async () => {
    let jobId = '';
    const context = setup('fal', paidClips());
    wardrobeResult(async () => { throw new Error('the wardrobe call is never sent'); }, () => requestCancellation(context.db, jobId));
    const shotId = await readyForClips(context, { cast: true });
    jobId = enqueue(context, 'clips', [shotId]).id;
    expect(await context.worker.runOnce()).toBe(true);

    expect(getJob(context.db, jobId)?.status).toBe('cancelled');
    expect(wardrobeSent()).toBe(false);
    const clip = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip').at(-1);
    expect(clip?.driftCheck).toMatchObject({ state: 'done', verdict: recorded[0].verdict, costUsdMicros: Math.ceil(recorded[0].usage.cost * 1_000_000) });
    expect(clip?.driftCheck).not.toHaveProperty('wardrobe');
    expect(wardrobeCall(context, jobId, shotId)).toMatchObject({ attempt: 'released', ledger: [{ state: 'reserved' }, { state: 'released', actual: null }] });
  });

  it('backs the job off and saves no check while the wardrobe result cannot be read yet (submitted)', async () => {
    wardrobeResult(async () => { throw new TypeError('fetch failed'); });
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { job, clip } = await runClip(context, shotId);

    expect(job.status).toBe('recovering');
    expect(Date.parse(job.nextAttemptAt!)).toBeGreaterThan(Date.now());
    expect(clip?.driftCheck).toBeNull();
    expect(wardrobeCall(context, job.id, shotId)).toMatchObject({ attempt: 'submitted', ledger: [{ state: 'reserved' }, { state: 'submitted' }] });
  });

  it('backs the job off and saves no check while the collected wardrobe result is not settled yet (collected)', async () => {
    wardrobeResult(async () => ({ requestId: 'wardrobe-1', data: { output: CLEAN_WARDROBE, usage: { cost: 0.0091, completion_tokens: 700 } } }));
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    // the settlement write of the wardrobe call fails once its result is collected
    context.db.exec(`CREATE TEMP TRIGGER wardrobe_settlement_fails BEFORE UPDATE OF state ON generation_attempts
      WHEN NEW.state = 'settled' AND NEW.item_key LIKE '%:wardrobe:check' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    const { job, clip } = await runClip(context, shotId);

    expect(job.status).toBe('recovering');
    expect(Date.parse(job.nextAttemptAt!)).toBeGreaterThan(Date.now());
    expect(clip?.driftCheck).toBeNull();
    expect(wardrobeCall(context, job.id, shotId).attempt).toBe('collected');
  });

  it.each([
    { label: 'unreadable (settled at its usage)', attempt: 'settled', reply: async () => ({ requestId: 'wardrobe-1', data: { output: '{"cast":[]}', usage: { cost: 0.0049, completion_tokens: 300 } } }), reason: 'The wardrobe check returned output that the app could not read.', cost: 4_900 },
    {
      label: 'refused (failed, settled at its reserve)', attempt: 'failed', cost: undefined, reason: DRIFT_CHECK_REJECTED,
      reply: async () => { throw Object.assign(new Error('unprocessable'), { status: 422, body: { detail: [{ type: 'content_policy_violation' }] } }); },
    },
  ])('saves an $label wardrobe call as a failed part at the settled cost, and keeps the done check and the job', async ({ attempt, reply, reason, cost }) => {
    wardrobeResult(reply);
    const context = setup('fal', paidClips());
    const shotId = await readyForClips(context, { cast: true });
    const { job, clip } = await runClip(context, shotId);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    const call = wardrobeCall(context, job.id, shotId);
    expect(call.attempt).toBe(attempt);
    const settled = call.ledger.find(({ state }) => state === 'settled')!;
    expect(settled.actual).toBe(cost ?? call.ledger[0].estimated);
    const lead = context.db.prepare('SELECT approved_asset_id AS id FROM characters WHERE project_id = ? AND slug = ?').get(context.project.id, castOf(context, shotId)[0].slug) as { id: string };
    const checkCost = Math.ceil(recorded[0].usage.cost * 1_000_000);
    expect(clip?.driftCheck).toMatchObject({
      state: 'done', verdict: recorded[0].verdict, costUsdMicros: checkCost + settled.actual!,
      wardrobe: { state: 'failed', reason, costUsdMicros: settled.actual, referenceAssetIds: [lead.id] },
    });
  });
});

describe('automatic keyframe check', () => {
  async function runKeyframe(context: Context) {
    const shotId = await readyForKeyframes(context);
    useConfiguredProvider(context);
    const job = enqueue(context, 'keyframes', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    const keyframe = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').at(-1);
    const ledger = context.db.prepare('SELECT state, operation, estimated_usd_micros AS estimated, actual_usd_micros AS actual FROM spend_entries WHERE job_id = ? ORDER BY created_at')
      .all(job.id) as Array<{ state: string; operation: string; estimated: number; actual: number | null }>;
    return { shotId, job: getJob(context.db, job.id)!, keyframe, ledger };
  }

  it('judges the recorded b3 output as a keyframe check: the broom is a keyframe finding', async () => {
    const b3 = recorded.find((item) => item.case === 'b3')!;
    falReplies({ output: b3.output, usage: b3.usage });
    const vision = new FalVisionProvider(strip, still);
    const request = { kind: 'keyframeCheck', input: { shot: b3.shot, subjects: b3.subjects, keyframe: { assetId: 'key', localPath: 'key.png' } } } as const;
    const submitted = await vision.submit(request, { reservationId: 'r' });
    const collected = await vision.collect(submitted, await vision.poll(submitted));

    expect(still).toHaveBeenCalledExactlyOnceWith('key.png');
    expect(strip).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledExactlyOnceWith('openrouter/router/vision', { input: expect.objectContaining({
      model: 'google/gemini-3.8-flash', reasoning: true, system_prompt: KEYFRAME_CHECK_SYSTEM_PROMPT,
      image_urls: [`data:image/jpeg;base64,${Buffer.from('still').toString('base64')}`],
      prompt: expect.stringMatching(/^Written shot \(data\):\n\{"action":/),
    }) });
    expect(collected).toMatchObject({ kind: 'keyframeCheck', actualUsdMicros: Math.ceil(b3.usage.cost * 1_000_000) });
    if (collected.kind !== 'keyframeCheck') throw new Error('expected a keyframe check');
    const judged = judgeDriftCheck('keyframe', collected.check, b3.shot, b3.subjects);
    expect(judged.verdict).toBe('differs');
    expect(judged.findings).toEqual([
      { kind: 'unexpected', source: 'keyframe', text: 'A broom is in the keyframe. The shot does not name it.' },
    ]);
  });

  it('prices one keyframe as two calls: the keyframe and its check', async () => {
    const context = setup('fal', paidClips());
    const shotId = await readyForKeyframes(context);
    useConfiguredProvider(context);
    const estimate = estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'keyframe', target: { scope: 'shot', shotId }, episode: 1 })!;
    expect(estimate).toMatchObject({ calls: 2, perCallUsdMicros: [100_000, expect.any(Number)] });
    // modeled maximum: sent bytes, framing, one image bound, and 3,000 completion tokens
    expect(estimate.perCallUsdMicros[1]).toBeGreaterThan(27_500);
    expect(estimate.perCallUsdMicros[1]).toBeLessThan(32_500);
  });

  it('saves a failed check on the keyframe at its settled cost and keeps the keyframe and job green', async () => {
    falReplies({ output: '{"observed":"x","action":{"verdict":"maybe"}}', usage: { cost: 0.0062, completion_tokens: 400 } });
    const context = setup('fal', paidClips());
    const { shotId, job, keyframe, ledger } = await runKeyframe(context);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    expect([job.progressCurrent, job.progressTotal]).toEqual([1, 1]);
    expect((job.result as { savedItemIds: string[] }).savedItemIds).toEqual(expect.arrayContaining([`shot:${shotId}:keyframe`, `shot:${shotId}:keyframe:check`]));
    expect(keyframe?.driftCheck).toMatchObject({ state: 'failed', reason: expect.stringMatching(/could not read/), costUsdMicros: 6_200 });
    expect(ledger).toContainEqual(expect.objectContaining({ state: 'settled', operation: 'keyframeCheck', actual: 6_200 }));
    const stages = getProjectSpend(context.db, context.project.id).buckets.filter(({ stage }) => stage === 'keyframes');
    // the stub keyframe settles at $0; the check spend is in the keyframes stage
    expect(stages.reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0)).toBe(6_200);
  });

  it('sends the later shots of the episode and flags a change they make that the keyframe already shows', async () => {
    const output = { observed: 'x', action: { verdict: 'shown', missing: '' }, cast: [], props: [], unexpected: [], early: [{ what: 'lit lantern', first: 'keyframe' }] };
    falReplies({ output: JSON.stringify(output), usage: { cost: 0.0062, completion_tokens: 400 } });
    const context = setup('fal', paidClips());
    const { job, keyframe, ledger } = await runKeyframe(context);

    expect(job.status, JSON.stringify(job.error)).toBe('complete');
    const later = (context.db.prepare('SELECT content_json FROM shots WHERE project_id = ? AND ordinal > 1 ORDER BY ordinal').all(context.project.id) as Array<{ content_json: string }>)
      .map((row) => (JSON.parse(row.content_json) as ShotListShot).action);
    expect(later.length).toBeGreaterThan(0);
    const { prompt } = (submit.mock.calls[0][1] as { input: { prompt: string } }).input;
    expect(JSON.parse(prompt.replace(/^Written shot \(data\):\n/, '')).later).toEqual(later);
    // the reserve was priced with the later actions in the prompt
    const reserved = ledger.find((line) => line.operation === 'keyframeCheck')!.estimated;
    expect(reserved).toBeGreaterThan(new FalVisionProvider(strip, still).estimate({ kind: 'keyframeCheck', input: { shot: JSON.parse((context.db.prepare('SELECT content_json FROM shots WHERE project_id = ? AND ordinal = 1').get(context.project.id) as { content_json: string }).content_json), keyframe: { assetId: 'k', localPath: 'k' } } }).usdMicros);
    expect(keyframe?.driftCheck).toMatchObject({ state: 'done', verdict: 'differs', findings: [
      { kind: 'prop', source: 'keyframe', text: 'A lit lantern is already in the keyframe. A later shot makes this happen.' },
    ] });
  });

  it('marks free preview keyframes skipped without a check call', async () => {
    const context = setup('mock');
    const { job, keyframe, ledger } = await runKeyframe(context);

    expect(job.status).toBe('complete');
    expect(keyframe?.driftCheck).toMatchObject({ state: 'skipped', reason: 'free preview keyframes are not checked', costUsdMicros: 0 });
    expect(submit).not.toHaveBeenCalled();
    expect(ledger.map(({ operation }) => operation)).not.toContain('keyframeCheck');
  });
});

describe('fix with edit', () => {
  const LIT = { observed: 'x', action: { verdict: 'shown', missing: '' }, cast: [], props: [], unexpected: [], early: [{ what: 'lit lantern', first: 'keyframe' }] };
  const CLEAN = { ...LIT, early: [] };
  const INSTRUCTION = 'Make the candle inside the lantern unlit: no flame, no glow, dark wick. Change nothing else.';
  const ledgerOf = (context: Context, jobId: string) => context.db.prepare('SELECT state, operation, estimated_usd_micros AS estimated, actual_usd_micros AS actual FROM spend_entries WHERE job_id = ? ORDER BY created_at')
    .all(jobId) as Array<{ state: string; operation: string; estimated: number; actual: number | null }>;

  /** A paid keyframe of shot 1 that its check finds different: the lantern is lit early. */
  async function differingKeyframe(options: Parameters<typeof paidClips>[0] = {}) {
    falReplies({ output: JSON.stringify(LIT), usage: { cost: 0.0062, completion_tokens: 400 } });
    const sent: GenerationRequest[] = [];
    const context = setup('fal', paidClips({ ...options, onMedia: (request) => sent.push(request) }));
    const shotId = await readyForKeyframes(context);
    useConfiguredProvider(context);
    enqueue(context, 'keyframes', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    const source = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').at(-1)!;
    expect(source.driftCheck).toMatchObject({ state: 'done', verdict: 'differs' });
    return { context, shotId, source, sent };
  }
  /** The check of the new version finds nothing; fal gives it its own request id. */
  const cleanCheck = () => {
    falReplies({ output: JSON.stringify(CLEAN), usage: { cost: 0.0051, completion_tokens: 300 } });
    submit.mockImplementation(async () => ({ request_id: 'check-2' }));
  };
  const fixRequest = (shotId: string, assetId: string, instruction = INSTRUCTION) =>
    ({ kind: 'keyframe' as const, target: { scope: 'shot' as const, shotId }, episode: 1, fix: { assetId, instruction } });

  it('edits the checked version with the instruction, sends it first and the references after it, and records the edit', async () => {
    const { context, shotId, source, sent } = await differingKeyframe();
    cleanCheck();
    const { job } = enqueueGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!;
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)!.status, JSON.stringify(getJob(context.db, job.id)!.error)).toBe('complete');

    const edit = sent.at(-1)!;
    if (edit.kind !== 'keyframe') throw new Error('expected a keyframe request');
    const references = (source.metadata as { referenceAssetIds: string[] }).referenceAssetIds;
    expect(references.length).toBeGreaterThan(0);
    // the version it edits, then the same subject references the keyframe was drawn from
    expect(edit.input.fix).toEqual({ source: { assetId: source.id, version: source.version, localPath: context.storage.pathForTrustedAsset(source.id) }, instruction: INSTRUCTION });
    expect(edit.input.referenceAssets.map(({ assetId }) => assetId)).toEqual(references);
    expect(edit.input.end).toBeUndefined();

    const versions = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe');
    expect(versions.map(({ version }) => version)).toEqual([1, 2]);
    const fixed = versions[1];
    expect(fixed.metadata).toMatchObject({ editOf: { assetId: source.id, version: 1, instruction: INSTRUCTION }, referenceAssetIds: references });
    expect(fixed.prompt).toContain(INSTRUCTION.replace(/\.$/, ''));
    expect(isAssetSourceCurrent(context.db, fixed.id)).toBe(true);
    // never approved on its own: the user approves it, and the version it edits stays as it was
    const approved = context.db.prepare('SELECT approved_keyframe_asset_id AS id FROM shots WHERE id = ?').get(shotId) as { id: string | null };
    expect(approved.id).toBeNull();
    expect(createAssetRepository(context.db).get(source.id)!.driftCheck).toMatchObject({ verdict: 'differs' });
  });

  it('prices, reserves, and settles the edit under the keyframe operation, then checks the new version once', async () => {
    const { context, shotId, source } = await differingKeyframe();
    const estimate = estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!;
    expect(estimate).toMatchObject({ calls: 2, perCallUsdMicros: [100_000, expect.any(Number)] });
    expect(estimate.blockedReason).toBeUndefined();
    cleanCheck();
    still.mockClear();
    const { job } = enqueueGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!;
    expect(await context.worker.runOnce()).toBe(true);

    const fixed = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').at(-1)!;
    // the version this job paid for is the edit of version 1
    expect(fixed.metadata).toMatchObject({ editOf: { assetId: source.id, version: 1 } });
    const ledger = ledgerOf(context, job.id);
    // both calls are reserved at their estimate before either is sent
    expect(ledger.filter(({ state }) => state === 'reserved')).toEqual([
      { state: 'reserved', operation: 'keyframe', estimated: estimate.perCallUsdMicros[0], actual: null },
      { state: 'reserved', operation: 'keyframeCheck', estimated: estimate.perCallUsdMicros[1], actual: null },
    ]);
    expect(ledger.filter(({ state }) => state === 'settled')).toEqual([
      { state: 'settled', operation: 'keyframe', estimated: estimate.perCallUsdMicros[0], actual: 0 },
      { state: 'settled', operation: 'keyframeCheck', estimated: estimate.perCallUsdMicros[1], actual: 5_100 },
    ]);
    // the check judged the new version, not the one it edits
    expect(still).toHaveBeenCalledExactlyOnceWith(context.storage.pathForTrustedAsset(fixed.id));
    expect(fixed.driftCheck).toMatchObject({ state: 'done', verdict: 'matches', costUsdMicros: 5_100 });
    // one edit and one check: no second job and no further call
    expect(await context.worker.runOnce()).toBe(false);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe')).toHaveLength(2);
  });

  it('refuses a fix of a stale keyframe, of a keyframe its check did not find different, or of another shot', async () => {
    const { context, shotId, source } = await differingKeyframe();
    // a stale version is redrawn, not edited: its shot or references changed since it was drawn
    context.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), source.id);
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!.blockedReason).toMatch(/the keyframe to fix is stale/);
    context.db.prepare('UPDATE assets SET stale_at = NULL WHERE id = ?').run(source.id);
    context.db.prepare("UPDATE assets SET drift_check_json = json_set(drift_check_json, '$.verdict', 'matches') WHERE id = ?").run(source.id);
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!.blockedReason).toMatch(/only a keyframe that its check found different/);
    const other = (context.db.prepare('SELECT id FROM shots WHERE project_id = ? AND id != ? LIMIT 1').get(context.project.id, shotId) as { id: string }).id;
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(other, source.id))!.blockedReason).toMatch(/not a keyframe of this shot/);
  });

  it('blocks the same edit after a content rejection, and allows it once the instruction changes', async () => {
    const { context, shotId, source } = await differingKeyframe({ rejects: (request) => request.kind === 'keyframe' && Boolean((request.input as { fix?: unknown }).fix) });
    const { job } = enqueueGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!;
    await context.worker.runOnce();
    expect(getJob(context.db, job.id)).toMatchObject({ status: 'failed', error: { code: 'content_rejected' } });

    expect(estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))!.blockedReason)
      .toMatch(/content check.*Change the edit instruction before regenerating\./i);
    expect(() => enqueueGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id))).toThrow(/content check/i);
    // a changed instruction, or a plain redraw, is another request
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, fixRequest(shotId, source.id, 'Put out the candle flame.'))!.blockedReason).toBeUndefined();
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'keyframe', target: { scope: 'shot', shotId }, episode: 1 })!.blockedReason).toBeUndefined();
  });
});

describe('end frame check', () => {
  // the end frame is nearly the start frame: the lead never steps closer
  const NOT_REACHED = { observed: 'Both stand where the start frame has them.', action: { verdict: 'not_shown', missing: 'the lead is still two steps back' }, sameAsStart: true, cast: [], props: [], unexpected: [], early: [] };
  const SAME = 'The end frame is the same as the start frame: it does not show the end position.';
  const usage = { cost: 0.0062, completion_tokens: 400 };
  const ledgerOf = (context: Context, jobId: string) => context.db.prepare('SELECT state, operation, estimated_usd_micros AS estimated, actual_usd_micros AS actual FROM spend_entries WHERE job_id = ? ORDER BY rowid')
    .all(jobId) as Array<{ state: string; operation: string; estimated: number; actual: number | null }>;
  const endFrames = (context: Context, shotId: string) => createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'end_keyframe')
    .filter((asset) => asset.shotId === shotId).sort((a, b) => a.version - b.version);

  /**
   * A free preview through the approved keyframe of the sample shot with an end position (and with `drawEnd`, a free
   * preview end frame stored with no check, as end frames drawn before they were checked are); the project then
   * switches to its configured provider.
   */
  async function readyForEndFrame(context: Context, { drawEnd = false } = {}) {
    const { db, project } = context;
    await readyForKeyframes(context);
    const shot = db.prepare("SELECT id, content_json FROM shots WHERE project_id = ? AND json_extract(content_json, '$.endState') IS NOT NULL ORDER BY ordinal LIMIT 1").get(project.id) as { id: string; content_json: string };
    enqueue(context, 'keyframes', [shot.id]);
    expect(await context.worker.runOnce()).toBe(true);
    const start = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe').filter((asset) => asset.shotId === shot.id).at(-1)!;
    approveShotAsset(db, shot.id, start.id, 'keyframe');
    if (drawEnd) {
      enqueue(context, 'end-keyframes', [shot.id]);
      expect(await context.worker.runOnce()).toBe(true);
      db.prepare("UPDATE assets SET drift_check_json = NULL WHERE shot_id = ? AND kind = 'end_keyframe'").run(shot.id);
    }
    useConfiguredProvider(context);
    return { shotId: shot.id, startId: start.id, endState: (JSON.parse(shot.content_json) as ShotListShot).endState! };
  }
  const sentShot = () => JSON.parse((submit.mock.calls[0][1] as { input: { prompt: string } }).input.prompt.replace(/^Written shot \(data\):\n/, '')) as Record<string, unknown>;

  it('reads the closing moment: the end position, and each prop on screen at the end in its end state', () => {
    const b3 = recorded.find((item) => item.case === 'b3')!;
    const subjects: DriftCheckSubjects = { characters: b3.subjects.characters, props: [
      { slug: 'kite', name: 'Red Kite', description: 'a red diamond kite with a bow tail' },
      { slug: 'spool', name: 'Line Spool', description: 'a wooden line spool' },
    ] };
    const shot: ShotListShot = { ...b3.shot, endState: 'Hina ends with both arms raised, the kite high above her.', propSlugs: ['kite', 'spool'], propStates: [
      { slug: 'kite', state: 'off screen below the pier ledge', endState: 'rises into frame beside the lead' },
      { slug: 'spool', state: 'in her right hand', endState: 'off screen below the pier ledge' },
    ] };
    const closing = driftCheckShotData(shot, subjects, 'end_keyframe');
    expect(closing.endState).toBe('Hina ends with both arms raised, the kite high above her.');
    // the kite comes into frame by the end and the spool leaves it: the end frame is judged on the kite, in its end state
    expect(closing.props).toEqual([{ slug: 'kite', look: expect.any(String), state: 'rises into frame beside the lead' }]);
    // the start keyframe keeps its opening reading
    const opening = driftCheckShotData(shot, subjects, 'keyframe');
    expect(opening).not.toHaveProperty('endState');
    expect(opening.props.map(({ slug, state }) => [slug, state])).toEqual([['kite', 'off screen below the pier ledge'], ['spool', 'in her right hand']]);
  });

  it('passes an end frame that shows the end position and is not a copy of the start frame', () => {
    const shot: ShotListShot = { ...recorded[0].shot, castSlugs: [], propSlugs: [], endState: 'Mio ends at the door.' };
    const output = DriftCheckOutput.parse({ action: { verdict: 'shown' }, sameAsStart: false });
    expect(judgeDriftCheck('end_keyframe', output, shot)).toEqual({ verdict: 'matches', findings: [] });
  });

  it('checks a fal end frame beside its approved start frame, at the closing moment, and stores the verdict on it', async () => {
    falReplies({ output: JSON.stringify(NOT_REACHED), usage });
    const context = setup('fal', paidClips());
    const { shotId, startId, endState } = await readyForEndFrame(context);
    const job = enqueue(context, 'end-keyframes', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)!.status, JSON.stringify(getJob(context.db, job.id)!.error)).toBe('complete');

    const [end] = endFrames(context, shotId);
    // one call: the start frame first, then the end frame it is compared with
    expect(submit).toHaveBeenCalledTimes(1);
    expect(still.mock.calls).toEqual([[context.storage.pathForTrustedAsset(startId)], [context.storage.pathForTrustedAsset(end.id)]]);
    const { input } = submit.mock.calls[0][1] as { input: { system_prompt: string; image_urls: string[] } };
    expect(input.system_prompt).not.toBe(KEYFRAME_CHECK_SYSTEM_PROMPT);
    expect(input.system_prompt).toMatch(/end frame/);
    expect(input.image_urls).toHaveLength(2);
    expect(sentShot()).toMatchObject({ endState });
    expect(end.driftCheck).toMatchObject({ state: 'done', verdict: 'differs', endState, costUsdMicros: 6_200, findings: [
      { kind: 'action', source: 'end_keyframe', text: SAME },
      { kind: 'action', source: 'end_keyframe', text: 'Not at the end position: the lead is still two steps back.' },
    ] });
  });

  it('prices the check with its end frame, reserves both before either is sent, and settles it under keyframeCheck in the end frame stage', async () => {
    falReplies({ output: JSON.stringify(NOT_REACHED), usage });
    const context = setup('fal', paidClips());
    const { shotId } = await readyForEndFrame(context);
    const estimate = estimateGeneration(context.db, context.pipeline, context.project.id, { kind: 'end_keyframe', target: { scope: 'shot', shotId }, episode: 1 })!;
    expect(estimate.blockedReason).toBeUndefined();
    expect(estimate).toMatchObject({ calls: 2, perCallUsdMicros: [100_000, expect.any(Number)] });
    // two images: more than the one-image keyframe check bound
    expect(estimate.perCallUsdMicros[1]).toBeGreaterThan(32_500);
    const job = enqueue(context, 'end-keyframes', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);

    const ledger = ledgerOf(context, job.id);
    expect(ledger.slice(0, 2).map(({ state }) => state)).toEqual(['reserved', 'reserved']);
    expect(ledger.filter(({ operation }) => operation === 'keyframeCheck')).toEqual([
      { state: 'reserved', operation: 'keyframeCheck', estimated: estimate.perCallUsdMicros[1], actual: null },
      expect.objectContaining({ state: 'submitted', operation: 'keyframeCheck' }),
      expect.objectContaining({ state: 'settled', operation: 'keyframeCheck', actual: 6_200 }),
    ]);
    const stage = getProjectSpend(context.db, context.project.id).buckets.filter((bucket) => bucket.stage === 'end_frames');
    // the stub end frame settles at $0; the check spend is in the end frame stage
    expect(stage.reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0)).toBe(6_200);
  });

  it('releases the check reservation when the end frame fails, or the job is cancelled after it settles', async () => {
    const failed = setup('fal', paidClips({ rejects: (request) => request.kind === 'keyframe' }));
    const { shotId } = await readyForEndFrame(failed);
    const failedJob = enqueue(failed, 'end-keyframes', [shotId]);
    await failed.worker.runOnce();
    expect(getJob(failed.db, failedJob.id)!.status).toBe('failed');
    expect(ledgerOf(failed, failedJob.id).filter(({ operation }) => operation === 'keyframeCheck').map(({ state }) => state)).toEqual(['reserved', 'released']);

    let jobId = '';
    const cancelled = setup('fal', paidClips({ afterMedia: () => requestCancellation(cancelled.db, jobId) }));
    const ready = await readyForEndFrame(cancelled);
    jobId = enqueue(cancelled, 'end-keyframes', [ready.shotId]).id;
    expect(await cancelled.worker.runOnce()).toBe(true);
    expect(getJob(cancelled.db, jobId)!.status).toBe('cancelled');
    expect(ledgerOf(cancelled, jobId).filter(({ operation }) => operation === 'keyframeCheck').map(({ state }) => state)).toEqual(['reserved', 'released']);
    expect(endFrames(cancelled, ready.shotId)[0].driftCheck).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('checks an end frame stored with no check on demand, as one priced call, and offers it only once', async () => {
    falReplies({ output: JSON.stringify(NOT_REACHED), usage });
    const context = setup('fal', paidClips());
    const { shotId, startId, endState } = await readyForEndFrame(context, { drawEnd: true });
    const [old] = endFrames(context, shotId);
    expect(old.driftCheck).toBeNull();
    const request = { kind: 'end_keyframe_check' as const, target: { scope: 'shot' as const, shotId }, episode: 1 };
    // a kind the routes do not know is refused before any estimate
    const priced = () => { try { return estimateGeneration(context.db, context.pipeline, context.project.id, request)!; } catch (error) { return { blockedReason: String(error), calls: 0 }; } };
    const estimate = priced();
    expect(estimate.blockedReason).toBeUndefined();
    expect(estimate).toMatchObject({ calls: 1 });
    const { job } = enqueueGeneration(context.db, context.pipeline, context.project.id, request)!;
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)!.status, JSON.stringify(getJob(context.db, job.id)!.error)).toBe('complete');

    expect(still.mock.calls).toEqual([[context.storage.pathForTrustedAsset(startId)], [context.storage.pathForTrustedAsset(old.id)]]);
    expect(endFrames(context, shotId)[0].driftCheck).toMatchObject({ state: 'done', verdict: 'differs', endState, findings: expect.arrayContaining([{ kind: 'action', source: 'end_keyframe', text: SAME }]) });
    expect(ledgerOf(context, job.id).filter(({ state }) => state === 'settled')).toEqual([expect.objectContaining({ operation: 'keyframeCheck', actual: 6_200 })]);
    expect(getProjectSpend(context.db, context.project.id).buckets.filter((bucket) => bucket.stage === 'end_frames').reduce((sum, bucket) => sum + bucket.settledUsdMicros, 0)).toBe(6_200);
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, request)!.blockedReason).toMatch(/end frame of shot \d+ is already checked/);
  });

  it('fixes an end frame its check found different with an edit of that version, toward the closing moment', async () => {
    falReplies({ output: JSON.stringify(NOT_REACHED), usage });
    const sent: GenerationRequest[] = [];
    const context = setup('fal', paidClips({ onMedia: (request) => sent.push(request) }));
    const { shotId, startId, endState } = await readyForEndFrame(context);
    enqueue(context, 'end-keyframes', [shotId]);
    expect(await context.worker.runOnce()).toBe(true);
    const [source] = endFrames(context, shotId);
    expect(source.driftCheck).toMatchObject({ state: 'done', verdict: 'differs' });

    const instruction = `Show the end position: ${endState} Change nothing else.`;
    const fix = { kind: 'end_keyframe' as const, target: { scope: 'shot' as const, shotId }, episode: 1, fix: { assetId: source.id, instruction } };
    const estimate = estimateGeneration(context.db, context.pipeline, context.project.id, fix)!;
    expect(estimate.blockedReason).toBeUndefined();
    expect(estimate).toMatchObject({ calls: 2 });
    // fal gives the check of the new version its own request id
    submit.mockImplementation(async () => ({ request_id: 'check-2' }));
    const { job } = enqueueGeneration(context.db, context.pipeline, context.project.id, fix)!;
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)!.status, JSON.stringify(getJob(context.db, job.id)!.error)).toBe('complete');

    const edit = sent.at(-1)!;
    if (edit.kind !== 'keyframe') throw new Error('expected a keyframe request');
    expect(edit.input.fix).toEqual({ source: { assetId: source.id, version: 1, localPath: context.storage.pathForTrustedAsset(source.id) }, instruction });
    expect(edit.input.end).toMatchObject({ start: { assetId: startId }, endState });
    const versions = endFrames(context, shotId);
    expect(versions).toHaveLength(2);
    expect(versions[1].metadata).toMatchObject({ sourceAssetId: startId, editOf: { assetId: source.id, version: 1 } });
    // the edited version is checked too
    expect(versions[1].driftCheck).toMatchObject({ state: 'done' });
    // a start keyframe is not an end frame to fix
    expect(estimateGeneration(context.db, context.pipeline, context.project.id, { ...fix, fix: { assetId: startId, instruction } })!.blockedReason).toMatch(/not an end frame of this shot/);
  });
});
