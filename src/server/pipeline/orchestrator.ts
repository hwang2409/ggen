import { readFile } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { BibleInput, Document, ShotListInput } from '../../shared/schema/index.js';
import type { createAssetStorage } from '../assets/storage.js';
import {
  createAssetRepository,
  createDocumentRepository,
  createProjectRepository,
} from '../db/repositories/index.js';
import { enqueueAssemblyJob } from '../jobs/assemble.js';
import { createJob, getJob, runGeneration, type Job, type JobContext, type JobRegistry } from '../jobs/index.js';
import { GenerationOutputError, type GenerationProvider, type GenerationRequest, type GenerationResult } from '../providers/types.js';
import { characterPrompt, keyframePrompt } from '../providers/fal/images.js';
import { motionPrompt } from '../providers/fal/video.js';
import { removeDownloadedFile } from '../providers/fal/media.js';
import { finalizeAssetSourceCurrency } from './staleness.js';

export const PipelineActionSchema = z.enum([
  'bible', 'script', 'shot-list', 'character-references', 'keyframes', 'clips', 'assembly',
]);
export type PipelineAction = z.infer<typeof PipelineActionSchema>;

const PipelineInput = z.object({ action: PipelineActionSchema.exclude(['assembly']), itemIds: z.array(z.string().uuid()).optional() }).strict();
type PipelineInput = z.infer<typeof PipelineInput>;
type Storage = ReturnType<typeof createAssetStorage>;

export type PipelineDeps = {
  providers: { mock: GenerationProvider | (() => GenerationProvider); fal?: GenerationProvider | (() => GenerationProvider) };
  storage: Storage;
};

type ApprovedDocument<K extends Document['kind']> = Extract<Document, { kind: K }>;
type CharacterRow = { id: string; slug: string; description_json: string; approved_asset_id: string | null; stale_at: string | null };
type ShotRow = { id: string; ordinal: number; duration_seconds: number; content_json: string; approved_keyframe_asset_id: string | null; approved_clip_asset_id: string | null; stale_at: string | null };

function approvedDocument<K extends Document['kind']>(db: Database.Database, projectId: string, kind: K): ApprovedDocument<K> {
  const document = createDocumentRepository(db).list(projectId, kind).find((item) => item.status === 'approved');
  if (!document) throw new Error(`${kind.replace('_', ' ')} must be approved first`);
  return document as ApprovedDocument<K>;
}

function characters(db: Database.Database, projectId: string): CharacterRow[] {
  return db.prepare('SELECT id, slug, description_json, approved_asset_id, stale_at FROM characters WHERE project_id = ? ORDER BY created_at')
    .all(projectId) as CharacterRow[];
}

function shots(db: Database.Database, projectId: string): ShotRow[] {
  return db.prepare('SELECT id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_clip_asset_id, stale_at FROM shots WHERE project_id = ? ORDER BY ordinal')
    .all(projectId) as ShotRow[];
}

function currentAssetExists(db: Database.Database, column: 'character_id' | 'shot_id', id: string, kind: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM assets WHERE ${column} = ? AND kind = ? AND stale_at IS NULL LIMIT 1`).get(id, kind));
}

function selectIds(all: string[], requested: string[] | undefined, hasCurrent: (id: string) => boolean): string[] {
  if (requested) {
    if (new Set(requested).size !== requested.length || requested.some((id) => !all.includes(id))) throw new Error('itemIds must be unique ids in this project');
    return requested;
  }
  return all.filter((id) => !hasCurrent(id));
}

function resolveCharacterReferenceIds(db: Database.Database, projectId: string, requested: string[] | undefined): string[] {
  approvedDocument(db, projectId, 'bible');
  const rows = characters(db, projectId).filter((character) => character.stale_at === null);
  return selectIds(rows.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'character_id', id, 'character_ref'));
}

function validateClipGate(db: Database.Database, shot: ShotRow): void {
  const current = shot.approved_keyframe_asset_id
    && db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'keyframe' AND stale_at IS NULL").get(shot.approved_keyframe_asset_id);
  if (!current) throw new Error(`shot ${shot.ordinal} needs an approved current keyframe`);
}

function validateKeyframeGate(db: Database.Database, projectId: string, shot: ShotRow): void {
  const content = JSON.parse(shot.content_json) as ShotListInput['shots'][number];
  const bySlug = new Map(characters(db, projectId).map((character) => [character.slug, character]));
  for (const slug of content.castSlugs) {
    const character = bySlug.get(slug);
    const current = character?.approved_asset_id
      && db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'character_ref' AND stale_at IS NULL").get(character.approved_asset_id);
    if (!current) throw new Error(`shot ${shot.ordinal} needs an approved current reference for ${slug}`);
  }
}

function resolveShotIds(db: Database.Database, projectId: string, action: 'keyframes' | 'clips', requested: string[] | undefined): string[] {
  approvedDocument(db, projectId, 'shot_list');
  const rows = shots(db, projectId).filter((shot) => shot.stale_at === null);
  const ids = selectIds(rows.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'shot_id', id, action === 'keyframes' ? 'keyframe' : 'clip'));
  for (const shot of rows.filter(({ id }) => ids.includes(id))) {
    if (action === 'clips') validateClipGate(db, shot);
    else validateKeyframeGate(db, projectId, shot);
  }
  return ids;
}

function validateAndResolveItems(
  db: Database.Database,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  requested: string[] | undefined,
): string[] | undefined {
  if (action === 'bible') return undefined;
  if (action === 'script') { approvedDocument(db, projectId, 'bible'); return undefined; }
  if (action === 'shot-list') {
    approvedDocument(db, projectId, 'bible');
    approvedDocument(db, projectId, 'script');
    return undefined;
  }
  if (action === 'character-references') return resolveCharacterReferenceIds(db, projectId, requested);
  return resolveShotIds(db, projectId, action, requested);
}

function immediate<T>(db: Database.Database, work: () => T): T {
  if (db.inTransaction) return work();
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function enqueuePipelineAction(
  db: Database.Database,
  projectId: string,
  action: PipelineAction,
  itemIds?: string[],
): Job {
  const parsedAction = PipelineActionSchema.parse(action);
  if (parsedAction === 'assembly') {
    if (itemIds !== undefined) throw new Error('assembly does not accept itemIds');
    return enqueueAssemblyJob(db, projectId);
  }
  return immediate(db, () => {
    const project = createProjectRepository(db).get(projectId);
    if (!project) throw new Error('project not found');
    const resolved = validateAndResolveItems(db, projectId, parsedAction, itemIds);
    const active = db.prepare(`
      SELECT id, input_json FROM jobs
      WHERE project_id = ? AND type = 'pipeline'
        AND status IN ('queued', 'running', 'recovering', 'cancel_requested')
        AND json_extract(input_json, '$.action') = ?
      ORDER BY created_at LIMIT 1
    `).get(projectId, parsedAction) as { id: string; input_json: string } | undefined;
    if (active) {
      const activeInput = PipelineInput.parse(JSON.parse(active.input_json));
      const activeIds = activeInput.itemIds;
      const coversRequest = activeIds === undefined
        || (itemIds === undefined ? resolved?.every((id) => activeIds.includes(id)) === true : itemIds.every((id) => activeIds.includes(id)));
      if (coversRequest) return getJob(db, active.id)!;
      throw new Error(`another ${parsedAction} job is running for this project; retry after it finishes`);
    }
    return createJob(db, {
      type: 'pipeline',
      projectId,
      provider: project.providerMode,
      input: { action: parsedAction, ...(itemIds !== undefined ? { itemIds } : {}) },
      progressTotal: resolved?.length ?? 1,
    });
  });
}

function mediaPrompt(request: GenerationRequest): string {
  if (request.kind === 'characterReference') return characterPrompt(request.input.character, request.input.visualRules);
  if (request.kind === 'keyframe') return keyframePrompt(request.input.shot, request.input.visualRules, request.input.referenceAssets.length);
  if (request.kind === 'clip') return motionPrompt(request.input.shot, request.input.durationSeconds);
  throw new Error('document requests do not have media prompts');
}

function existingPublishedAsset(db: Database.Database, projectId: string, jobId: string, itemKey: string, providerRequestId: string) {
  return createAssetRepository(db).list(projectId)
    .find((asset) => {
      const metadata = asset.metadata as Record<string, unknown>;
      return metadata.jobId === jobId && metadata.itemKey === itemKey && metadata.providerRequestId === providerRequestId;
    });
}

async function publishMedia(
  job: Job,
  context: JobContext,
  deps: PipelineDeps,
  provider: GenerationProvider,
  request: Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' | 'clip' }>,
  result: Extract<GenerationResult, { kind: 'characterReference' | 'keyframe' | 'clip' }>,
  itemKey: string,
  identity: { characterId?: string; shotId?: string },
) {
  try {
    const existing = existingPublishedAsset(context.db, job.projectId, job.id, itemKey, result.providerRequestId);
    if (existing) {
      finalizeAssetSourceCurrency(context.db, existing.id);
      return createAssetRepository(context.db).get(existing.id)!;
    }
    const referenceAssetIds = request.kind === 'keyframe'
      ? request.input.referenceAssets.map(({ assetId }) => assetId)
      : request.kind === 'clip' ? [request.input.keyframe.assetId] : [];
    const asset = await deps.storage.put(await readFile(result.file.path), {
      projectId: job.projectId,
      ...identity,
      kind: result.kind === 'characterReference' ? 'character_ref' : result.kind,
      provider: provider.name,
      model: result.model,
      sourceUrl: result.sourceUrl,
      mime: result.file.mime,
      width: result.file.width,
      height: result.file.height,
      durationSeconds: result.file.durationSeconds,
      prompt: mediaPrompt(request),
      seed: result.seed,
      costUsdMicros: result.actualUsdMicros,
      metadata: {
        jobId: job.id,
        itemKey,
        providerRequestId: result.providerRequestId,
        referenceAssetIds,
        ...(request.kind === 'clip' ? { sourceAssetId: request.input.keyframe.assetId } : {}),
      },
    }, {
      finalize: ([inserted]) => {
        if (!inserted) throw new Error('media publication did not register an asset');
        finalizeAssetSourceCurrency(context.db, inserted.id);
      },
    });
    return createAssetRepository(context.db).get(asset.id)!;
  } finally {
    await removeDownloadedFile(result.file.path);
  }
}

function documentRequest(db: Database.Database, projectId: string, action: 'bible' | 'script' | 'shot-list'): GenerationRequest {
  const project = createProjectRepository(db).get(projectId)!;
  return action === 'bible'
    ? { kind: 'bible', input: { logline: project.logline, genre: project.genre, tropes: project.tropes, targetSeconds: project.targetSeconds } }
    : action === 'script'
      ? { kind: 'script', input: { bible: approvedDocument(db, projectId, 'bible').content, targetSeconds: project.targetSeconds } }
      : { kind: 'shotList', input: { bible: approvedDocument(db, projectId, 'bible').content, script: approvedDocument(db, projectId, 'script').content, targetSeconds: project.targetSeconds } };
}

async function runDocument(job: Job, context: JobContext, provider: GenerationProvider, action: 'bible' | 'script' | 'shot-list') {
  const documents = createDocumentRepository(context.db);
  const request = documentRequest(context.db, job.projectId, action);
  const resultItemKey = `document:${request.kind}`;
  const initialItemKey = `${resultItemKey}:initial`;
  if (context.completedItemIds().has(initialItemKey)) return;
  let repairItemKey: string | undefined;
  let result: GenerationResult;
  try {
    result = await runGeneration(context.db, job.id, provider, request, { itemKey: initialItemKey });
  } catch (error) {
    if (!(error instanceof GenerationOutputError) || error.repair?.repairAllowed !== true) throw error;
    const repair = { invalidOutput: error.repair.invalidOutput, issues: error.repair.issues };
    repairItemKey = `${resultItemKey}:repair`;
    result = await runGeneration(context.db, job.id, provider, { ...request, input: { ...request.input, repair } } as GenerationRequest, { itemKey: repairItemKey });
  }
  if (!('content' in result)) throw new Error('document generation returned media');
  const documentResult = result;
  const kind = documentResult.kind === 'shotList' ? 'shot_list' : documentResult.kind;
  const sourceDocumentId = action === 'script'
    ? approvedDocument(context.db, job.projectId, 'bible').id
    : action === 'shot-list' ? approvedDocument(context.db, job.projectId, 'script').id : null;
  return context.db.transaction(() => {
    const document = documents.create(job.projectId, { kind, content: documentResult.content, sourceDocumentId } as never);
    const saved = { documentId: document.id };
    context.saveItemResult(initialItemKey, saved);
    if (repairItemKey) context.saveItemResult(repairItemKey, saved);
    return saved;
  })();
}

type MediaRequest = Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' | 'clip' }>;
type MediaWork = { itemKey: string; request: MediaRequest; identity: { characterId?: string; shotId?: string } };

function characterReferenceWork(id: string, bible: BibleInput, characterRows: CharacterRow[]): MediaWork {
  const character = characterRows.find((row) => row.id === id);
  if (!character) throw new Error('character not found');
  return {
    itemKey: `character:${id}:reference`,
    request: { kind: 'characterReference', input: { character: JSON.parse(character.description_json) as BibleInput['characters'][number], visualRules: bible.visualRules } },
    identity: { characterId: id },
  };
}

function shotForWork(id: string, shotRows: ShotRow[]): { row: ShotRow; content: ShotListInput['shots'][number] } {
  const row = shotRows.find((shot) => shot.id === id);
  if (!row) throw new Error('shot not found');
  return { row, content: JSON.parse(row.content_json) as ShotListInput['shots'][number] };
}

function keyframeWork(id: string, deps: PipelineDeps, bible: BibleInput, characterRows: CharacterRow[], shotRows: ShotRow[]): MediaWork {
  const { content } = shotForWork(id, shotRows);
  const bySlug = new Map(characterRows.map((character) => [character.slug, character]));
  const referenceAssets = content.castSlugs.map((slug) => {
    const assetId = bySlug.get(slug)?.approved_asset_id;
    if (!assetId) throw new Error(`missing approved reference for ${slug}`);
    return { assetId, localPath: deps.storage.pathForTrustedAsset(assetId) };
  });
  return {
    itemKey: `shot:${id}:keyframe`,
    request: { kind: 'keyframe', input: { shot: content, referenceAssets, visualRules: bible.visualRules } },
    identity: { shotId: id },
  };
}

function clipWork(id: string, deps: PipelineDeps, shotRows: ShotRow[]): MediaWork {
  const { row, content } = shotForWork(id, shotRows);
  if (!row.approved_keyframe_asset_id) throw new Error('missing approved keyframe');
  return {
    itemKey: `shot:${id}:clip`,
    request: { kind: 'clip', input: {
      shot: content,
      keyframe: { assetId: row.approved_keyframe_asset_id, localPath: deps.storage.pathForTrustedAsset(row.approved_keyframe_asset_id) },
      durationSeconds: row.duration_seconds,
    } },
    identity: { shotId: id },
  };
}

function mediaWork(action: PipelineInput['action'], id: string, deps: PipelineDeps, bible: BibleInput, characterRows: CharacterRow[], shotRows: ShotRow[]): MediaWork {
  if (action === 'character-references') return characterReferenceWork(id, bible, characterRows);
  if (action === 'keyframes') return keyframeWork(id, deps, bible, characterRows, shotRows);
  if (action === 'clips') return clipWork(id, deps, shotRows);
  throw new Error(`action ${action} does not generate media`);
}

async function runMediaBatch(job: Job, context: JobContext, deps: PipelineDeps, provider: GenerationProvider, input: PipelineInput) {
  const failures: Array<{ itemId: string; error: string }> = [];
  const bible = approvedDocument(context.db, job.projectId, 'bible').content;
  const characterRows = characters(context.db, job.projectId);
  const shotRows = shots(context.db, job.projectId);
  for (const id of input.itemIds ?? []) {
    if (context.isCancellationRequested()) break;
    try {
      const work = mediaWork(input.action, id, deps, bible, characterRows, shotRows);
      if (context.completedItemIds().has(work.itemKey)) continue;
      const result = await runGeneration(context.db, job.id, provider, work.request, { itemKey: work.itemKey });
      if (!('file' in result)) throw new Error('media generation returned a document');
      const asset = await publishMedia(job, context, deps, provider, work.request, result, work.itemKey, work.identity);
      context.saveItemResult(work.itemKey, { assetId: asset.id });
    } catch (error) {
      failures.push({ itemId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failures.length) throw new Error(`pipeline items failed: ${JSON.stringify(failures)}`);
  return { completedItemIds: [...context.completedItemIds()] };
}

function pipelineProvider(deps: PipelineDeps, providerName: 'mock' | 'fal'): GenerationProvider {
  const adapter = deps.providers[providerName];
  if (!adapter) throw new Error(`${providerName} provider not available`);
  return typeof adapter === 'function' ? adapter() : adapter;
}

export function estimatePipelineAction(
  db: Database.Database,
  deps: PipelineDeps,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  itemIds?: string[],
) {
  const project = createProjectRepository(db).get(projectId);
  if (!project) return null;
  const resolvedItemIds = validateAndResolveItems(db, projectId, action, itemIds);
  const provider = pipelineProvider(deps, project.providerMode);
  const requests = action === 'bible' || action === 'script' || action === 'shot-list'
    ? [documentRequest(db, projectId, action)]
    : (() => {
        const bible = approvedDocument(db, projectId, 'bible').content;
        const characterRows = characters(db, projectId);
        const shotRows = shots(db, projectId);
        return (resolvedItemIds ?? []).map((id) => mediaWork(action, id, deps, bible, characterRows, shotRows).request);
      })();
  return { project, resolvedItemIds, estimates: requests.map((request) => provider.estimate(request)), provider };
}

export function registerPipelineHandler(registry: JobRegistry, deps: PipelineDeps): void {
  registry.register('pipeline', async (job, context) => {
    const input = PipelineInput.parse(job.input);
    const resolvedItemIds = validateAndResolveItems(context.db, job.projectId, input.action, input.itemIds);
    const executionInput = input.itemIds === undefined ? { ...input, itemIds: resolvedItemIds } : input;
    if (job.provider !== 'mock' && job.provider !== 'fal') throw new Error(`unsupported persisted provider ${job.provider}`);
    const provider = pipelineProvider(deps, job.provider);
    context.heartbeat('generating');
    if (input.action === 'bible' || input.action === 'script' || input.action === 'shot-list') {
      await runDocument(job, context, provider, input.action);
    } else {
      await runMediaBatch(job, context, deps, provider, executionInput);
    }
    return undefined;
  });
}
