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
import { createJob, runGeneration, type Job, type JobContext, type JobRegistry } from '../jobs/index.js';
import type { GenerationProvider, GenerationRequest, GenerationResult } from '../providers/types.js';
import { LlmSchemaError } from '../providers/fal/llm.js';
import { characterPrompt, keyframePrompt } from '../providers/fal/images.js';
import { motionPrompt } from '../providers/fal/video.js';
import { removeDownloadedFile } from '../providers/fal/media.js';

export const PipelineActionSchema = z.enum([
  'bible', 'script', 'shot-list', 'character-references', 'keyframes', 'clips', 'assembly',
]);
export type PipelineAction = z.infer<typeof PipelineActionSchema>;

const PipelineInput = z.object({ action: PipelineActionSchema.exclude(['assembly']), itemIds: z.array(z.string().uuid()).optional() }).strict();
type PipelineInput = z.infer<typeof PipelineInput>;
type Storage = ReturnType<typeof createAssetStorage>;

export type PipelineDeps = {
  providers: { mock: GenerationProvider; fal: GenerationProvider };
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

function validateAndResolveItems(
  db: Database.Database,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  requested: string[] | undefined,
): string[] | undefined {
  if (action === 'bible') return undefined;
  if (action === 'script') {
    approvedDocument(db, projectId, 'bible');
    return undefined;
  }
  if (action === 'shot-list') {
    approvedDocument(db, projectId, 'bible');
    approvedDocument(db, projectId, 'script');
    return undefined;
  }
  if (action === 'character-references') {
    approvedDocument(db, projectId, 'bible');
    const rows = characters(db, projectId).filter((character) => character.stale_at === null);
    return selectIds(rows.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'character_id', id, 'character_ref'));
  }
  approvedDocument(db, projectId, 'shot_list');
  const rows = shots(db, projectId).filter((shot) => shot.stale_at === null);
  const ids = selectIds(rows.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'shot_id', id, action === 'keyframes' ? 'keyframe' : 'clip'));
  for (const shot of rows.filter(({ id }) => ids.includes(id))) {
    if (action === 'clips') {
      if (!shot.approved_keyframe_asset_id || !db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'keyframe' AND stale_at IS NULL").get(shot.approved_keyframe_asset_id)) {
        throw new Error(`shot ${shot.ordinal} needs an approved current keyframe`);
      }
      continue;
    }
    const content = JSON.parse(shot.content_json) as ShotListInput['shots'][number];
    const bySlug = new Map(characters(db, projectId).map((character) => [character.slug, character]));
    for (const slug of content.castSlugs) {
      const character = bySlug.get(slug);
      if (!character?.approved_asset_id || !db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'character_ref' AND stale_at IS NULL").get(character.approved_asset_id)) {
        throw new Error(`shot ${shot.ordinal} needs an approved current reference for ${slug}`);
      }
    }
  }
  return ids;
}

export function enqueuePipelineAction(
  db: Database.Database,
  projectId: string,
  action: PipelineAction,
  itemIds?: string[],
): Job {
  const parsedAction = PipelineActionSchema.parse(action);
  const project = createProjectRepository(db).get(projectId);
  if (!project) throw new Error('project not found');
  if (parsedAction === 'assembly') {
    if (itemIds !== undefined) throw new Error('assembly does not accept itemIds');
    return enqueueAssemblyJob(db, projectId);
  }
  const resolved = validateAndResolveItems(db, projectId, parsedAction, itemIds);
  return createJob(db, {
    type: 'pipeline',
    projectId,
    provider: project.providerMode,
    input: { action: parsedAction, ...(resolved ? { itemIds: resolved } : {}) },
    progressTotal: resolved?.length ?? 1,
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
    if (existing) return existing;
    const referenceAssetIds = request.kind === 'keyframe'
      ? request.input.referenceAssets.map(({ assetId }) => assetId)
      : request.kind === 'clip' ? [request.input.keyframe.assetId] : [];
    return await deps.storage.put(await readFile(result.file.path), {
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
    });
  } finally {
    await removeDownloadedFile(result.file.path);
  }
}

async function runDocument(job: Job, context: JobContext, provider: GenerationProvider, action: 'bible' | 'script' | 'shot-list') {
  const project = createProjectRepository(context.db).get(job.projectId)!;
  const documents = createDocumentRepository(context.db);
  const request: GenerationRequest = action === 'bible'
    ? { kind: 'bible', input: { logline: project.logline, genre: project.genre, tropes: project.tropes, targetSeconds: project.targetSeconds } }
    : action === 'script'
      ? { kind: 'script', input: { bible: approvedDocument(context.db, job.projectId, 'bible').content, targetSeconds: project.targetSeconds } }
      : { kind: 'shotList', input: { bible: approvedDocument(context.db, job.projectId, 'bible').content, script: approvedDocument(context.db, job.projectId, 'script').content, targetSeconds: project.targetSeconds } };
  const resultItemKey = `document:${request.kind}`;
  if (context.completedItemIds().has(resultItemKey)) return;
  let result: GenerationResult;
  try {
    result = await runGeneration(context.db, job.id, provider, request, { itemKey: `document:${request.kind}:initial` });
  } catch (error) {
    if (!(error instanceof LlmSchemaError) || error.repair?.repairAllowed !== true) throw error;
    const repair = { invalidOutput: error.repair.invalidOutput, issues: error.repair.issues };
    result = await runGeneration(context.db, job.id, provider, { ...request, input: { ...request.input, repair } } as GenerationRequest, { itemKey: `document:${request.kind}:repair` });
  }
  if (!('content' in result)) throw new Error('document generation returned media');
  const documentResult = result;
  const kind = documentResult.kind === 'shotList' ? 'shot_list' : documentResult.kind;
  const sourceDocumentId = action === 'script'
    ? approvedDocument(context.db, job.projectId, 'bible').id
    : action === 'shot-list' ? approvedDocument(context.db, job.projectId, 'script').id : null;
  return context.db.transaction(() => {
    const document = documents.create(job.projectId, { kind, content: documentResult.content, sourceDocumentId } as never);
    context.saveItemResult(resultItemKey, { documentId: document.id });
    return { documentId: document.id };
  })();
}

async function runMediaBatch(job: Job, context: JobContext, deps: PipelineDeps, provider: GenerationProvider, input: PipelineInput) {
  const ids = input.itemIds ?? [];
  const failures: Array<{ itemId: string; error: string }> = [];
  const bible = approvedDocument(context.db, job.projectId, 'bible').content;
  const characterRows = characters(context.db, job.projectId);
  const shotRows = shots(context.db, job.projectId);
  for (const id of ids) {
    if (context.isCancellationRequested()) break;
    const itemKey = input.action === 'character-references' ? `character:${id}:reference` : input.action === 'keyframes' ? `shot:${id}:keyframe` : `shot:${id}:clip`;
    if (context.completedItemIds().has(itemKey)) continue;
    try {
      let request: Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' | 'clip' }>;
      let identity: { characterId?: string; shotId?: string };
      if (input.action === 'character-references') {
        const character = characterRows.find((row) => row.id === id);
        if (!character) throw new Error('character not found');
        request = { kind: 'characterReference', input: { character: JSON.parse(character.description_json) as BibleInput['characters'][number], visualRules: bible.visualRules } };
        identity = { characterId: id };
      } else {
        const shot = shotRows.find((row) => row.id === id);
        if (!shot) throw new Error('shot not found');
        const content = JSON.parse(shot.content_json) as ShotListInput['shots'][number];
        identity = { shotId: id };
        if (input.action === 'keyframes') {
          const bySlug = new Map(characterRows.map((character) => [character.slug, character]));
          const referenceAssets = content.castSlugs.map((slug) => {
            const assetId = bySlug.get(slug)?.approved_asset_id;
            if (!assetId) throw new Error(`missing approved reference for ${slug}`);
            return { assetId, localPath: deps.storage.pathForTrustedAsset(assetId) };
          });
          request = { kind: 'keyframe', input: { shot: content, referenceAssets, visualRules: bible.visualRules } };
        } else {
          if (!shot.approved_keyframe_asset_id) throw new Error('missing approved keyframe');
          request = { kind: 'clip', input: { shot: content, keyframe: { assetId: shot.approved_keyframe_asset_id, localPath: deps.storage.pathForTrustedAsset(shot.approved_keyframe_asset_id) }, durationSeconds: shot.duration_seconds } };
        }
      }
      const result = await runGeneration(context.db, job.id, provider, request, { itemKey });
      if (result.kind === 'bible' || result.kind === 'script' || result.kind === 'shotList') throw new Error('media generation returned a document');
      const asset = await publishMedia(job, context, deps, provider, request, result, itemKey, identity);
      context.saveItemResult(itemKey, { assetId: asset.id });
    } catch (error) {
      failures.push({ itemId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failures.length) throw new Error(`pipeline items failed: ${JSON.stringify(failures)}`);
  return { completedItemIds: [...context.completedItemIds()] };
}

export function registerPipelineHandler(registry: JobRegistry, deps: PipelineDeps): void {
  registry.register('pipeline', async (job, context) => {
    const input = PipelineInput.parse(job.input);
    validateAndResolveItems(context.db, job.projectId, input.action, input.itemIds);
    const provider = job.provider === 'mock' ? deps.providers.mock : job.provider === 'fal' ? deps.providers.fal : undefined;
    if (!provider) throw new Error(`unsupported persisted provider ${job.provider}`);
    context.heartbeat('generating');
    if (input.action === 'bible' || input.action === 'script' || input.action === 'shot-list') {
      await runDocument(job, context, provider, input.action);
    } else {
      await runMediaBatch(job, context, deps, provider, input);
    }
    return undefined;
  });
}
