import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type {
  BibleInput, Character, GenerationKind, GenerationTarget, Project, Shot, ShotListInput,
} from '../../shared/schema/index.js';
import type { GenerationJobInput } from './enqueue.js';
import type { createAssetStorage } from '../assets/storage.js';
import { createCharacterRepository, createDocumentRepository, createProjectRepository, createShotRepository } from '../db/repositories/index.js';
import { runGeneration, type GenerationBatchItem } from '../jobs/generation.js';
import { getJob } from '../jobs/store.js';
import { RecoverableHandlerError, type JobRegistry } from '../jobs/worker.js';
import type { GenerationProvider, GenerationResult } from '../providers/types.js';

export type AssetStorage = ReturnType<typeof createAssetStorage>;
export type StageItem = GenerationBatchItem;

// This is the single stage seam. Routes estimate its requests; workers run and persist the same requests.
export type Stage = {
  buildRequests(db: Database.Database, project: Project, target: GenerationTarget): StageItem[];
  prerequisites(db: Database.Database, project: Project, target: GenerationTarget): string | null;
  persist(db: Database.Database, storage: AssetStorage, item: StageItem, result: GenerationResult): Promise<unknown>;
};

export class StageRegistry {
  private readonly stages = new Map<GenerationKind, Stage>();

  registerStage(kind: GenerationKind, stage: Stage): void {
    if (this.stages.has(kind)) throw new Error(`stage ${kind} is already registered`);
    this.stages.set(kind, stage);
  }

  get(kind: GenerationKind): Stage | undefined {
    return this.stages.get(kind);
  }
}

export type ProviderRegistry = Partial<Record<Project['providerMode'], GenerationProvider>>;
export type GenerationRuntime = { stages: StageRegistry; providers: ProviderRegistry; storage: AssetStorage };

const approvedDocument = (db: Database.Database, projectId: string, kind: 'bible' | 'script' | 'shot_list') =>
  createDocumentRepository(db).list(projectId, kind).find((document) => document.status === 'approved');

const targetCharacters = (db: Database.Database, projectId: string, target: GenerationTarget): Character[] => {
  const characters = createCharacterRepository(db).list(projectId);
  if (target.scope === 'character') return characters.filter((character) => character.id === target.characterId);
  if (target.scope === 'missing') return characters.filter((character) => !character.approvedAssetId);
  return [];
};

const targetShots = (db: Database.Database, projectId: string, target: GenerationTarget, kind: 'keyframe' | 'clip'): Shot[] => {
  const shots = createShotRepository(db).list(projectId);
  if (target.scope === 'shot') return shots.filter((shot) => shot.id === target.shotId);
  if (target.scope === 'missing') return shots.filter((shot) => !(kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId));
  return [];
};

const cardFor = (bible: BibleInput, character: Character) => {
  const card = bible.characters.find((item) => item.slug === character.slug);
  if (!card) throw new Error(`character ${character.id} is not in the approved bible`);
  return card;
};

const shotContent = (shot: Shot) => shot.content as ShotListInput['shots'][number];

function documentStage(kind: 'bible' | 'script' | 'shot_list'): Stage {
  return {
    prerequisites(db, project) {
      if (kind === 'script' && !approvedDocument(db, project.id, 'bible')) return 'an approved bible is required';
      if (kind === 'shot_list' && !approvedDocument(db, project.id, 'script')) return 'an approved script is required';
      if (kind === 'shot_list' && !approvedDocument(db, project.id, 'bible')) return 'an approved bible is required';
      return null;
    },
    buildRequests(db, project) {
      if (kind === 'bible') return [{
        itemKey: 'bible',
        request: { kind: 'bible', input: { logline: project.logline, genre: project.genre, tropes: project.tropes, targetSeconds: project.targetSeconds } },
      }];
      const bible = approvedDocument(db, project.id, 'bible');
      if (!bible || bible.kind !== 'bible') throw new Error('an approved bible is required');
      if (kind === 'script') return [{
        itemKey: 'script',
        request: { kind: 'script', input: { bible: bible.content, targetSeconds: project.targetSeconds } },
      }];
      const script = approvedDocument(db, project.id, 'script');
      if (!script || script.kind !== 'script') throw new Error('an approved script is required');
      return [{
        itemKey: 'shot_list',
        request: { kind: 'shotList', input: { bible: bible.content, script: script.content, targetSeconds: project.targetSeconds } },
      }];
    },
    async persist(db, _storage, _item, result) {
      const projectId = projectIdForResult(db, result);
      const documents = createDocumentRepository(db);
      if (kind === 'bible' && result.kind === 'bible') return documents.create(projectId, {kind,content:result.content,sourceDocumentId:null});
      if (kind === 'script' && result.kind === 'script') return documents.create(projectId, {
        kind,content:result.content,sourceDocumentId:approvedDocument(db,projectId,'bible')?.id ?? null,
      });
      if (kind === 'shot_list' && result.kind === 'shotList') return documents.create(projectId, {
        kind,content:result.content,sourceDocumentId:approvedDocument(db,projectId,'script')?.id ?? null,
      });
      throw new Error(`expected ${kind} result, received ${result.kind}`);
    },
  };
}

function characterReferenceStage(): Stage {
  return {
    prerequisites(db, project, target) {
      const bible = approvedDocument(db, project.id, 'bible');
      if (!bible) return 'an approved bible is required';
      const characters = targetCharacters(db, project.id, target);
      if (target.scope === 'character' && characters.length === 0) return 'character not found';
      if (target.scope === 'missing' && characters.length === 0) return 'no missing character ref items';
      return null;
    },
    buildRequests(db, project, target) {
      const bible = approvedDocument(db, project.id, 'bible');
      if (!bible || bible.kind !== 'bible') throw new Error('an approved bible is required');
      return targetCharacters(db, project.id, target).map((character) => ({
        itemKey: character.id,
        request: { kind: 'characterReference', input: { character: cardFor(bible.content, character), visualRules: bible.content.visualRules } },
      }));
    },
    async persist(db, storage, item, result) {
      if (result.kind !== 'characterReference' || item.request.kind !== 'characterReference') throw new Error('expected character reference result');
      return storage.put(fs.createReadStream(result.file.path), {
        projectId: projectIdForResult(db, result), characterId: item.itemKey, kind: 'character_ref', provider: providerForResult(db, result),
        model: result.model, sourceUrl: result.sourceUrl, mime: result.file.mime, width: result.file.width, height: result.file.height,
        prompt: item.request.input.character.description, seed: result.seed, costUsdMicros: result.actualUsdMicros,
        metadata: { providerRequestId: result.providerRequestId },
      });
    },
  };
}

function keyframeStage(storage: AssetStorage): Stage {
  return {
    prerequisites(db, project, target) {
      if (!approvedDocument(db, project.id, 'shot_list')) return 'an approved shot list is required';
      if (!approvedDocument(db, project.id, 'bible')) return 'an approved bible is required';
      const shots = targetShots(db, project.id, target, 'keyframe');
      if (target.scope === 'shot' && shots.length === 0) return 'shot not found';
      if (target.scope === 'missing' && shots.length === 0) return 'no missing keyframe items';
      const characters = createCharacterRepository(db).list(project.id);
      for (const shot of shots) {
        const missing = shotContent(shot).castSlugs.find((slug) => !characters.find((character) => character.slug === slug)?.approvedAssetId);
        if (missing) return `an approved character reference is required for ${missing}`;
      }
      return null;
    },
    buildRequests(db, project, target) {
      const bible = approvedDocument(db, project.id, 'bible');
      if (!bible || bible.kind !== 'bible') throw new Error('an approved bible is required');
      const characters = createCharacterRepository(db).list(project.id);
      return targetShots(db, project.id, target, 'keyframe').map((shot) => ({
        itemKey: shot.id,
        request: {
          kind: 'keyframe',
          input: {
            shot: shotContent(shot),
            referenceAssets: shotContent(shot).castSlugs.map((slug) => {
              const character = characters.find((candidate) => candidate.slug === slug);
              if (!character?.approvedAssetId) throw new Error(`an approved character reference is required for ${slug}`);
              return { assetId: character.approvedAssetId, localPath: storage.pathForTrustedAsset(character.approvedAssetId) };
            }),
            visualRules: bible.content.visualRules,
          },
        },
      }));
    },
    async persist(db, storage, item, result) {
      if (result.kind !== 'keyframe' || item.request.kind !== 'keyframe') throw new Error('expected keyframe result');
      return storage.put(fs.createReadStream(result.file.path), {
        projectId: projectIdForResult(db, result), shotId: item.itemKey, kind: 'keyframe', provider: providerForResult(db, result),
        model: result.model, sourceUrl: result.sourceUrl, mime: result.file.mime, width: result.file.width, height: result.file.height,
        prompt: item.request.input.shot.imagePrompt, seed: result.seed, costUsdMicros: result.actualUsdMicros,
        metadata: { providerRequestId: result.providerRequestId, referenceAssetIds: item.request.input.referenceAssets.map(({ assetId }) => assetId) },
      });
    },
  };
}

function clipStage(storage: AssetStorage): Stage {
  return {
    prerequisites(db, project, target) {
      if (!approvedDocument(db, project.id, 'shot_list')) return 'an approved shot list is required';
      const shots = targetShots(db, project.id, target, 'clip');
      if (target.scope === 'shot' && shots.length === 0) return 'shot not found';
      if (target.scope === 'missing' && shots.length === 0) return 'no missing clip items';
      if (shots.some((shot) => !shot.approvedKeyframeAssetId)) return 'an approved keyframe is required for every clip';
      return null;
    },
    buildRequests(db, project, target) {
      return targetShots(db, project.id, target, 'clip').map((shot) => {
        if (!shot.approvedKeyframeAssetId) throw new Error('an approved keyframe is required');
        return {
          itemKey: shot.id,
          request: {
            kind: 'clip',
            input: {
              shot: shotContent(shot), keyframe: { assetId: shot.approvedKeyframeAssetId, localPath: storage.pathForTrustedAsset(shot.approvedKeyframeAssetId) },
              durationSeconds: shot.durationSeconds,
            },
          },
        };
      });
    },
    async persist(db, storage, item, result) {
      if (result.kind !== 'clip' || item.request.kind !== 'clip') throw new Error('expected clip result');
      return storage.put(fs.createReadStream(result.file.path), {
        projectId: projectIdForResult(db, result), shotId: item.itemKey, kind: 'clip', provider: providerForResult(db, result),
        model: result.model, sourceUrl: result.sourceUrl, mime: result.file.mime, width: result.file.width, height: result.file.height,
        durationSeconds: result.file.durationSeconds, prompt: item.request.input.shot.motionPrompt,
        costUsdMicros: result.actualUsdMicros, metadata: { providerRequestId: result.providerRequestId, keyframeAssetId: item.request.input.keyframe.assetId },
      });
    },
  };
}

function resultJob(db: Database.Database, result: GenerationResult): { project_id: string; provider: string } {
  const row = db.prepare(`SELECT jobs.project_id, jobs.provider FROM jobs
    JOIN generation_attempts ON generation_attempts.job_id = jobs.id
    WHERE generation_attempts.provider_request_id = ?`).get(result.providerRequestId) as { project_id: string; provider: string } | undefined;
  if (!row) throw new Error(`job not found for provider request ${result.providerRequestId}`);
  return row;
}
const projectIdForResult = (db: Database.Database, result: GenerationResult) => resultJob(db, result).project_id;
const providerForResult = (db: Database.Database, result: GenerationResult) => resultJob(db, result).provider;

export function createStageRegistry(storage: AssetStorage): StageRegistry {
  const registry = new StageRegistry();
  registry.registerStage('bible', documentStage('bible'));
  registry.registerStage('script', documentStage('script'));
  registry.registerStage('shot_list', documentStage('shot_list'));
  registry.registerStage('character_ref', characterReferenceStage());
  registry.registerStage('keyframe', keyframeStage(storage));
  registry.registerStage('clip', clipStage(storage));
  return registry;
}

export function registerStageHandlers(registry: JobRegistry, runtime: GenerationRuntime): void {
  for (const kind of ['bible', 'script', 'shot_list', 'character_ref', 'keyframe', 'clip'] as const) {
    registry.register(`generate:${kind}`, async (job, context) => {
      const input = job.input as GenerationJobInput;
      if (input.kind !== kind) throw new Error(`job type generate:${kind} cannot run ${input.kind}`);
      const stage = runtime.stages.get(kind);
      if (!stage) throw new Error(`generation stage ${kind} is not available`);
      const provider = runtime.providers[job.provider as Project['providerMode']];
      if (!provider) throw new Error(`${job.provider} provider not available`);
      projectForJob(context.db, job.projectId);
      const persisted: Record<string, unknown> = {};
      for (const item of input.items) {
        const current=getJob(context.db,job.id);
        const stored = (current?.result as {items?:Record<string,unknown>} | null)?.items?.[item.itemKey];
        if (context.completedItemIds().has(item.itemKey)) {
          persisted[item.itemKey] = stored;
          continue;
        }
        const result = await runGeneration(context.db, job.id, provider, item.request, { itemKey: item.itemKey });
        try {
          persisted[item.itemKey] = await stage.persist(context.db, runtime.storage, item, result);
        } catch (error) {
          throw new RecoverableHandlerError(`could not persist settled generation item ${item.itemKey}`, { cause: error });
        }
        context.saveItemResult(item.itemKey, persisted[item.itemKey]);
      }
      return { items: persisted, savedItemIds: Object.keys(persisted) };
    });
  }
}

function projectForJob(db: Database.Database, projectId: string): Project {
  const project = createProjectRepository(db).get(projectId);
  if (!project) throw new Error(`project ${projectId} not found`);
  return project;
}
