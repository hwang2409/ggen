import fsp from 'node:fs/promises';
import { serve } from './support/listen.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { predatesNeutralPropRule } from '../src/shared/prop-reference';
import { styleFromSeed } from '../src/shared/style';
import { sampleBible, sampleShotList } from '../src/shared/schema/fixtures';
import type { BibleInput, ShotListInput } from '../src/shared/schema';
import { withNamedCast } from '../src/server/pipeline/shot-list';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { createAssetRepository, createDocumentRepository, createProjectRepository } from '../src/server/db/repositories';
import { JobRegistry, JobWorker, getJob, missingApprovedClips, registerAssemblyHandler, releaseReservedAttempts, runGeneration } from '../src/server/jobs';
import { activeReservationsForJob, assertActiveReservation, getSpendSummary } from '../src/server/spend';
import { enqueueAssemblyAction, enqueuePipelinePlan, planPipelineAction, registerPipelineHandler } from '../src/server/pipeline/orchestrator';
import type { PipelineAction } from '../src/shared/actions';
import { styleReferenceIssues } from '../src/server/pipeline/style-reference';
import { approveCharacterAsset, approveShotAsset, isAssetSourceCurrent, planCharacterReferenceStaleness, setDocumentStatus } from '../src/server/pipeline/staleness';
import { MockProvider } from '../src/server/providers/mock';
import { ProviderTerminalError, type CostEstimate, type GenerationProvider, type GenerationRequest, type SubmittedGeneration } from '../src/server/providers/types';
import { LlmSchemaError } from '../src/server/providers/fal/llm';
import { buildPrompt } from '../src/server/providers/fal/prompts';
import { createApp } from '../src/server';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const roots: string[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

function setup(
  providerMode: 'mock' | 'fal' = 'mock',
  provider?: GenerationProvider,
  createMock?: (context: { db: ReturnType<typeof openDatabase>; storage: ReturnType<typeof createAssetStorage> }) => GenerationProvider,
  styleReference?: string,
) {
  const root = path.join(os.tmpdir(), `pipeline-${crypto.randomUUID()}`);
  roots.push(root);
  const db = openDatabase(path.join(root, 'db.sqlite'));
  databases.push(db);
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A detective meets her double at midnight.', providerMode, targetSeconds: 12, styleReference });
  const storage = createAssetStorage(db, path.join(root, 'assets'));
  const mock = createMock?.({ db, storage }) ?? new MockProvider();
  const registry = new JobRegistry();
  const pipeline = { providers: { mock, fal: provider ?? mock }, storage };
  registerPipelineHandler(registry, pipeline);
  registerAssemblyHandler(registry, path.join(root, 'assets'));
  const worker = new JobWorker(db, registry);
  return { db, project, storage, worker, root, pipeline };
}

function enqueuePipelineAction(
  context: ReturnType<typeof setup>,
  action: PipelineAction,
  itemIds?: string[],
) {
  if (action === 'assembly') return enqueueAssemblyAction(context.db, context.project.id, 1, itemIds);
  const plan = planPipelineAction(context.db, context.pipeline, context.project.id, action, action === 'bible' || action === 'character-references' ? undefined : 1, itemIds)!;
  return enqueuePipelinePlan(context.db, context.project.id, action, plan, itemIds === undefined ? 'default' : 'explicit');
}

async function run(worker: JobWorker, db: ReturnType<typeof openDatabase>, jobId: string) {
  expect(await worker.runOnce()).toBe(true);
  const job = getJob(db, jobId)!;
  expect(job.status, JSON.stringify(job.error)).toBe('complete');
  return job;
}

function approveLatestDocument(db: ReturnType<typeof openDatabase>, projectId: string, kind: 'bible' | 'script' | 'shot_list') {
  const document = createDocumentRepository(db).list(projectId, createProjectRepository(db).get(projectId)!.latestEpisode.id, kind).at(-1)!;
  setDocumentStatus(db, document.id, 'approved');
  return document;
}

function approvedBibleContent(context: ReturnType<typeof setup>) {
  const bible = createDocumentRepository(context.db).list(context.project.id, null, 'bible').find((document) => document.status === 'approved');
  if (bible?.kind !== 'bible') throw new Error('expected an approved bible');
  return bible.content;
}

/** Approve a new bible whose lead wears something else. */
function approveChangedBible(context: ReturnType<typeof setup>, wardrobe = 'a rain-dark trench coat') {
  const content = approvedBibleContent(context);
  const [lead, ...cast] = content.characters;
  const changed = createDocumentRepository(context.db).create(context.project.id, { kind: 'bible', content: { ...content, characters: [{ ...lead, wardrobe }, ...cast] } });
  setDocumentStatus(context.db, changed.id, 'approved');
}

async function prepareThroughShots(context: ReturnType<typeof setup>) {
  for (const [action, kind] of [['bible', 'bible'], ['script', 'script'], ['shot-list', 'shot_list']] as const) {
    const job = enqueuePipelineAction(context, action);
    await run(context.worker, context.db, job.id);
    approveLatestDocument(context.db, context.project.id, kind);
  }
}

async function approveGeneratedAssets(context: ReturnType<typeof setup>, action: 'character-references' | 'keyframes' | 'clips') {
  const job = enqueuePipelineAction(context, action);
  await run(context.worker, context.db, job.id);
  const assets = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, action === 'character-references' ? 'character_ref' : action === 'keyframes' ? 'keyframe' : 'clip');
  for (const asset of assets) {
    if (action === 'character-references') approveCharacterAsset(context.db, asset.characterId!, asset.id);
    else approveShotAsset(context.db, asset.shotId!, asset.id, action === 'keyframes' ? 'keyframe' : 'clip');
  }
  return { job, assets };
}

describe('legacy prop references', () => {
  const lamp = { slug: 'lamp', name: 'Lamp', description: 'A lamp that glows green.' };
  const radio = { slug: 'radio', name: 'Radio', description: 'A radio that sparks.', neutralAppearance: 'A wooden case with two brass knobs.' };

  function approveProps({ db, project }: ReturnType<typeof setup>, props: BibleInput['props']) {
    const bible = createDocumentRepository(db).create(project.id, { kind: 'bible', content: { ...sampleBible, props } });
    setDocumentStatus(db, bible.id, 'approved');
  }

  function propId({ db, project }: ReturnType<typeof setup>, slug: string): string {
    return (db.prepare("SELECT id FROM characters WHERE project_id = ? AND kind = 'prop' AND slug = ?").get(project.id, slug) as { id: string }).id;
  }

  function pricedFal(options: { rejectedKind?: GenerationRequest['kind']; onSubmit?: (request: GenerationRequest) => void } = {}) {
    const mock = new MockProvider();
    const submit = vi.fn<GenerationProvider['submit']>(async (request, reservation) => {
      options.onSubmit?.(request);
      return { ...await mock.submit(request, reservation), provider: 'fal' };
    });
    return {
      name: 'fal', submit,
      async collect(submitted, status) {
        if (submitted.kind === options.rejectedKind) throw new ProviderTerminalError('Rejected by the provider’s content check.', false, 'content_rejected');
        return mock.collect(submitted, status);
      },
      estimate: (request) => ({ usdMicros: 100_000, model: 'test-fal', operation: request.kind, repair: false }),
      async poll() { return { state: 'completed' }; },
    } as const satisfies GenerationProvider;
  }

  it('has both paid reservations when the legacy prop writer is submitted', async () => {
    const atWriterSubmit = vi.fn();
    const provider = pricedFal({ onSubmit(request) {
      if (request.kind !== 'neutralAppearance') return;
      atWriterSubmit(activeReservationsForJob(context.db, job.id)
        .map(({ kind, estimateUsdMicros }) => ({ kind, estimateUsdMicros }))
        .sort((a, b) => a.kind.localeCompare(b.kind)));
    } });
    const context = setup('fal', provider);
    approveProps(context, [lamp]);
    const job = enqueuePipelineAction(context, 'character-references', [propId(context, lamp.slug)]);
    await run(context.worker, context.db, job.id);
    expect(atWriterSubmit).toHaveBeenCalledExactlyOnceWith([
      { kind: 'characterReference', estimateUsdMicros: 100_000 },
      { kind: 'neutralAppearance', estimateUsdMicros: 100_000 },
    ]);
  });

  it.each([
    { rejectedKind: 'characterReference', calls: ['neutralAppearance', 'characterReference'] },
    { rejectedKind: 'neutralAppearance', calls: ['neutralAppearance'] },
  ] as const)('refuses an unchanged legacy prop retry after $rejectedKind is rejected', async ({ rejectedKind, calls }) => {
    const provider = pricedFal({ rejectedKind });
    const context = setup('fal', provider);
    approveProps(context, [lamp]);
    const id = propId(context, lamp.slug);
    const job = enqueuePipelineAction(context, 'character-references', [id]);
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)).toMatchObject({ status: 'failed', error: { code: 'content_rejected' } });
    expect(provider.submit.mock.calls.map(([request]) => request.kind)).toEqual(calls);

    expect(() => enqueuePipelineAction(context, 'character-references', [id])).toThrow(/content check.*edit the character or prop/i);
    expect(await context.worker.runOnce()).toBe(false);
    expect(provider.submit.mock.calls.map(([request]) => request.kind)).toEqual(calls);
  });

  it('only flags the rule-2 reference whose planned prop used fallback', async () => {
    const context = setup();
    const { db, project, worker } = context;
    approveProps(context, [lamp, radio]);
    const lampId = propId(context, lamp.slug);
    const radioId = propId(context, radio.slug);
    const job = enqueuePipelineAction(context, 'character-references', [lampId, radioId]);
    await run(worker, db, job.id);
    // Rule 2 saved the job pointer, but did not copy neutral text onto the asset.
    db.prepare(`UPDATE assets SET provider = 'fal', metadata_json = json_remove(json_set(metadata_json,
      '$.propReferenceRule', 2), '$.neutralAppearance') WHERE project_id = ?`).run(project.id);
    // A later guide edit must not change which prompt was used for either image.
    approveProps(context, [{ ...lamp, neutralAppearance: 'A clear lens in a steel case.' }, { ...radio, neutralAppearance: undefined }]);
    const assets = createAssetRepository(db).list(project.id, null, 'character_ref');
    expect(assets).toHaveLength(2);
    expect(predatesNeutralPropRule(assets.find(({ characterId }) => characterId === lampId))).toBe(true);
    expect(predatesNeutralPropRule(assets.find(({ characterId }) => characterId === radioId))).toBe(false);
  });
});

describe('style references', () => {
  async function draft(reference: string) {
    const ctx = setup('mock', undefined, undefined, reference);
    const job = enqueuePipelineAction(ctx, 'bible');
    await run(ctx.worker, ctx.db, job.id);
    const doc = createDocumentRepository(ctx.db).list(ctx.project.id, ctx.project.latestEpisode.id, 'bible').at(-1)!;
    if (doc.kind !== 'bible') throw new Error('expected bible');
    return doc.content;
  }
  it('stores a resolved look with the title only in reference', async () => {
    const title = 'Cowboy Bebop';
    const content = await draft(title);
    const { reference, ...style } = content.visualRules.style!;
    expect(reference).toBe(title);
    expect(style).toMatchObject({ mode: 'anime', status: 'resolved', brief: { linework: expect.any(String) } });
    expect(JSON.stringify({ ...content, visualRules: { ...content.visualRules, style } })).not.toMatch(/cowboy|bebop/i);
    expect(style.brief).not.toEqual((await draft('Samurai Champloo')).visualRules.style?.brief);
  });
  it('regenerates an approved anime bible from the current logline and saved style brief', async () => {
    const context = setup('mock', undefined, undefined, 'Cowboy Bebop');
    const { db, project, worker } = context;
    const documents = createDocumentRepository(db);
    const style = { ...styleFromSeed(project.styleSeed), status: 'resolved' as const };
    const approved = documents.create(project.id, { kind: 'bible', content: {
      ...sampleBible,
      characters: [{ ...sampleBible.characters[0], name: 'Walter Greenwood' }],
      visualRules: { ...sampleBible.visualRules, style },
    } });
    setDocumentStatus(db, approved.id, 'approved');
    const logline = 'A gardener discovers a radio that predicts the rain.';
    createProjectRepository(db).update(project.id, { logline });

    const job = await run(worker, db, enqueuePipelineAction(context, 'bible').id);
    const regenerated = documents.list(project.id, project.latestEpisode.id, 'bible').at(-1)!;
    if (regenerated.kind !== 'bible') throw new Error('expected bible');
    expect(regenerated).toMatchObject({ status: 'draft', version: approved.version + 1 });
    expect(regenerated.content.characters[0].name).toMatch(/^(Aoi|Mei|Yuki|Sora)$/);
    expect(regenerated.content.locations[0].description).toContain('a Japanese town');
    expect(regenerated.content.premise).toBe(logline);
    expect(regenerated.content.visualRules.style).toEqual(style);

    const [request] = (job.input as { requests: GenerationRequest[] }).requests;
    expect(request.input).not.toHaveProperty('approvedBible');
    const { prompt } = buildPrompt('bible', request.input);
    expect(prompt).toContain(`Logline: ${logline}`);
    expect(prompt).not.toContain('Walter Greenwood');
    expect(prompt).not.toContain('Approved story facts');
    expect(prompt).not.toContain('Preserve approved story facts');
  });
  it('allows ordinary title words but identifies franchise terms', () => {
    const style = { ...styleFromSeed({ mode: 'anime', reference: 'One Piece' }), avoidTerms: ['Spike Spiegel'] };
    const character = { ...sampleBible.characters[0], description: 'A detective with one silver earring.' };
    const bible = { ...sampleBible, characters: [character], visualRules: { ...sampleBible.visualRules, style } };

    expect(styleReferenceIssues(style, bible)).toEqual([]);
    expect(styleReferenceIssues(style, { ...bible, characters: [{ ...character, name: 'Spike Spiegel' }] }))
      .toEqual(['/characters/0/name: remove "Spike Spiegel"']);
    expect(styleReferenceIssues(style, { ...bible, characters: [{ ...character, wardrobe: 'A ONE-PIECE jacket.' }] }))
      .toEqual(['/characters/0/wardrobe: remove "One Piece"']);
    expect(styleReferenceIssues(style, { shots: [{ ...sampleShotList.shots[0], endState: 'Spike Spiegel ends at the door.' }] }))
      .toEqual(['/shots/0/endState: remove "Spike Spiegel"']);
  });
  it('stores the built-in brief and notice flag for an unknown title', async () => {
    const content = await draft('unknown anime');
    expect(content.visualRules.style).toEqual({ ...styleFromSeed({ mode: 'anime', reference: 'unknown anime' }), status: 'unrecognized', avoidTerms: [] });
  });
});

describe('microdrama pipeline', () => {
  it('runs the complete mock flow through real ffmpeg assembly without network', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network is forbidden in pipeline tests'); }));
    const context = setup();
    await prepareThroughShots(context);
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')[0]).toMatchObject({
      content: { visualRules: { style: { mode: 'anime', brief: expect.objectContaining({ shading: expect.any(String) }) } } },
    });
    for (const action of ['character-references', 'keyframes', 'clips'] as const) {
      const { job } = await approveGeneratedAssets(context, action);
      const requests = (job.input as { requests: GenerationRequest[] }).requests;
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) expect(request.input).toMatchObject({ mediaProfile: 'anime' });
    }
    const assembly = enqueuePipelineAction(context, 'assembly');
    expect(assembly.type).toBe('assemble');
    await run(context.worker, context.db, assembly.id);
    const assets = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id);
    expect(assets.filter(({ kind }) => kind === 'episode')).toHaveLength(1);
    expect(assets.filter(({ kind }) => kind === 'subtitle')).toHaveLength(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  }, 30_000);

  type Change = (context: ReturnType<typeof setup>) => { retiredOrdinal?: number; staleSlugs: string[] };
  const changes: Array<{ name: string; change: Change }> = [{
    name: 'a script change and a shorter shot list regenerate every listed shot and assemble only current shots',
    change: (context) => {
      const documents = createDocumentRepository(context.db);
      const script = documents.list(context.project.id, context.project.latestEpisode.id, 'script').at(-1)!;
      if (script.kind !== 'script') throw new Error('expected script');
      setDocumentStatus(context.db, documents.create(context.project.id, { kind: 'script', episodeId: context.project.latestEpisode.id, content: { ...script.content, title: 'script v2' } }).id, 'approved');
      const shotList = documents.list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
      if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
      setDocumentStatus(context.db, documents.create(context.project.id, { kind: 'shot_list', episodeId: context.project.latestEpisode.id, content: { ...shotList.content, shots: shotList.content.shots.slice(0, -1) } }).id, 'approved');
      return { retiredOrdinal: shotList.content.shots.at(-1)!.ordinal, staleSlugs: [] };
    },
  }, {
    name: 'a bible change regenerates the stale character and prop references, then every keyframe follows them',
    change: (context) => {
      const documents = createDocumentRepository(context.db);
      const bible = documents.list(context.project.id, context.project.latestEpisode.id, 'bible').at(-1)!;
      if (bible.kind !== 'bible') throw new Error('expected bible');
      const [lead, ...cast] = bible.content.characters;
      const [prop, ...props] = bible.content.props ?? [];
      setDocumentStatus(context.db, documents.create(context.project.id, { kind: 'bible', content: {
        ...bible.content,
        characters: [{ ...lead, wardrobe: 'a rain-dark trench coat' }, ...cast],
        props: [{ ...prop, description: 'a frayed amber scarf' }, ...props],
      } }).id, 'approved');
      // the bible change stales the script and shot list; the writer re-approves them unchanged
      approveLatestDocument(context.db, context.project.id, 'script');
      approveLatestDocument(context.db, context.project.id, 'shot_list');
      return { staleSlugs: [lead.slug, prop.slug] };
    },
  }];

  it.each(changes)('$name', async ({ change }) => {
    const context = setup();
    await prepareThroughShots(context);
    for (const action of ['character-references', 'keyframes', 'clips'] as const) await approveGeneratedAssets(context, action);
    const { retiredOrdinal, staleSlugs } = change(context);
    const shotRows = () => context.db.prepare('SELECT id, ordinal, content_json, approved_clip_asset_id FROM shots WHERE project_id = ? ORDER BY ordinal').all(context.project.id) as Array<{ id: string; ordinal: number; content_json: string; approved_clip_asset_id: string }>;
    const currentOrdinals = shotRows().map(({ ordinal }) => ordinal).filter((ordinal) => ordinal !== retiredOrdinal);
    const characterIds = (db: typeof context.db, slugs: string[]) => (db.prepare(`SELECT id FROM characters WHERE project_id = ? AND slug IN (${slugs.map(() => '?').join(',')}) ORDER BY id`)
      .all(context.project.id, ...slugs) as Array<{ id: string }>).map(({ id }) => id);

    // a restart reads the same state from the database
    const reopened = openDatabase(path.join(context.root, 'db.sqlite'));
    databases.push(reopened);
    expect(missingApprovedClips(reopened, context.project.id, context.project.latestEpisode.id).map(({ ordinal }) => ordinal), 'every current shot needs a new clip').toEqual(currentOrdinals);
    expect([...planPipelineAction(reopened, context.pipeline, context.project.id, 'character-references', undefined)!.resolvedItemIds].sort(), 'stale references are regenerable')
      .toEqual(characterIds(reopened, staleSlugs));
    const refused = enqueuePipelineAction(context, 'assembly');
    expect(await context.worker.runOnce()).toBe(true);
    expect(JSON.stringify(getJob(context.db, refused.id)!.error), 'assembly names every current shot without a current clip')
      .toContain(`missing approved clips for shots: ${currentOrdinals.join(', ')}`);

    if (staleSlugs.length) {
      const before = new Set(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'character_ref').map(({ id }) => id));
      const first = enqueuePipelineAction(context, 'character-references');
      expect(enqueuePipelineAction(context, 'character-references').id, 'a duplicate request joins the running job').toBe(first.id);
      await run(context.worker, context.db, first.id);
      const fresh = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'character_ref').filter(({ id }) => !before.has(id));
      expect(fresh.map(({ characterId }) => characterId).sort(), 'one new reference per stale entity').toEqual(characterIds(context.db, staleSlugs));
      for (const asset of fresh) expect(approveCharacterAsset(context.db, asset.characterId!, asset.id)).toBe('updated');
      expect(context.db.prepare('SELECT count(*) AS count FROM characters WHERE project_id = ? AND stale_at IS NOT NULL').get(context.project.id), 'approval clears staleness').toEqual({ count: 0 });
    }
    expect(planPipelineAction(context.db, context.pipeline, context.project.id, 'keyframes', 1)!.resolvedItemIds, 'stale current shots are regenerable').toHaveLength(currentOrdinals.length);
    const { assets: keyframes } = await approveGeneratedAssets(context, 'keyframes');
    const approvedRefs = new Map((context.db.prepare('SELECT slug, approved_asset_id FROM characters WHERE project_id = ?').all(context.project.id) as Array<{ slug: string; approved_asset_id: string }>).map((row) => [row.slug, row.approved_asset_id]));
    for (const shot of shotRows().filter(({ ordinal }) => ordinal !== retiredOrdinal)) {
      const content = JSON.parse(shot.content_json) as { castSlugs: string[]; propSlugs?: string[] };
      const keyframe = keyframes.find(({ shotId, staleAt }) => shotId === shot.id && staleAt === null)!;
      expect((keyframe.metadata as { referenceAssetIds: string[] }).referenceAssetIds, `shot ${shot.ordinal} keyframe uses the approved references`)
        .toEqual(expect.arrayContaining([...content.castSlugs, ...(content.propSlugs ?? [])].map((slug) => approvedRefs.get(slug))));
    }
    await approveGeneratedAssets(context, 'clips');
    expect(missingApprovedClips(context.db, context.project.id, context.project.latestEpisode.id).map(({ ordinal }) => ordinal)).toEqual([]);
    const assembly = enqueuePipelineAction(context, 'assembly');
    await run(context.worker, context.db, assembly.id);
    const episode = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'episode').at(-1)!;
    expect((episode.metadata as { sourceClipAssetIds: string[] }).sourceClipAssetIds, 'the episode holds every current shot and no retired shot')
      .toEqual(shotRows().filter(({ ordinal }) => ordinal !== retiredOrdinal).map(({ approved_clip_asset_id }) => approved_clip_asset_id));
  }, 60_000);

  it('keeps an insert current with no reference assets and draws it in a mixed keyframe batch', async () => {
    const context = setup();
    const { db, project, pipeline } = context;
    await prepareThroughShots(context);
    const documents = createDocumentRepository(db);
    const shotList = documents.list(project.id, project.latestEpisode.id, 'shot_list').at(-1)!;
    if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
    const [first, ...rest] = shotList.content.shots;
    const insert = { ...first, castSlugs: [], propSlugs: [], framing: 'macro', action: 'Water ripples.', continuityNotes: 'Same reflections.', imagePrompt: 'Still water catches the light.' };
    const saveShots = (shots: typeof rest) => setDocumentStatus(db, documents.create(project.id, {
      kind: 'shot_list', episodeId: project.latestEpisode.id, content: { ...shotList.content, shots },
    }).id, 'approved');
    saveShots([insert, ...rest]);
    const { id: insertId } = db.prepare('SELECT id FROM shots WHERE project_id = ? AND ordinal = ?').get(project.id, insert.ordinal) as { id: string };
    const single = planPipelineAction(db, pipeline, project.id, 'keyframes', 1, [insertId])!;
    expect(single.requests).toEqual([expect.objectContaining({ kind: 'keyframe', input: expect.objectContaining({ referenceAssets: [] }) })]);
    expect(single.estimates).toMatchObject([{ usdMicros: 0 }]);
    expect(() => planPipelineAction(db, pipeline, project.id, 'keyframes', 1)).toThrow(/needs an approved current (prop )?reference/);

    await approveGeneratedAssets(context, 'character-references');
    const { job, assets } = await approveGeneratedAssets(context, 'keyframes');
    expect(job.progressTotal).toBe(rest.length + 1);
    expect(assets).toHaveLength(rest.length + 1);
    const keyframe = assets.find((asset) => asset.shotId === insertId)!;
    expect(keyframe).toMatchObject({ staleAt: null, metadata: { referenceAssetIds: [], shotFingerprint: expect.any(String), styleFingerprint: expect.any(String) } });
    expect(assets.some((asset) => (asset.metadata as { referenceAssetIds: string[] }).referenceAssetIds.length > 0)).toBe(true);
    expect(isAssetSourceCurrent(db, keyframe.id)).toBe(true);
    expect(planPipelineAction(db, pipeline, project.id, 'clips', 1, [insertId])!.resolvedItemIds).toEqual([insertId]);

    saveShots([{ ...insert, imagePrompt: 'Moonlight on the water.' }, ...rest]);
    expect(isAssetSourceCurrent(db, keyframe.id)).toBe(false);
    expect(approveShotAsset(db, insertId, keyframe.id, 'keyframe')).toBe('stale_source');
  }, 20_000);

  it('publishes a stale keyframe when the shot list changes that shot during the provider await', async () => {
    let changeShot = () => {};
    const context = setup('mock', undefined, () => {
      const base = new MockProvider();
      return {
        name: 'mock',
        estimate: (request) => base.estimate(request),
        submit: (request, options) => base.submit(request, options),
        poll: (submitted) => base.poll(submitted),
        collect: async (submitted, status) => {
          const result = await base.collect(submitted, status);
          if (submitted.request.kind === 'keyframe') changeShot();
          return result;
        },
      };
    });
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    const documents = createDocumentRepository(context.db);
    const shotList = documents.list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
    if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
    const shot = context.db.prepare('SELECT id FROM shots WHERE project_id = ? AND ordinal = ?').get(context.project.id, shotList.content.shots[0].ordinal) as { id: string };
    changeShot = () => {
      changeShot = () => {};
      const shots = shotList.content.shots.map((entry, index) => index === 0 ? { ...entry, action: 'changed during the provider await' } : entry);
      setDocumentStatus(context.db, documents.create(context.project.id, { kind: 'shot_list', episodeId: context.project.latestEpisode.id, content: { ...shotList.content, shots } }).id, 'approved');
    };
    const job = enqueuePipelineAction(context, 'keyframes', [shot.id]);
    await run(context.worker, context.db, job.id);
    const [keyframe] = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe');
    expect(approveShotAsset(context.db, shot.id, keyframe.id, 'keyframe'), 'a keyframe of the old shot content cannot be approved').toBe('stale_source');
    expect(keyframe.staleAt).not.toBeNull();
  }, 30_000);

  it('drops a queued end keyframe without reserving or submitting when its start frame or end state changes', async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    const shot = context.db.prepare("SELECT id FROM shots WHERE project_id = ? AND json_extract(content_json, '$.endState') IS NOT NULL").get(context.project.id) as { id: string };
    const attempts = (jobId: string) => context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(jobId);
    const reservations = (jobId: string) => context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(jobId);
    const endKeyframes = () => createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'end_keyframe');
    // each change is prepared before the job is queued and applied after, while the job waits
    const changes: Array<() => Promise<() => void>> = [
      async () => {
        const job = enqueuePipelineAction(context, 'keyframes', [shot.id]);
        await run(context.worker, context.db, job.id);
        const keyframe = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').filter((asset) => asset.shotId === shot.id).at(-1)!;
        return () => expect(approveShotAsset(context.db, shot.id, keyframe.id, 'keyframe'), 'a new start keyframe').toBe('updated');
      },
      async () => {
        const shotList = createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
        if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
        const shots = shotList.content.shots.map((entry) => entry.endState ? { ...entry, endState: 'The lead ends at the far railing.' } : entry);
        const edited = createDocumentRepository(context.db).create(context.project.id, { kind: 'shot_list', episodeId: context.project.latestEpisode.id, content: { shots } });
        // only the end state changes: the start keyframe stays current
        return () => setDocumentStatus(context.db, edited.id, 'approved');
      },
    ];
    for (const prepare of changes) {
      const apply = await prepare();
      const job = enqueuePipelineAction(context, 'end-keyframes', [shot.id]);
      apply();
      await run(context.worker, context.db, job.id);
      expect(attempts(job.id), 'no provider attempt for a changed source').toEqual({ count: 0 });
      expect(reservations(job.id), 'no reservation for a changed source').toEqual({ count: 0 });
      expect(endKeyframes()).toEqual([]);
    }
    // with nothing changed, the same job draws the end keyframe
    const job = enqueuePipelineAction(context, 'end-keyframes', [shot.id]);
    await run(context.worker, context.db, job.id);
    expect(endKeyframes()).toHaveLength(1);
  }, 30_000);

  it('skips a queued default item once another current version of it exists, without reserving or submitting', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const references = () => createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'character_ref');
    const characterIds = (context.db.prepare('SELECT id FROM characters WHERE project_id = ? ORDER BY created_at').all(context.project.id) as Array<{ id: string }>).map(({ id }) => id);
    const queued = enqueuePipelineAction(context, 'character-references');
    // another version of the first reference becomes current while the default job waits
    const other = await context.storage.put(Buffer.from('reference'), { projectId: context.project.id, characterId: characterIds[0], kind: 'character_ref', mime: 'image/png', provider: 'mock' });
    await run(context.worker, context.db, queued.id);
    expect(references().filter((asset) => asset.characterId === characterIds[0]).map(({ id }) => id), 'no second version of a reference that is already current').toEqual([other.id]);
    for (const id of characterIds.slice(1)) expect(references().filter((asset) => asset.characterId === id), 'every other reference is drawn').toHaveLength(1);
  }, 30_000);

  it('skips a queued keyframe without reserving once its shot list is no longer approved', async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    const shotList = createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
    const shot = context.db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal').get(context.project.id) as { id: string };
    const queued = enqueuePipelineAction(context, 'keyframes', [shot.id]);
    setDocumentStatus(context.db, shotList.id, 'draft');
    await run(context.worker, context.db, queued.id);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe')).toEqual([]);
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id)).toEqual({ count: 0 });
  }, 30_000);

  it('skips a queued keyframe without reserving or submitting once an approved shot-list edit changes its shot', async () => {
    const submitted: GenerationRequest['kind'][] = [];
    const context = setup('mock', undefined, () => {
      const base = new MockProvider();
      return {
        name: 'mock',
        estimate: (request) => base.estimate(request),
        submit: (request, options) => { submitted.push(request.kind); return base.submit(request, options); },
        poll: (job) => base.poll(job),
        collect: (job, status) => base.collect(job, status),
      };
    });
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    submitted.length = 0;
    const documents = createDocumentRepository(context.db);
    const shotList = documents.list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
    if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
    const shot = context.db.prepare('SELECT id FROM shots WHERE project_id = ? AND ordinal = ?').get(context.project.id, shotList.content.shots[0].ordinal) as { id: string };
    const queued = enqueuePipelineAction(context, 'keyframes', [shot.id]);
    // only the shot's image prompt changes: its cast, references, and the style stay what the plan used
    const shots = shotList.content.shots.map((entry, index) => index === 0 ? { ...entry, imagePrompt: 'Moonlight on the water.' } : entry);
    setDocumentStatus(context.db, documents.create(context.project.id, { kind: 'shot_list', episodeId: context.project.latestEpisode.id, content: { ...shotList.content, shots } }).id, 'approved');
    const job = await run(context.worker, context.db, queued.id);
    expect(submitted, 'nothing is sent to the provider for the old shot content').toEqual([]);
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(queued.id), 'no attempt').toEqual({ count: 0 });
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id), 'nothing reserved or settled').toEqual({ count: 0 });
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe')).toEqual([]);
    // the job completes with nothing done; the skipped shot fails nothing
    expect(job).toMatchObject({ status: 'complete', error: null, result: null, reservedUsdMicros: 0, items: [] });
  }, 30_000);

  it('runs a queued clip planned before style snapshots only while the series is still photoreal', async () => {
    for (const [mode, clipsMade] of [['photoreal', 1], ['anime', 0]] as const) {
      const context = setup();
      context.db.prepare('UPDATE projects SET style_mode = ? WHERE id = ?').run(mode, context.project.id);
      await prepareThroughShots(context);
      await approveGeneratedAssets(context, 'character-references');
      const { assets: [keyframe] } = await approveGeneratedAssets(context, 'keyframes');
      const queued = enqueuePipelineAction(context, 'clips', [keyframe.shotId!]);
      // a clip plan from before style snapshots has no visual rules
      context.db.prepare("UPDATE jobs SET input_json = json_remove(input_json, '$.requests[0].input.visualRules') WHERE id = ?").run(queued.id);
      await run(context.worker, context.db, queued.id);
      const clips = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip');
      expect(clips, mode).toHaveLength(clipsMade);
      expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id), 'no reservation for a skipped clip').toEqual({ count: clipsMade ? expect.any(Number) : 0 });
    }
  }, 60_000);

  it('refuses item ids for the writing and captions actions', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const shot = context.db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal').get(context.project.id) as { id: string };
    for (const action of ['bible', 'script', 'shot-list', 'captions'] as const) {
      expect(() => planPipelineAction(context.db, context.pipeline, context.project.id, action, action === 'bible' ? undefined : 1, [shot.id]), action)
        .toThrow(`${action} does not accept itemIds`);
    }
  }, 30_000);

  it('plans a style draft from the approved bible, and fails it once that bible changes before it runs', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const approved = approvedBibleContent(context);
    const plan = planPipelineAction(context.db, context.pipeline, context.project.id, 'bible', undefined, undefined, { mode: 'anime', reference: 'Cowboy Bebop' })!;
    expect(plan.requests[0]).toMatchObject({ kind: 'bible', input: { styleOnly: approved, resolveStyle: true } });
    const queued = enqueuePipelinePlan(context.db, context.project.id, 'bible', plan, 'explicit');
    approveChangedBible(context);
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, queued.id)).toMatchObject({ status: 'failed', error: { message: 'the approved bible changed; start a new style draft' } });
  }, 30_000);

  it('skips a queued script without reserving once the bible it was planned from changes', async () => {
    const context = setup();
    await run(context.worker, context.db, enqueuePipelineAction(context, 'bible').id);
    approveLatestDocument(context.db, context.project.id, 'bible');
    const queued = enqueuePipelineAction(context, 'script');
    approveChangedBible(context);
    await run(context.worker, context.db, queued.id);
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'script')).toEqual([]);
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id)).toEqual({ count: 0 });
  }, 30_000);

  it('skips a queued reference or keyframe once the bible changes the character it draws', async () => {
    for (const action of ['character-references', 'keyframes'] as const) {
      const context = setup();
      await prepareThroughShots(context);
      await approveGeneratedAssets(context, 'character-references');
      const lead = context.db.prepare('SELECT id FROM characters WHERE project_id = ? AND slug = ?').get(context.project.id, approvedBibleContent(context).characters[0].slug) as { id: string };
      const shot = context.db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal').get(context.project.id) as { id: string };
      const queued = enqueuePipelineAction(context, action, [action === 'keyframes' ? shot.id : lead.id]);
      approveChangedBible(context);
      // the bible change stales the script and shot list; they are re-approved unchanged
      approveLatestDocument(context.db, context.project.id, 'script');
      approveLatestDocument(context.db, context.project.id, 'shot_list');
      await run(context.worker, context.db, queued.id);
      expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id), action).toEqual({ count: 0 });
    }
  }, 60_000);

  it('skips a queued clip without reserving once a newer keyframe of its shot is approved', async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    const { assets: [keyframe] } = await approveGeneratedAssets(context, 'keyframes');
    const shotId = keyframe.shotId!;
    await run(context.worker, context.db, enqueuePipelineAction(context, 'keyframes', [shotId]).id);
    const newer = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').filter((asset) => asset.shotId === shotId).at(-1)!;
    const queued = enqueuePipelineAction(context, 'clips', [shotId]);
    expect(approveShotAsset(context.db, shotId, newer.id, 'keyframe')).toBe('updated');
    await run(context.worker, context.db, queued.id);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip')).toEqual([]);
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(queued.id)).toEqual({ count: 0 });
  }, 30_000);

  it('fails a queued reference whose bible now names the style reference, instead of skipping it', async () => {
    const context = setup('mock', undefined, undefined, 'Cowboy Bebop');
    await prepareThroughShots(context);
    const lead = context.db.prepare('SELECT id FROM characters WHERE project_id = ? AND slug = ?').get(context.project.id, approvedBibleContent(context).characters[0].slug) as { id: string };
    const queued = enqueuePipelineAction(context, 'character-references', [lead.id]);
    approveChangedBible(context, 'a Cowboy Bebop flight jacket');
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, queued.id)).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('remove \\"Cowboy Bebop\\"') } });
  }, 30_000);

  it('animates a clip toward the approved end keyframe, drops a queued clip whose end frame changed, and blocks a stale one', async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    const shot = context.db.prepare("SELECT id, approved_keyframe_asset_id AS keyframe FROM shots WHERE project_id = ? AND json_extract(content_json, '$.endState') IS NOT NULL").get(context.project.id) as { id: string; keyframe: string };
    const attempts = (jobId: string) => context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(jobId);
    const reservations = (jobId: string) => context.db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(jobId);
    const clips = () => createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'clip').filter((asset) => asset.shotId === shot.id);
    const drawEnd = async () => {
      await run(context.worker, context.db, enqueuePipelineAction(context, 'end-keyframes', [shot.id]).id);
      return createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'end_keyframe').at(-1)!;
    };
    const plannedEnd = (jobId: string) => (JSON.parse((context.db.prepare('SELECT input_json FROM jobs WHERE id = ?').get(jobId) as { input_json: string }).input_json) as { requests: Array<{ input: { end?: { assetId: string } } }> }).requests[0].input.end?.assetId;

    // a clip planned without an end frame, then one planned with the first, each queued before a new end frame is approved
    let approvedEnd: string | undefined;
    for (let round = 0; round < 2; round++) {
      const end = await drawEnd();
      const queued = enqueuePipelineAction(context, 'clips', [shot.id]);
      expect(plannedEnd(queued.id)).toBe(approvedEnd);
      expect(approveShotAsset(context.db, shot.id, end.id, 'end_keyframe')).toBe('updated');
      approvedEnd = end.id;
      await run(context.worker, context.db, queued.id);
      expect(attempts(queued.id), 'no provider attempt for a changed end frame').toEqual({ count: 0 });
      expect(reservations(queued.id), 'no reservation for a changed end frame').toEqual({ count: 0 });
      expect(clips()).toEqual([]);
    }

    // with nothing changed, the clip ends on the approved end frame
    const job = enqueuePipelineAction(context, 'clips', [shot.id]);
    expect(plannedEnd(job.id)).toBe(approvedEnd);
    await run(context.worker, context.db, job.id);
    const [clip] = clips();
    expect(clip.metadata).toMatchObject({ sourceAssetId: shot.keyframe, endSourceAssetId: approvedEnd });
    expect(clip.durationSeconds).toBeGreaterThan(0);
    expect(isAssetSourceCurrent(context.db, clip.id)).toBe(true);
    expect(approveShotAsset(context.db, shot.id, clip.id, 'clip')).toBe('updated');

    // an end state edit stales the approved end frame: no silent plain clip
    const shotList = createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
    if (shotList.kind !== 'shot_list') throw new Error('expected shot list');
    const shots = shotList.content.shots.map((entry) => entry.endState ? { ...entry, endState: 'The lead ends at the far railing.' } : entry);
    setDocumentStatus(context.db, createDocumentRepository(context.db).create(context.project.id, { kind: 'shot_list', episodeId: context.project.latestEpisode.id, content: { shots } }).id, 'approved');
    expect(isAssetSourceCurrent(context.db, clip.id)).toBe(false);
    expect(() => planPipelineAction(context.db, context.pipeline, context.project.id, 'clips', 1, [shot.id]))
      .toThrow(/has a stale end frame; redraw the end frame, or clear the end position$/);
  }, 60_000);

  it('deduplicates overlapping actions before reservation, submission, and publication', async () => {
    const context = setup();
    const submit = vi.fn(async (request: GenerationRequest, options: { reservationId: string }) => ({
      provider: 'mock' as const, requestId: 'one-request', kind: request.kind, reservationId: options.reservationId, request,
    }));
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'dedupe-test', operation: request.kind, repair: false }),
      submit,
      poll: async () => ({ state: 'completed' }),
      collect: async (submitted) => ({ kind: 'bible', content: sampleBible, actualUsdMicros: 8, model: 'dedupe-test', providerRequestId: submitted.requestId }),
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: provider, fal: provider }, storage: context.storage });

    const first = enqueuePipelineAction(context, 'bible');
    const second = enqueuePipelineAction(context, 'bible');
    expect(second.id).toBe(first.id);
    await run(new JobWorker(context.db, registry), context.db, first.id);

    expect(submit).toHaveBeenCalledOnce();
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(first.id)).toEqual({ count: 1 });
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')).toHaveLength(1);
  });

  it('reuses identical explicit intent and rejects a different active item set', async () => {
    const context = await setup();
    const bible = enqueuePipelineAction(context, 'bible');
    await run(context.worker, context.db, bible.id);
    const bibleId = createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')[0].id;
    setDocumentStatus(context.db, bibleId, 'approved');
    const characterIds = (context.db.prepare('SELECT id FROM characters WHERE project_id = ? ORDER BY slug')
      .all(context.project.id) as Array<{ id: string }>).map(({ id }) => id);

    const first = enqueuePipelineAction(context, 'character-references', [characterIds[0]]);
    const identical = enqueuePipelineAction(context, 'character-references', [characterIds[0]]);
    expect(identical.id).toBe(first.id);
    expect(() => enqueuePipelineAction(context, 'character-references', [characterIds[1]]))
      .toThrow('another character-references job is running for this project; retry after it finishes');
    expect((context.db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'pipeline' AND json_extract(input_json, '$.action') = 'character-references'")
      .get() as { count: number }).count).toBe(1);
  });

  it.each([
    ['keyframe', 'unchanged', false, 'updated', true],
    ['keyframe', 'before-submit', true, 'stale_source', false],
    ['keyframe', 'in-flight', true, 'stale_source', false],
    ['keyframe', 'after-publication', true, 'stale_source', false],
    ['clip', 'unchanged', false, 'updated', true],
    ['clip', 'before-submit', true, 'stale_source', false],
    ['clip', 'in-flight', true, 'stale_source', false],
    ['clip', 'after-publication', true, 'stale_source', false],
  ] as const)('%s source %s -> published stale %s, approval %s, assembly open %s', { timeout: 120_000 }, async (
    kind, timing, expectedStale, expectedApproval, expectedAssemblyOpen,
  ) => {
    let armed = false;
    let replaceSource = async () => {};
    const context = setup('mock', undefined, () => {
      const base = new MockProvider();
      const replaceOnce = async (request: GenerationRequest) => {
        if (!armed || request.kind !== kind) return;
        armed = false;
        await replaceSource();
      };
      return {
        name: 'mock',
        estimate: (request) => base.estimate(request),
        submit: async (request, options) => {
          if (timing === 'before-submit') await replaceOnce(request);
          return await base.submit(request, options);
        },
        poll: (submitted) => base.poll(submitted),
        collect: async (submitted, status) => {
          const result = await base.collect(submitted, status);
          if (timing === 'in-flight') await replaceOnce(submitted.request);
          return result;
        },
      };
    });
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    await approveGeneratedAssets(context, 'clips');
    const shot = context.db.prepare('SELECT id, ordinal, content_json FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 1')
      .get(context.project.id) as { id: string; ordinal: number; content_json: string };

    replaceSource = async () => {
      if (kind === 'clip') {
        const castSlugs = (JSON.parse(shot.content_json) as { castSlugs: string[] }).castSlugs;
        const references = castSlugs.map((slug) => (context.db.prepare('SELECT approved_asset_id AS id FROM characters WHERE project_id = ? AND slug = ?')
          .get(context.project.id, slug) as { id: string }).id);
        const replacement = await context.storage.put(Buffer.from('replacement keyframe'), {
          projectId: context.project.id, shotId: shot.id, kind: 'keyframe', provider: 'mock', mime: 'image/png',
          metadata: { referenceAssetIds: references },
        });
        expect(approveShotAsset(context.db, shot.id, replacement.id, 'keyframe')).toBe('updated');
        return;
      }
      const castSlug = (JSON.parse(shot.content_json) as { castSlugs: string[] }).castSlugs[0];
      const character = context.db.prepare('SELECT id FROM characters WHERE project_id = ? AND slug = ?')
        .get(context.project.id, castSlug) as { id: string };
      const replacement = await context.storage.put(Buffer.from('replacement character'), {
        projectId: context.project.id, characterId: character.id, kind: 'character_ref', provider: 'mock', mime: 'image/png',
      });
      expect(approveCharacterAsset(context.db, character.id, replacement.id)).toBe('updated');
    };

    armed = timing !== 'unchanged' && timing !== 'after-publication';
    const action = kind === 'keyframe' ? 'keyframes' : 'clips';
    const job = enqueuePipelineAction(context, action, [shot.id]);
    await run(context.worker, context.db, job.id);
    const assetKind = kind === 'keyframe' ? 'keyframe' : 'clip';
    const asset = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, assetKind)
      .find((candidate) => (candidate.metadata as { jobId?: string }).jobId === job.id)!;
    if (timing === 'after-publication') await replaceSource();
    const published = createAssetRepository(context.db).get(asset.id)!;
    expect(published.staleAt !== null).toBe(expectedStale);
    expect(approveShotAsset(context.db, shot.id, asset.id, assetKind)).toBe(expectedApproval);
    if (kind === 'keyframe' && expectedApproval === 'updated') await approveGeneratedAssets(context, 'clips');
    expect(missingApprovedClips(context.db, context.project.id, context.project.latestEpisode.id).map(({ ordinal }) => ordinal).length === 0).toBe(expectedAssemblyOpen);
  });

  it('does not publish a second document when recovery starts after atomic publication', async () => {
    const context = setup();
    const job = enqueuePipelineAction(context, 'bible');
    await run(context.worker, context.db, job.id);
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')).toHaveLength(1);
    context.db.prepare("UPDATE jobs SET status = 'recovering', phase = 'recovering' WHERE id = ?").run(job.id);
    await run(context.worker, context.db, job.id);
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')).toHaveLength(1);
  });

  it('enforces approval gates before a job can reserve or submit', async () => {
    const context = setup();
    expect(() => enqueuePipelineAction(context, 'script')).toThrow('bible must be approved');
    expect(() => enqueuePipelineAction(context, 'character-references')).toThrow('bible must be approved');
    expect(context.db.prepare('SELECT count(*) AS count FROM jobs').get()).toEqual({ count: 0 });
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries').get()).toEqual({ count: 0 });
  });

  it('snapshots project provider mode and rejects a browser provider override', async () => {
    const context = setup('mock');
    const first = enqueuePipelineAction(context, 'bible');
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });
    const overlapping = enqueuePipelineAction(context, 'bible');
    context.db.prepare("UPDATE jobs SET status = 'failed', phase = 'failed' WHERE id = ?").run(first.id);
    const second = enqueuePipelineAction(context, 'bible');
    expect(overlapping.id).toBe(first.id);
    expect(first.provider).toBe('mock');
    expect(second.provider).toBe('fal');
    const app = await serve(createApp({ db: context.db, assetsRoot: path.join(context.root, 'route-assets') }));
    try {
      const response = await fetch(`${app.url}/api/projects/${context.project.id}/actions/bible`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'mock' }),
      });
      expect(response.status).toBe(400);
    } finally { await app.close(); }
  });

  it('continues a partial batch and a retry reserves and submits only the missing item', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const local = new MockProvider();
    let failedOnce = false;
    const submittedSlugs: string[] = [];
    const flaky: GenerationProvider = {
      name: 'mock',
      estimate: (request) => local.estimate(request),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        if (request.kind === 'characterReference') submittedSlugs.push('prop' in request.input ? request.input.prop.slug : request.input.character.slug);
        if (request.kind === 'characterReference' && !failedOnce) {
          failedOnce = true;
          throw new Error('forced first-item failure');
        }
        return local.submit(request, options);
      },
      poll: (submitted) => local.poll(submitted),
      collect: (submitted, status) => local.collect(submitted, status),
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: flaky, fal: flaky }, storage: context.storage });
    const worker = new JobWorker(context.db, registry);
    const first = enqueuePipelineAction(context, 'character-references');
    expect(first.progressTotal).toBe(3);
    await worker.runOnce();
    const successfulAssets = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'character_ref');
    expect(successfulAssets).toHaveLength(2);
    expect(submittedSlugs).toHaveLength(3);

    const retry = enqueuePipelineAction(context, 'character-references');
    expect(retry.progressTotal).toBe(1);
    expect(retry.input).toMatchObject({ action: 'character-references', intent: 'default', itemIds: [expect.any(String)] });
    await run(worker, context.db, retry.id);
    expect(submittedSlugs).toHaveLength(4);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'character_ref')).toHaveLength(3);
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(retry.id)).toEqual({ count: 1 });
  }, 20_000);

  it('resumes a persisted provider request after process restart without submitting again', async () => {
    const context = setup();
    const firstSubmit = vi.fn(async (request: GenerationRequest, options: { reservationId: string }) => ({
      provider: 'mock' as const, requestId: 'persisted-request-1', kind: request.kind, reservationId: options.reservationId, request,
    }));
    const firstProvider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'restart-test', operation: request.kind, repair: false }),
      submit: firstSubmit,
      poll: async () => { throw new Error('simulated process stop after submit'); },
      collect: async () => { throw new Error('first process must not collect'); },
    };
    const firstRegistry = new JobRegistry();
    registerPipelineHandler(firstRegistry, { providers: { mock: firstProvider, fal: firstProvider }, storage: context.storage });
    const job = enqueuePipelineAction(context, 'bible');
    await new JobWorker(context.db, firstRegistry).runOnce();
    expect(firstSubmit).toHaveBeenCalledOnce();
    const persisted = context.db.prepare('SELECT provider_request_id, submitted_json FROM generation_attempts WHERE job_id = ?').get(job.id) as { provider_request_id: string; submitted_json: string };
    expect(persisted.provider_request_id).toBe('persisted-request-1');
    expect(JSON.parse(persisted.submitted_json)).toMatchObject({ requestId: 'persisted-request-1', request: { kind: 'bible' } });

    context.db.prepare("UPDATE jobs SET status = 'recovering', phase = 'recovering', next_attempt_at = NULL WHERE id = ?").run(job.id);
    // a source change after submission does not drop the submitted (paid) request
    context.db.prepare('UPDATE projects SET logline = ? WHERE id = ?').run('A detective meets her double at dawn.', context.project.id);
    const secondSubmit = vi.fn(async () => { throw new Error('recovery must not submit'); });
    const recoveredSubmissions: SubmittedGeneration[] = [];
    const secondProvider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'restart-test', operation: request.kind, repair: false }),
      submit: secondSubmit,
      poll: async (submitted) => { recoveredSubmissions.push(submitted); return { state: 'completed' }; },
      collect: async (submitted) => ({ kind: 'bible', content: sampleBible, actualUsdMicros: 8, model: 'restart-test', providerRequestId: submitted.requestId }),
    };
    const secondRegistry = new JobRegistry();
    const recoveredStorage = createAssetStorage(context.db, path.join(context.root, 'assets'));
    registerPipelineHandler(secondRegistry, { providers: { mock: secondProvider, fal: secondProvider }, storage: recoveredStorage });
    await run(new JobWorker(context.db, secondRegistry), context.db, job.id);
    expect(secondSubmit).not.toHaveBeenCalled();
    expect(recoveredSubmissions).toHaveLength(1);
    expect(recoveredSubmissions[0]).toMatchObject({ requestId: 'persisted-request-1', request: { kind: 'bible' } });
    expect(createDocumentRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'bible')).toHaveLength(1);
  });

  it('finalizes a recovered registered asset whose source changed before its item result was saved', async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    const shot = context.db.prepare('SELECT id, content_json, approved_keyframe_asset_id FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 1')
      .get(context.project.id) as { id: string; content_json: string; approved_keyframe_asset_id: string };
    const request: GenerationRequest = { kind: 'clip', input: {
      shot: JSON.parse(shot.content_json),
      keyframe: { assetId: shot.approved_keyframe_asset_id, localPath: context.storage.pathForTrustedAsset(shot.approved_keyframe_asset_id) },
      durationSeconds: 2,
    } };
    const job = enqueuePipelineAction(context, 'clips', [shot.id]);
    const provider = new MockProvider();
    const submit = vi.spyOn(provider, 'submit');
    await expect(runGeneration(context.db, job.id, provider, request, {
      itemKey: `shot:${shot.id}:clip`,
      onDurableTransitionForTest: (state) => { if (state === 'settled') throw new Error('simulated stop before item result'); },
    })).rejects.toThrow('simulated stop before item result');
    const attempt = context.db.prepare('SELECT result_json, provider_request_id FROM generation_attempts WHERE job_id = ?').get(job.id) as {
      result_json: string; provider_request_id: string;
    };
    const result = JSON.parse(attempt.result_json) as { file: { path: string; mime: 'video/mp4'; width: number; height: number; durationSeconds: number }; model: string };
    const registered = await context.storage.put(await fsp.readFile(result.file.path), {
      projectId: context.project.id, shotId: shot.id, kind: 'clip', provider: 'mock', model: result.model,
      mime: result.file.mime, width: result.file.width, height: result.file.height, durationSeconds: result.file.durationSeconds,
      metadata: { jobId: job.id, itemKey: `shot:${shot.id}:clip`, providerRequestId: attempt.provider_request_id, sourceAssetId: shot.approved_keyframe_asset_id },
    });
    const oldKeyframe = createAssetRepository(context.db).get(shot.approved_keyframe_asset_id)!;
    const replacement = await context.storage.put(await fsp.readFile(context.storage.pathForTrustedAsset(oldKeyframe.id)), {
      projectId: context.project.id, shotId: shot.id, kind: 'keyframe', provider: 'mock', model: 'replacement', mime: oldKeyframe.mime,
      width: oldKeyframe.width ?? undefined, height: oldKeyframe.height ?? undefined, metadata: oldKeyframe.metadata,
    });
    expect(approveShotAsset(context.db, shot.id, replacement.id, 'keyframe')).toBe('updated');
    context.db.prepare('UPDATE assets SET stale_at = NULL WHERE id = ?').run(registered.id);
    expect(createAssetRepository(context.db).get(registered.id)?.staleAt).toBeNull();
    expect((getJob(context.db, job.id)?.result as { savedItemIds?: string[] }).savedItemIds ?? []).toEqual([]);

    await run(context.worker, context.db, job.id);
    expect(submit).toHaveBeenCalledOnce();
    expect(createAssetRepository(context.db).get(registered.id)?.staleAt).not.toBeNull();
    expect(getJob(context.db, job.id)?.result).toMatchObject({ savedItemIds: [`shot:${shot.id}:clip`] });
  }, 20_000);

  it('settles charged invalid output once and reserves the repair separately', async () => {
    const context = setup();
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });
    const submittedRequests: GenerationRequest[] = [];
    const reservationIds: string[] = [];
    const job = enqueuePipelineAction(context, 'bible');
    const initialRequest: GenerationRequest = { kind: 'bible', input: { logline: context.project.logline, targetSeconds: context.project.targetSeconds } };
    const firstProvider: GenerationProvider = {
      name: 'fal',
      estimate: (request) => ({ usdMicros: 10_000, model: 'repair-test', operation: request.kind, repair: false }),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submittedRequests.push(request);
        reservationIds.push(options.reservationId);
        return { provider: 'fal', requestId: 'charged-invalid-1', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(submitted) {
        throw new LlmSchemaError({ invalidOutput: '{"premise":null}', issues: ['premise is required'], repairAllowed: true }, {
          actualUsdMicros: 7_000, providerRequestId: submitted.requestId, model: 'repair-test', usage: { costUsd: 0.007 },
        });
      },
    };
    await expect(runGeneration(context.db, job.id, firstProvider, initialRequest, {
      itemKey: 'document:bible:initial',
      onDurableTransitionForTest: (state) => { if (state === 'settled') throw new Error('simulated process stop after output settlement'); },
    })).rejects.toThrow('simulated process stop after output settlement');

    const repairProvider: GenerationProvider = {
      name: 'fal',
      estimate: (request) => ({ usdMicros: 10_000, model: 'repair-test', operation: request.kind, repair: 'repair' in request.input && Boolean(request.input.repair) }),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submittedRequests.push(request);
        reservationIds.push(options.reservationId);
        return { provider: 'fal', requestId: 'repair-2', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(submitted) {
        return { kind: 'bible', content: sampleBible, actualUsdMicros: 9_000, model: 'repair-test', providerRequestId: submitted.requestId };
      },
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: new MockProvider(), fal: repairProvider }, storage: context.storage });
    await run(new JobWorker(context.db, registry), context.db, job.id);

    expect(submittedRequests).toHaveLength(2);
    expect(submittedRequests[0]).not.toHaveProperty('input.repair');
    expect(submittedRequests[1]).toMatchObject({ input: { repair: { invalidOutput: '{"premise":null}', issues: ['premise is required'] } } });
    expect(new Set(reservationIds).size).toBe(2);
    expect(activeReservationsForJob(context.db, job.id)).toHaveLength(0);
    const settled = getSpendSummary(context.db).lineItems.filter((entry) => entry.state === 'settled');
    expect(settled.filter((entry) => entry.providerRequestId === 'charged-invalid-1')).toHaveLength(1);
    expect(settled.find((entry) => entry.providerRequestId === 'charged-invalid-1')?.actualUsdMicros).toBe(7_000);
    expect(settled.find((entry) => entry.providerRequestId === 'repair-2')?.actualUsdMicros).toBe(9_000);
    expect(getSpendSummary(context.db)).toMatchObject({ settledUsdMicros: 16_000, reservedUsdMicros: 0 });
  });

  it('repairs captions once while preserving every visual source and staling only episode outputs', { timeout: 60_000 }, async () => {
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    await approveGeneratedAssets(context, 'clips');
    const assembly = enqueuePipelineAction(context, 'assembly');
    await run(context.worker, context.db, assembly.id);

    const rows = context.db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY ordinal').all(context.project.id) as Array<Record<string, unknown> & { id: string; content_json: string }>;
    for (const row of rows) {
      const content = JSON.parse(row.content_json) as Record<string, unknown>;
      delete content.dialogue;
      delete content.subtitle;
      context.db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify(content), row.id);
    }
    const before = context.db.prepare('SELECT id, ordinal, duration_seconds, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, content_json FROM shots WHERE project_id = ? ORDER BY ordinal').all(context.project.id);
    const visualBefore = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id).filter(({ kind }) => kind === 'keyframe' || kind === 'clip');

    const first = enqueuePipelineAction(context, 'captions');
    const duplicate = enqueuePipelineAction(context, 'captions');
    expect(duplicate.id).toBe(first.id);
    await run(context.worker, context.db, first.id);

    const after = context.db.prepare('SELECT id, ordinal, duration_seconds, approved_keyframe_asset_id, approved_clip_asset_id, stale_at, content_json FROM shots WHERE project_id = ? ORDER BY ordinal').all(context.project.id) as Array<Record<string, unknown> & { content_json: string }>;
    const withoutContent = (rows: Array<Record<string, unknown> & { content_json: string }>) => rows.map((row) => {
      const value = { ...row } as Record<string, unknown>;
      delete value.content_json;
      return value;
    });
    expect(withoutContent(after)).toEqual(withoutContent(before as Array<Record<string, unknown> & { content_json: string }>));
    expect(after.some(({ content_json }) => {
      const content = JSON.parse(content_json) as { subtitle?: string; dialogue?: string };
      return Boolean(content.subtitle?.trim() || content.dialogue?.trim());
    })).toBe(true);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id).filter(({ kind }) => kind === 'keyframe' || kind === 'clip')).toEqual(visualBefore);
    expect(missingApprovedClips(context.db, context.project.id, context.project.latestEpisode.id).map(({ ordinal }) => ordinal), 'captions keep every approved clip current').toEqual([]);
    expect(createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id).filter(({ kind }) => kind === 'episode' || kind === 'subtitle').every(({ staleAt }) => staleAt !== null)).toBe(true);
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(first.id)).toEqual({ count: 1 });
    expect(activeReservationsForJob(context.db, first.id)).toHaveLength(0);
  });

  it('reuses only the exact active caption snapshot', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const first = enqueuePipelineAction(context, 'captions');
    expect(enqueuePipelineAction(context, 'captions').id).toBe(first.id);

    const row = context.db.prepare('SELECT id, content_json FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 1').get(context.project.id) as { id: string; content_json: string };
    context.db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.content_json), framing: 'changed before duplicate' }), row.id);
    expect(() => enqueuePipelineAction(context, 'captions')).toThrow('another captions job is running for this project');
    expect(context.db.prepare("SELECT count(*) AS count FROM jobs WHERE type = 'pipeline' AND json_extract(input_json, '$.action') = 'captions'").get()).toEqual({ count: 1 });
  });

  it('does not reserve or submit stale captions after a released pre-submit attempt', async () => {
    const submit = vi.fn();
    const context = setup('mock', undefined, () => {
      const base = new MockProvider();
      return { ...base, name: 'mock' as const, estimate: base.estimate.bind(base), submit: async (...args: Parameters<MockProvider['submit']>) => { submit(); return base.submit(...args); }, poll: base.poll.bind(base), collect: base.collect.bind(base) };
    });
    await prepareThroughShots(context);
    submit.mockClear();
    const job = enqueuePipelineAction(context, 'captions');
    const input = job.input as { requests: GenerationRequest[]; estimates: CostEstimate[] };
    await expect(runGeneration(context.db, job.id, context.pipeline.providers.mock as GenerationProvider, input.requests[0], {
      itemKey: 'document:captions:initial', plannedEstimate: input.estimates[0],
      onDurableTransitionForTest: (state) => { if (state === 'reserved') throw new Error('stop before submit'); },
    })).rejects.toThrow('stop before submit');
    expect(releaseReservedAttempts(context.db, job.id, 'simulated recovery')).toBe(1);
    const shot = context.db.prepare('SELECT id, content_json FROM shots ORDER BY ordinal LIMIT 1').get() as { id: string; content_json: string };
    context.db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(shot.content_json), framing: 'new source' }), shot.id);

    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)?.status).toBe('failed');
    expect(submit).not.toHaveBeenCalled();
    expect(activeReservationsForJob(context.db, job.id)).toHaveLength(0);
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(job.id)).toEqual({ count: 1 });
  });

  it.each(['submitted', 'settled'] as const)('reconciles a %s caption attempt after restart without another submit', async (crashState) => {
    const submit = vi.fn();
    let provider: GenerationProvider;
    const context = setup('mock', undefined, () => {
      const base = new MockProvider();
      provider = { name: 'mock', estimate: base.estimate.bind(base), submit: async (...args: Parameters<MockProvider['submit']>) => { submit(); return base.submit(...args); }, poll: base.poll.bind(base), collect: base.collect.bind(base) };
      return provider;
    });
    await prepareThroughShots(context);
    submit.mockClear();
    context.db.prepare("UPDATE shots SET content_json = json_remove(content_json, '$.dialogue', '$.subtitle') WHERE project_id = ?").run(context.project.id);
    const job = enqueuePipelineAction(context, 'captions');
    const input = job.input as { requests: GenerationRequest[]; estimates: CostEstimate[] };
    await expect(runGeneration(context.db, job.id, provider!, input.requests[0], {
      itemKey: 'document:captions:initial', plannedEstimate: input.estimates[0],
      onDurableTransitionForTest: (state) => { if (state === crashState) throw new Error(`stop after ${crashState}`); },
    })).rejects.toThrow(`stop after ${crashState}`);

    await run(context.worker, context.db, job.id);
    expect(submit).toHaveBeenCalledOnce();
    expect(context.db.prepare("SELECT count(*) AS count FROM generation_attempts WHERE job_id = ? AND state = 'settled'").get(job.id)).toEqual({ count: 1 });
    const published = context.db.prepare("SELECT count(*) AS count FROM shots WHERE project_id = ? AND (trim(coalesce(json_extract(content_json, '$.dialogue'), '')) <> '' OR trim(coalesce(json_extract(content_json, '$.subtitle'), '')) <> '')").get(context.project.id) as { count: number };
    expect(published.count).toBeGreaterThan(0);
  });

  it('settles one caption call but publishes nothing when a shot changes during the provider await', async () => {
    let db: ReturnType<typeof openDatabase>;
    let armed = false;
    const submit = vi.fn();
    const context = setup('mock', undefined, ({ db: database }) => {
      db = database;
      const base = new MockProvider();
      return {
        name: 'mock',
        estimate: (request) => base.estimate(request),
        submit: async (request, options) => {
          const submitted = await base.submit(request, options);
          if (request.kind === 'captions') submit();
          return submitted;
        },
        poll: async (submitted) => {
          if (armed && submitted.request.kind === 'captions') {
            armed = false;
            const row = db.prepare('SELECT id, content_json FROM shots ORDER BY ordinal LIMIT 1').get() as { id: string; content_json: string };
            db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.content_json), framing: 'changed during await' }), row.id);
          }
          return base.poll(submitted);
        },
        collect: (submitted, status) => base.collect(submitted, status),
      };
    });
    await prepareThroughShots(context);
    context.db.prepare("UPDATE shots SET content_json = json_remove(content_json, '$.dialogue', '$.subtitle') WHERE project_id = ?").run(context.project.id);
    const before = context.db.prepare('SELECT id, content_json FROM shots ORDER BY ordinal').all() as Array<{ id: string; content_json: string }>;
    armed = true;
    const job = enqueuePipelineAction(context, 'captions');
    expect(await context.worker.runOnce()).toBe(true);
    expect(getJob(context.db, job.id)?.status).toBe('failed');
    expect(submit).toHaveBeenCalledOnce();
    expect(activeReservationsForJob(context.db, job.id)).toHaveLength(0);
    const after = context.db.prepare('SELECT id, content_json FROM shots ORDER BY ordinal').all() as Array<{ id: string; content_json: string }>;
    expect(after.slice(1)).toEqual(before.slice(1));
    expect(JSON.parse(after[0].content_json)).not.toHaveProperty('subtitle');
    expect(JSON.parse(after[0].content_json)).not.toHaveProperty('dialogue');
    expect(JSON.parse(after[0].content_json)).toHaveProperty('framing', 'changed during await');
  });

  it.each(['clips', 'keyframes', 'character-references'] as const)('blocks an unchanged rejected %s request before spending, then allows an input edit', async (action) => {
    const mock = new MockProvider();
    let serial = 0;
    const submit = vi.fn<GenerationProvider['submit']>(async (request, { reservationId }) => ({
      provider: 'fal', requestId: `rejection-${++serial}`, kind: request.kind, reservationId, request,
    }));
    const provider: GenerationProvider = {
      name: 'fal', submit,
      estimate: (request) => ({ usdMicros: 100_000, model: 'test-fal', operation: request.kind, repair: false }),
      async poll() { return { state: 'completed' }; },
      async collect() { throw new ProviderTerminalError('Rejected by the provider’s content check.', false, 'content_rejected'); },
    };
    const context = setup('mock', provider, () => mock);
    const { db, project, worker } = context;
    await prepareThroughShots(context);
    if (action !== 'character-references') await approveGeneratedAssets(context, 'character-references');
    if (action === 'clips') await approveGeneratedAssets(context, 'keyframes');
    createProjectRepository(db).update(project.id, { providerMode: 'fal' });
    const table = action === 'character-references' ? 'characters' : 'shots';
    const { id } = db.prepare(`SELECT id FROM ${table} WHERE project_id = ? LIMIT 1`).get(project.id) as { id: string };
    const rejected = enqueuePipelineAction(context, action, [id]);
    await worker.runOnce();
    expect(getJob(db, rejected.id)).toMatchObject({ status: 'failed', error: { code: 'content_rejected', action: 'settle', actualUsdMicros: 100_000 } });
    expect(() => enqueuePipelineAction(context, action, [id])).toThrow(/content check.*edit/i);
    expect(submit).toHaveBeenCalledTimes(1);
    if (action === 'clips') {
      // The original run saved the flattened message only. A caption edit still cannot resend this clip.
      db.prepare(`UPDATE generation_attempts SET error_json = ? WHERE job_id = ?`).run(JSON.stringify({
        code: 'reconciled', message: 'fal rejected the request: The content could not be processed because it contained material flagged by a content checker.',
      }), rejected.id);
      db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.subtitle', 'A new caption') WHERE id = ?").run(id);
      expect(() => enqueuePipelineAction(context, action, [id])).toThrow(/content check/i);
    }
    if (action === 'character-references') {
      db.prepare("UPDATE characters SET description_json = json_set(description_json, '$.description', 'A new description') WHERE id = ?").run(id);
    } else {
      // A start keyframe of a shot with an end position leaves the action out, so its edit is the image direction.
      const field = action === 'keyframes' ? '$.imagePrompt' : '$.action';
      db.prepare(`UPDATE shots SET content_json = json_set(content_json, '${field}', 'Looks out across the water.') WHERE id = ?`).run(id);
    }
    if (action === 'clips') {
      // A visual edit also invalidates the old source frame. Draw and approve the edited shot first.
      createProjectRepository(db).update(project.id, { providerMode: 'mock' });
      const frame = enqueuePipelineAction(context, 'keyframes', [id]);
      await run(worker, db, frame.id);
      const versions = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe');
      approveShotAsset(db, id, versions.filter((asset) => asset.shotId === id).at(-1)!.id, 'keyframe');
      createProjectRepository(db).update(project.id, { providerMode: 'fal' });
    }
    enqueuePipelineAction(context, action, [id]);
    await worker.runOnce();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an end position', { endState: 'The lead ends one step closer to the camera.' }],
    ['a prop end state', { propSlugs: ['amber-scarf'], propStates: [{ slug: 'amber-scarf', state: 'Folded.', endState: 'Unfolded.' }] }],
  ] as const)('asks for an image prompt edit after a rejected start keyframe of a shot with %s, whose prompt leaves the action out', async (_, change) => {
    const mock = new MockProvider();
    let serial = 0;
    const submit = vi.fn<GenerationProvider['submit']>(async (request, { reservationId }) => ({
      provider: 'fal', requestId: `opening-rejection-${++serial}`, kind: request.kind, reservationId, request,
    }));
    const provider: GenerationProvider = {
      name: 'fal', submit,
      estimate: (request) => ({ usdMicros: 100_000, model: 'test-fal', operation: request.kind, repair: false }),
      async poll() { return { state: 'completed' }; },
      async collect() { throw new ProviderTerminalError('Rejected by the provider’s content check.', false, 'content_rejected'); },
    };
    const context = setup('mock', provider, () => mock);
    const { db, project, worker } = context;
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    const { id, content_json } = db.prepare('SELECT id, content_json FROM shots WHERE project_id = ? ORDER BY ordinal LIMIT 1').get(project.id) as { id: string; content_json: string };
    const content = JSON.parse(content_json) as Record<string, unknown>;
    delete content.endState;
    db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify({ ...content, ...change }), id);
    createProjectRepository(db).update(project.id, { providerMode: 'fal' });
    const rejected = enqueuePipelineAction(context, 'keyframes', [id]);
    await worker.runOnce();
    expect(getJob(db, rejected.id)).toMatchObject({ status: 'failed', error: { code: 'content_rejected' } });
    db.prepare("UPDATE shots SET content_json = json_set(content_json, '$.action', 'Looks out across the water.') WHERE id = ?").run(id);
    expect(() => enqueuePipelineAction(context, 'keyframes', [id])).toThrow(/content check.*\. Edit the shot image prompt before regenerating\./i);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('blocks an unchanged rejected end-frame clip, then allows a retry toward a new end keyframe with the same end state', async () => {
    const mock = new MockProvider();
    let serial = 0;
    const submit = vi.fn<GenerationProvider['submit']>(async (request, { reservationId }) => ({
      provider: 'fal', requestId: `end-rejection-${++serial}`, kind: request.kind, reservationId, request,
    }));
    const provider: GenerationProvider = {
      name: 'fal', submit,
      estimate: (request) => ({ usdMicros: 100_000, model: 'test-fal', operation: request.kind, repair: false }),
      async poll() { return { state: 'completed' }; },
      async collect() { throw new ProviderTerminalError('Rejected by the provider’s content check.', false, 'content_rejected'); },
    };
    const context = setup('mock', provider, () => mock);
    const { db, project, worker } = context;
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    const { id } = db.prepare("SELECT id FROM shots WHERE project_id = ? AND json_extract(content_json, '$.endState') IS NOT NULL").get(project.id) as { id: string };
    const reservations = (jobId: string) => db.prepare('SELECT count(*) AS count FROM spend_entries WHERE job_id = ?').get(jobId);
    const approveNewEnd = async () => {
      createProjectRepository(db).update(project.id, { providerMode: 'mock' });
      await run(worker, db, enqueuePipelineAction(context, 'end-keyframes', [id]).id);
      const end = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'end_keyframe').at(-1)!;
      expect(approveShotAsset(db, id, end.id, 'end_keyframe')).toBe('updated');
      createProjectRepository(db).update(project.id, { providerMode: 'fal' });
      return end.id;
    };
    const plannedEnd = (jobId: string) => (JSON.parse((db.prepare('SELECT input_json FROM jobs WHERE id = ?').get(jobId) as { input_json: string }).input_json) as { requests: Array<{ input: { end?: { assetId: string } } }> }).requests[0].input.end?.assetId;

    const firstEnd = await approveNewEnd();
    const rejected = enqueuePipelineAction(context, 'clips', [id]);
    expect(plannedEnd(rejected.id)).toBe(firstEnd);
    await worker.runOnce();
    expect(getJob(db, rejected.id)).toMatchObject({ status: 'failed', error: { code: 'content_rejected' } });
    expect(() => enqueuePipelineAction(context, 'clips', [id]), 'an unchanged end-frame clip cannot be resent').toThrow(/content check.*edit/i);
    expect(submit).toHaveBeenCalledTimes(1);

    // a new end frame with the same end state is a different request: the retry reaches reserve
    const secondEnd = await approveNewEnd();
    expect(secondEnd).not.toBe(firstEnd);
    let retry: ReturnType<typeof enqueuePipelineAction> | undefined;
    expect(() => { retry = enqueuePipelineAction(context, 'clips', [id]); }, 'a clip toward a new end frame is not blocked by the old rejection').not.toThrow();
    expect(plannedEnd(retry!.id)).toBe(secondEnd);
    await worker.runOnce();
    expect(reservations(retry!.id), 'the retry toward the new end frame reserves').not.toEqual({ count: 0 });
    expect(submit).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('registers collected fal provenance only after an active reservation', async () => {
    const context = setup('fal');
    await prepareThroughShots({ ...context, project: { ...context.project, providerMode: 'mock' } });
    // The setup actions were queued from the persisted fal mode, so switch before creating a focused fal provider job.
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'mock' });
    const references = await approveGeneratedAssets(context, 'character-references');
    expect(references.assets.length).toBeGreaterThan(0);
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });

    let submitted: { request: GenerationRequest; reservationId: string } | undefined;
    const falProvider: GenerationProvider = {
      name: 'fal',
      estimate(request) { return { usdMicros: 10_000, model: 'fal-test-keyframe', operation: request.kind, repair: false }; },
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submitted = { request, reservationId: options.reservationId };
        return { provider: 'fal', requestId: 'fal-provenance-1', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(value: SubmittedGeneration) {
        if (value.request.kind !== 'keyframe') throw new Error('expected keyframe');
        const mock = new MockProvider();
        const local = await mock.submit(value.request, { reservationId: 'local' });
        const generated = await mock.collect(local, { state: 'completed' });
        if (generated.kind !== 'keyframe') throw new Error('expected keyframe result');
        return { ...generated, actualUsdMicros: 10_000, model: 'fal-test-keyframe', providerRequestId: value.requestId, sourceUrl: 'https://output.invalid/keyframe.png', seed: 123 };
      },
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: new MockProvider(), fal: falProvider }, storage: context.storage });
    const worker = new JobWorker(context.db, registry);
    const shotId = (context.db.prepare('SELECT id FROM shots ORDER BY ordinal LIMIT 1').get() as { id: string }).id;
    const job = enqueuePipelineAction(context, 'keyframes', [shotId]);
    await run(worker, context.db, job.id);
    expect(submitted).toBeDefined();
    const row = createAssetRepository(context.db).list(context.project.id, context.project.latestEpisode.id, 'keyframe').at(-1)!;
    const metadata = row.metadata as Record<string, unknown>;
    expect(row).toMatchObject({ provider: 'fal', prompt: expect.any(String), seed: 123, model: 'fal-test-keyframe', sourceUrl: 'https://output.invalid/keyframe.png', costUsdMicros: 10_000 });
    expect(metadata).toMatchObject({ jobId: job.id, itemKey: `shot:${shotId}:keyframe`, providerRequestId: 'fal-provenance-1' });
    expect(metadata.referenceAssetIds).toEqual(expect.any(Array));
  }, 20_000);
});

describe('shot cast', () => {
  it('puts every character a generated shot names in its action or line into that shot\'s cast', async () => {
    const context = setup();
    // the logline the ux pass used: the mock writer names Vale in shot 4 but leaves him out of its cast
    context.db.prepare('UPDATE projects SET logline = ?, target_seconds = 45 WHERE id = ?')
      .run('A lighthouse keeper\'s parrot is the only witness to a murder, and it repeats the killer\'s last words in the keeper\'s own voice.', context.project.id);
    await prepareThroughShots(context);
    const documents = createDocumentRepository(context.db);
    const bible = documents.list(context.project.id, context.project.latestEpisode.id, 'bible').at(-1)!;
    const list = documents.list(context.project.id, context.project.latestEpisode.id, 'shot_list').at(-1)!;
    if (bible.kind !== 'bible' || list.kind !== 'shot_list') throw new Error('expected a bible and a shot list');
    const named = list.content.shots.map((shot) => bible.content.characters
      .filter(({ name }) => new RegExp(`\\b${name.split(' ')[0]}\\b`).test(`${shot.action} ${shot.dialogue ?? ''} ${shot.subtitle ?? ''}`))
      .filter(({ slug }) => !shot.castSlugs.includes(slug)).map(({ name }) => `${shot.ordinal}: ${name}`));
    expect(named.flat(), 'named characters missing from the cast').toEqual([]);
    const shot4 = context.db.prepare('SELECT content_json FROM shots WHERE project_id = ? AND ordinal = 4').get(context.project.id) as { content_json: string };
    expect(JSON.parse(shot4.content_json).castSlugs).toEqual(['lead', 'rival']);
  });

  it.each([
    ['a title is not a name', 'Dr. Lin', 'Dr. Patel steps in.', []],
    ['a form of address is not a name', 'Grandma Rose', 'Grandma knits.', []],
    ['the full name with a title still matches', 'Dr. Lin', 'Dr. Lin steps in.', ['lin']],
    ['a first word two characters share does not match', 'Celeste Vance', 'Celeste Moreau waits.', ['moreau']],
    ['a unique first word matches', 'Mara Vance', 'Mara waits.', ['lin']],
  ])('matches a named character only by a full name or a unique, non-title first word: %s', (_case, name, action, expected) => {
    const characters = [
      { slug: 'lin', name },
      { slug: 'moreau', name: name.startsWith('Celeste') ? 'Celeste Moreau' : 'Okafor Brown' },
    ] as unknown as BibleInput['characters'];
    const shot = { ...sampleShotList.shots[0], action, dialogue: undefined, subtitle: undefined, castSlugs: [], propSlugs: [] };
    expect(withNamedCast({ shots: [shot] }, { characters }).shots[0].castSlugs).toEqual(expected);
  });
});

describe('what each frame is drawn from', () => {
  // a paid harbor episode: Kenji's identity rule holds his pipe, and in one shot the lantern is off screen below the ledge
  const pipe = { slug: 'wooden-pipe', name: 'Carved Wooden Pipe', description: 'An heirloom pipe.', neutralAppearance: 'A cherry-brown briar bowl and a black mouthpiece.' };
  const lantern = { slug: 'paper-lantern', name: 'Festival Paper Lantern', description: 'A floating lantern.', neutralAppearance: 'Crimson paper over bamboo with a central unlit candle.' };
  const holdsPipe = 'Always holds his carved wooden pipe in his right hand';

  type Shot = ShotListInput['shots'][number];
  const harborShots = (lead: string, [first, second, ...rest]: Shot[]): Shot[] => [
    { ...first, castSlugs: [lead], propSlugs: ['wooden-pipe', 'paper-lantern'], propStates: [
      { slug: 'wooden-pipe', state: 'only partly in frame: the mouthpiece tip at the right edge, bowl cut off' },
      { slug: 'paper-lantern', state: 'off screen below the pier ledge' },
    ] },
    { ...second, castSlugs: [lead], propSlugs: ['paper-lantern'], propStates: [{ slug: 'paper-lantern', state: 'unlit candle on its raft' }] },
    ...rest,
  ];

  async function harbor(shotsFor = harborShots) {
    const context = setup();
    const { db, project } = context;
    const documents = createDocumentRepository(db);
    await run(context.worker, db, enqueuePipelineAction(context, 'bible').id);
    const generated = documents.list(project.id, project.latestEpisode.id, 'bible').at(-1)!;
    if (generated.kind !== 'bible') throw new Error('expected a bible');
    const [lead, ...others] = generated.content.characters;
    const bible = { ...generated.content, characters: [{ ...lead, identityRules: [...lead.identityRules, holdsPipe, 'Wears a knitted wool cap'] }, ...others], props: [pipe, lantern] };
    setDocumentStatus(db, documents.create(project.id, { kind: 'bible', content: bible }).id, 'approved');
    for (const [action, kind] of [['script', 'script'], ['shot-list', 'shot_list']] as const) {
      await run(context.worker, db, enqueuePipelineAction(context, action).id);
      approveLatestDocument(db, project.id, kind);
    }
    const list = documents.list(project.id, project.latestEpisode.id, 'shot_list').at(-1)!;
    if (list.kind !== 'shot_list') throw new Error('expected a shot list');
    const shots = shotsFor(lead.slug, list.content.shots);
    setDocumentStatus(db, documents.create(project.id, { kind: 'shot_list', episodeId: project.latestEpisode.id, content: { ...list.content, shots } }).id, 'approved');
    await approveGeneratedAssets(context, 'character-references');
    const refs = new Map((db.prepare('SELECT slug, id, approved_asset_id FROM characters WHERE project_id = ?').all(project.id) as Array<{ slug: string; id: string; approved_asset_id: string }>).map((row) => [row.slug, row]));
    const shotIds = (db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal').all(project.id) as Array<{ id: string }>).map(({ id }) => id);
    return { context, lead, refs, shotIds };
  }

  it('sends no reference image for a prop its shot state keeps off screen, and keeps one for a prop partly in frame', async () => {
    const { context, lead, refs, shotIds } = await harbor();
    const { db, project, pipeline } = context;
    const plan = planPipelineAction(db, pipeline, project.id, 'keyframes', 1, shotIds.slice(0, 2))!;
    const [offScreen, onScreen] = plan.requests as Array<Extract<GenerationRequest, { kind: 'keyframe' }>>;
    const ids = (request: typeof offScreen) => request.input.referenceAssets.map(({ assetId }) => assetId);
    expect(ids(offScreen), 'shot 1: the cast and the pipe, not the off-screen lantern').toEqual([refs.get(lead.slug)!.approved_asset_id, refs.get('wooden-pipe')!.approved_asset_id]);
    expect(ids(onScreen), 'shot 2 draws the lantern').toEqual([refs.get(lead.slug)!.approved_asset_id, refs.get('paper-lantern')!.approved_asset_id]);

    const { assets } = await approveGeneratedAssets(context, 'keyframes');
    const keyframe = assets.find(({ shotId }) => shotId === shotIds[0])!;
    expect(keyframe.prompt, 'the off-screen lantern is not named in the keyframe').not.toMatch(/Festival Paper Lantern|paper-lantern/);
    expect(keyframe.prompt).toContain('Carved Wooden Pipe');
    expect(isAssetSourceCurrent(db, keyframe.id), 'a keyframe drawn without the off-screen prop is current').toBe(true);

    // a new lantern reference stales what draws the lantern, as an untagged prop would not stale shot 1
    const lanternId = refs.get('paper-lantern')!.id;
    await run(context.worker, db, enqueuePipelineAction(context, 'character-references', [lanternId]).id);
    const fresh = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'character_ref').find(({ characterId, id }) => characterId === lanternId && id !== refs.get('paper-lantern')!.approved_asset_id)!;
    const impact = planCharacterReferenceStaleness(db, lanternId, fresh.id)!;
    const staleShots = new Set(createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe').filter(({ id }) => impact.stale.assets.keyframe.ids.includes(id)).map(({ shotId }) => shotId));
    expect([...staleShots]).toEqual([shotIds[1]]);
  }, 30_000);

  it('needs the reference of a prop that enters on screen only for the end frame, and judges that end frame by its closing state', async () => {
    const { context, lead, refs, shotIds } = await harbor((lead, [first, ...rest]) => [{ ...first, castSlugs: [lead], endState: 'The lead ends at the railing.', propSlugs: ['paper-lantern'],
      propStates: [{ slug: 'paper-lantern', state: 'off screen below the pier ledge', endState: 'rises into frame beside the lead' }] }, ...rest]);
    const { db, project, pipeline } = context;
    const lanternRef = refs.get('paper-lantern')!.approved_asset_id;
    const setLantern = (assetId: string | null) => db.prepare("UPDATE characters SET approved_asset_id = ? WHERE project_id = ? AND slug = 'paper-lantern'").run(assetId, project.id);
    setLantern(null);
    expect(() => planPipelineAction(db, pipeline, project.id, 'keyframes', 1, [shotIds[0]]), 'the start frame does not draw the lantern').not.toThrow();
    expect(() => planPipelineAction(db, pipeline, project.id, 'end-keyframes', 1, [shotIds[0]])).toThrow('shot 1 needs an approved current prop reference for Festival Paper Lantern');

    setLantern(lanternRef);
    await run(context.worker, db, enqueuePipelineAction(context, 'keyframes', [shotIds[0]]).id);
    const keyframe = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'keyframe').find(({ shotId }) => shotId === shotIds[0])!;
    expect((keyframe.metadata as { referenceAssetIds: string[] }).referenceAssetIds).toEqual([refs.get(lead.slug)!.approved_asset_id]);
    expect(approveShotAsset(db, shotIds[0], keyframe.id, 'keyframe')).toBe('updated');
    await run(context.worker, db, enqueuePipelineAction(context, 'end-keyframes', [shotIds[0]]).id);
    const end = createAssetRepository(db).list(project.id, project.latestEpisode.id, 'end_keyframe').find(({ shotId }) => shotId === shotIds[0])!;
    expect((end.metadata as { referenceAssetIds: string[] }).referenceAssetIds, 'the end frame draws the lantern').toEqual([refs.get(lead.slug)!.approved_asset_id, lanternRef]);
    expect(isAssetSourceCurrent(db, keyframe.id), 'the start frame drawn without the lantern is current').toBe(true);
    expect(isAssetSourceCurrent(db, end.id), 'the end frame drawn with the lantern is current').toBe(true);
  }, 30_000);

  it('draws the character reference without an identity rule that holds a bible prop, and keeps the rule in keyframes', async () => {
    const { context, lead, refs, shotIds } = await harbor();
    const { db } = context;
    const reference = createAssetRepository(db).get(refs.get(lead.slug)!.approved_asset_id)!;
    expect(reference.prompt).not.toMatch(/pipe/i);
    expect(reference.prompt, 'a worn item stays').toContain('Wears a knitted wool cap');
    const { assets } = await approveGeneratedAssets(context, 'keyframes');
    expect(assets.find(({ shotId }) => shotId === shotIds[1])!.prompt).toContain(holdsPipe);
  }, 30_000);
});
