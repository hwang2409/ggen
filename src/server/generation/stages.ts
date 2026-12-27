import type Database from 'better-sqlite3';
import type { GenerationKind, GenerateRequest } from '../../shared/schema/index.js';
import type { Project } from '../../shared/schema/index.js';
import type { GenerationProvider, GenerationRequest } from '../providers/types.js';
import { createCharacterRepository, createDocumentRepository, createShotRepository } from '../db/repositories/index.js';

export type Stage = {
  prerequisites(db: Database.Database, project: Project, target: GenerateRequest['target']): string | null;
  calls(db: Database.Database, project: Project, target: GenerateRequest['target']): number;
  estimate(db: Database.Database, project: Project, target: GenerateRequest['target'], provider: GenerationProvider): { model: string; perCallUsdMicros: number[] };
};

export class StageRegistry {
  private readonly stages = new Map<GenerationKind, Stage>();
  register(kind: GenerationKind, stage: Stage): void {
    if (this.stages.has(kind)) throw new Error(`stage ${kind} is already registered`);
    this.stages.set(kind, stage);
  }
  get(kind: GenerationKind): Stage | undefined { return this.stages.get(kind); }
}

const approvedDocument = (db: Database.Database, projectId: string, kind: 'bible' | 'script' | 'shot_list') =>
  createDocumentRepository(db).list(projectId, kind).find((document) => document.status === 'approved');

function count(kind: GenerationKind, db: Database.Database, projectId: string, target: GenerateRequest['target']): number {
  if (target.scope === 'missing') {
    if (kind === 'character_ref') return createCharacterRepository(db).list(projectId).filter((character) => !character.approvedAssetId).length;
    return createShotRepository(db).list(projectId).filter((shot) => !(kind === 'keyframe' ? shot.approvedKeyframeAssetId : shot.approvedClipAssetId)).length;
  }
  return 1;
}

function common(kind: GenerationKind): Stage {
  return {
    prerequisites(db, project, target) {
      if (kind === 'script' && !approvedDocument(db, project.id, 'bible')) return 'an approved bible is required';
      if (kind === 'shot_list' && !approvedDocument(db, project.id, 'script')) return 'an approved script is required';
      if (kind === 'character_ref' && !approvedDocument(db, project.id, 'bible')) return 'an approved bible is required';
      if (kind === 'keyframe' && !approvedDocument(db, project.id, 'shot_list')) return 'an approved shot list is required';
      if (kind === 'clip' && target.scope === 'shot') {
        const shot = createShotRepository(db).list(project.id).find((item) => item.id === target.shotId);
        if (!shot?.approvedKeyframeAssetId) return 'an approved keyframe is required';
      }
      const calls = count(kind, db, project.id, target);
      if (target.scope === 'missing' && calls === 0) return `no missing ${kind.replace('_', ' ')} items`;
      if (target.scope === 'character' && !createCharacterRepository(db).list(project.id).some((item) => item.id === target.characterId)) return 'character not found';
      if (target.scope === 'shot' && !createShotRepository(db).list(project.id).some((item) => item.id === target.shotId)) return 'shot not found';
      return null;
    },
    calls: (db, project, target) => count(kind, db, project.id, target),
    estimate: (db, project, target, provider) => {
      const operation = kind === 'shot_list' ? 'shotList' : kind === 'character_ref' ? 'characterReference' : kind;
      const request = { kind: operation, input: {} } as GenerationRequest;
      const estimate = provider.estimate(request);
      return { model: estimate.model, perCallUsdMicros: Array.from({ length: count(kind, db, project.id, target) }, () => estimate.usdMicros) };
    },
  };
}

export function createStageRegistry(): StageRegistry {
  const registry = new StageRegistry();
  (['bible', 'script', 'shot_list', 'character_ref', 'keyframe', 'clip'] as GenerationKind[]).forEach((kind) => registry.register(kind, common(kind)));
  return registry;
}
