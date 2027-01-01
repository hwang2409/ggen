import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

import type { ShotListShot } from '../src/shared/schema';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { createAssetRepository, createDocumentRepository, createProjectRepository } from '../src/server/db/repositories';
import { JobRegistry, JobWorker, getJob } from '../src/server/jobs';
import { enqueuePipelinePlan, planPipelineAction, registerPipelineHandler } from '../src/server/pipeline/orchestrator';
import type { PipelineAction } from '../src/shared/actions';
import { approveCharacterAsset, approveShotAsset, setDocumentStatus } from '../src/server/pipeline/staleness';
import { MockProvider } from '../src/server/providers/mock';
import { ProviderTerminalError, type CostEstimate, type GenerationProvider, type GenerationRequest, type SpendOperation } from '../src/server/providers/types';

const roots: string[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];
afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

/** Every call kind has its own price band; the subject (shot ordinal or name) moves the price inside it, so a call priced from another slot shows. */
const BAND = {
  characterReference: 10_000, neutralAppearance: 20_000, keyframe: 30_000, endKeyframe: 40_000, clip: 50_000,
  keyframeCheck: 60_000, clipCheck: 70_000, wardrobeCheck: 80_000,
} as const;
type Band = keyof typeof BAND;
const nameTag = (name: string) => [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 1000;
/** The ledger operation of each band, as `spendOperation` names it: a wardrobe call is part of its clip check. */
const OPERATION = { endKeyframe: 'end_keyframe', wardrobeCheck: 'clipCheck' } as const satisfies Partial<Record<Band, SpendOperation>>;
const operationOf = (band: Band): SpendOperation => (band in OPERATION ? OPERATION[band as keyof typeof OPERATION] : band as SpendOperation);
const priced = (band: Band, tag: number): CostEstimate => ({ usdMicros: BAND[band] + tag, model: `test-${band}`, operation: operationOf(band), repair: false });

function bandOf(request: GenerationRequest): [Band, number] {
  switch (request.kind) {
    case 'characterReference': return ['characterReference', nameTag('prop' in request.input ? request.input.prop.slug : request.input.character.slug)];
    case 'neutralAppearance': return ['neutralAppearance', nameTag(request.input.name)];
    case 'keyframe': return [request.input.end ? 'endKeyframe' : 'keyframe', request.input.shot.ordinal];
    case 'clip': case 'keyframeCheck': case 'clipCheck': case 'wardrobeCheck': return [request.kind, request.input.shot.ordinal];
    default: throw new Error(`unpriced ${request.kind}`);
  }
}

/** The mock renderer under either name, with a price per call; a paid check is refused at submit with no charge, which never fails its job. */
function taggedProvider(name: 'mock' | 'fal'): GenerationProvider {
  const mock = new MockProvider();
  const isCheck = (request: GenerationRequest) => request.kind === 'keyframeCheck' || request.kind === 'clipCheck' || request.kind === 'wardrobeCheck';
  const media = (request: GenerationRequest) => request.kind === 'characterReference' || request.kind === 'neutralAppearance' || request.kind === 'keyframe' || request.kind === 'clip';
  return {
    name,
    estimate: (request) => media(request) || isCheck(request) ? priced(...bandOf(request)) : mock.estimate(request),
    submit: async (request, reservation) => {
      if (isCheck(request)) throw new ProviderTerminalError('check refused in test', true);
      return { ...await mock.submit(request, reservation), provider: name };
    },
    poll: (submitted) => mock.poll(submitted),
    collect: (submitted, state) => mock.collect(submitted, state),
  };
}

function setup() {
  const root = path.join(os.tmpdir(), `call-chain-${crypto.randomUUID()}`);
  roots.push(root);
  const db = openDatabase(path.join(root, 'db.sqlite'));
  databases.push(db);
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A detective meets her double at midnight.', providerMode: 'mock', targetSeconds: 12 });
  const storage = createAssetStorage(db, path.join(root, 'assets'));
  const pipeline = { providers: { mock: taggedProvider('mock'), fal: taggedProvider('fal') }, storage };
  const registry = new JobRegistry();
  registerPipelineHandler(registry, pipeline);
  return { db, project, pipeline, worker: new JobWorker(db, registry) };
}
type Context = ReturnType<typeof setup>;

function plan(context: Context, action: Exclude<PipelineAction, 'assembly'>, itemIds: string[]) {
  return planPipelineAction(context.db, context.pipeline, context.project.id, action, action === 'bible' || action === 'character-references' ? undefined : 1, itemIds)!;
}

async function run(context: Context, action: Exclude<PipelineAction, 'assembly'>, itemIds?: string[]) {
  const planned = planPipelineAction(context.db, context.pipeline, context.project.id, action, action === 'bible' || action === 'character-references' ? undefined : 1, itemIds)!;
  const job = enqueuePipelinePlan(context.db, context.project.id, action, planned, itemIds ? 'explicit' : 'default');
  expect(await context.worker.runOnce()).toBe(true);
  expect(getJob(context.db, job.id)?.status, JSON.stringify(getJob(context.db, job.id)?.error)).toBe('complete');
}

const shotRows = (context: Context) => context.db.prepare('SELECT id, content_json FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 2').all(context.project.id) as Array<{ id: string; content_json: string }>;
const setShot = (context: Context, id: string, patch: Partial<ShotListShot>) => {
  const row = context.db.prepare('SELECT content_json FROM shots WHERE id = ?').get(id) as { content_json: string };
  context.db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.content_json), ...patch }), id);
};
const useProvider = (context: Context, provider: 'mock' | 'fal') => context.db.prepare('UPDATE projects SET provider_mode = ? WHERE id = ?').run(provider, context.project.id);

/**
 * A free preview through approved cast references and approved keyframes of shots 1 and 2. Shot 1 keeps its cast (a
 * clip of it has a wardrobe call), shot 2 has none; both end somewhere else, so both have an end frame.
 */
async function prepared(stage: 'references' | 'keyframes' | 'end-keyframes' | 'clips' | 'clip-checks' | 'end-keyframe-checks') {
  const context = setup();
  const { db, project } = context;
  const latest = (kind: 'bible' | 'script' | 'shot_list') => createDocumentRepository(db).list(project.id, project.latestEpisode.id, kind).at(-1)!;
  for (const [action, kind] of [['bible', 'bible'], ['script', 'script'], ['shot-list', 'shot_list']] as const) {
    await run(context, action);
    setDocumentStatus(db, latest(kind).id, 'approved');
  }
  await run(context, 'character-references');
  for (const asset of createAssetRepository(db).list(project.id, null, 'character_ref')) approveCharacterAsset(db, asset.characterId!, asset.id);
  const [first, second] = shotRows(context).map(({ id }) => id);
  setShot(context, first, { endState: 'She stands by the window.' });
  setShot(context, second, { castSlugs: [], propSlugs: [], propStates: undefined, endState: 'The door is shut.' });
  if (stage !== 'references') {
    if (stage !== 'keyframes') {
      await run(context, 'keyframes', [first, second]);
      for (const keyframe of createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe')) approveShotAsset(db, keyframe.shotId!, keyframe.id, 'keyframe');
    }
    if (stage === 'clip-checks') await run(context, 'clips', [first, second]);
    if (stage === 'end-keyframe-checks') await run(context, 'end-keyframes', [first, second]);
    // a free preview marks its media unchecked-skipped; a check job needs media with no check
    db.prepare('UPDATE assets SET drift_check_json = NULL').run();
  }
  return { context, shots: [first, second] as const };
}

const characterIds = (context: Context) => context.db.prepare('SELECT id, slug, kind FROM characters WHERE project_id = ? ORDER BY created_at').all(context.project.id) as Array<{ id: string; slug: string; kind: string }>;
/** A prop reference rule older than neutral appearances: its reference first asks the writer for one. */
const makeLegacy = (context: Context, id: string) => context.db.prepare("UPDATE characters SET description_json = json_remove(description_json, '$.neutralAppearance') WHERE id = ?").run(id);

type Slot = { itemKey: string; band: Band; tag: number };
type Case = {
  name: string;
  provider: 'mock' | 'fal';
  build: () => Promise<{ context: Context; action: Exclude<PipelineAction, 'assembly'>; itemIds: string[]; estimates: Slot[]; progressTotal: number; reserved: Slot[] }>;
};

function referenceCase(provider: 'mock' | 'fal', legacy: boolean): Case {
  return {
    name: `character references ${legacy ? 'with' : 'without'} a legacy prop`,
    provider,
    build: async () => {
      const { context } = await prepared('references');
      const rows = characterIds(context);
      const prop = rows.find(({ kind }) => kind === 'prop')!;
      const people = rows.filter(({ kind }) => kind !== 'prop');
      if (legacy) makeLegacy(context, prop.id);
      // the prop first, so its writer call is not the last primary
      const items = [prop, ...people];
      const reference = (row: typeof prop): Slot => ({ itemKey: `character:${row.id}:reference`, band: 'characterReference', tag: nameTag(row.slug) });
      const neutral: Slot[] = legacy ? [{ itemKey: `character:${prop.id}:reference:neutral`, band: 'neutralAppearance', tag: nameTag('Amber scarf') }] : [];
      const estimates = [...items.map(reference), ...neutral];
      // the writer call is a unit of progress of its own
      return { context, action: 'character-references', itemIds: items.map(({ id }) => id), estimates, progressTotal: items.length + neutral.length, reserved: estimates };
    },
  };
}

function shotCase(
  provider: 'mock' | 'fal',
  action: 'keyframes' | 'end-keyframes' | 'clips' | 'clip-checks' | 'end-keyframe-checks',
  order: 'first-second' | 'second-first' = 'first-second',
): Case {
  const paid = provider === 'fal';
  return {
    name: `${action} (${order})`,
    provider,
    build: async () => {
      const { context, shots } = await prepared(action);
      const picked = order === 'first-second' ? [{ id: shots[0], ordinal: 1, cast: true }, { id: shots[1], ordinal: 2, cast: false }]
        : [{ id: shots[1], ordinal: 2, cast: false }, { id: shots[0], ordinal: 1, cast: true }];
      const asset = { keyframes: 'keyframe', 'end-keyframes': 'end-keyframe', clips: 'clip', 'clip-checks': 'clip', 'end-keyframe-checks': 'end-keyframe' }[action];
      const primaryBand = ({ keyframes: 'keyframe', 'end-keyframes': 'endKeyframe', clips: 'clip' } as const)[action as 'keyframes'];
      const checkBand: Band = asset === 'clip' ? 'clipCheck' : 'keyframeCheck';
      const check = (shot: typeof picked[number]): Slot => ({ itemKey: `shot:${shot.id}:${asset}:check`, band: checkBand, tag: shot.ordinal });
      const wardrobe = (shot: typeof picked[number]): Slot[] => paid && asset === 'clip' && shot.cast
        ? [{ itemKey: `shot:${shot.id}:${asset}:wardrobe:check`, band: 'wardrobeCheck', tag: shot.ordinal }] : [];
      if (action === 'clip-checks' || action === 'end-keyframe-checks') {
        // the checks, then each wardrobe call in item order
        const estimates = [...picked.map(check), ...picked.flatMap(wardrobe)];
        return { context, action, itemIds: picked.map(({ id }) => id), estimates, progressTotal: picked.length, reserved: paid ? estimates : [] };
      }
      const primary = (shot: typeof picked[number]): Slot => ({ itemKey: `shot:${shot.id}:${asset}`, band: primaryBand, tag: shot.ordinal });
      // the primaries, then each item's check and its wardrobe call in item order
      const chained = paid ? picked.flatMap((shot) => [check(shot), ...wardrobe(shot)]) : [];
      const estimates = [...picked.map(primary), ...chained];
      return { context, action, itemIds: picked.map(({ id }) => id), estimates, progressTotal: picked.length, reserved: estimates };
    },
  };
}

const CASES: Case[] = (['mock', 'fal'] as const).flatMap((provider) => [
  referenceCase(provider, true),
  referenceCase(provider, false),
  shotCase(provider, 'keyframes'),
  shotCase(provider, 'end-keyframes'),
  shotCase(provider, 'clips'),
  shotCase(provider, 'clips', 'second-first'),
  shotCase(provider, 'clip-checks'),
  shotCase(provider, 'clip-checks', 'second-first'),
  shotCase(provider, 'end-keyframe-checks'),
]);

describe('call chain of a batch', () => {
  it.each(CASES.map((item) => [`${item.provider}: ${item.name}`, item] as const))('%s: plan, progress, and reservations agree', async (_name, item) => {
    const { context, action, itemIds, estimates, progressTotal, reserved } = await item.build();
    useProvider(context, item.provider);
    const planned = plan(context, action, itemIds);
    // (a) the stored estimate array, slot by slot
    expect(planned.estimates).toEqual(estimates.map(({ band, tag }) => priced(band, tag)));
    const job = enqueuePipelinePlan(context.db, context.project.id, action, planned, 'explicit');
    // (b) one unit of progress per item
    expect(job.progressTotal).toBe(progressTotal);
    expect((job.input as { estimates: unknown }).estimates).toEqual(estimates.map(({ band, tag }) => priced(band, tag)));
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)?.status, JSON.stringify(getJob(context.db, job.id)?.error)).toBe('complete');
    // (c) every reservation holds the estimate planned for its call; a wardrobe row keeps its own kind
    const rows = context.db.prepare(`
      SELECT a.item_key AS itemKey, s.estimated_usd_micros AS estimated, s.operation AS operation, s.kind AS kind
      FROM generation_attempts a JOIN spend_entries s ON s.id = a.reservation_id AND s.state = 'reserved'
      WHERE a.job_id = ? ORDER BY a.item_key, a.attempt
    `).all(job.id);
    const expected = reserved.map(({ itemKey, band, tag }) => ({ itemKey, estimated: BAND[band] + tag, operation: operationOf(band), kind: band === 'wardrobeCheck' ? band : operationOf(band) }))
      .sort((a, b) => (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
    expect(rows).toEqual(expected);
  });
});
