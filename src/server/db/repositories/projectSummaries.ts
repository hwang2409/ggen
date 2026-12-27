import type Database from 'better-sqlite3';
import type { Asset, Character, Document, ProjectSummary, Shot } from '../../../shared/schema';
import { projectProgress, stageFromCounts } from '../../../shared/progress';
import { mapAsset, type AssetRow } from './assets';
import { mapCharacter, type CharacterRow } from './characters';
import { mapDocument, type DocumentRow } from './documents';
import { mapShot, type ShotRow } from './shots';

export type SummaryRow = {
  project_id: string;
  documents: number;
  bible_approved: number;
  script_approved: number;
  shot_list_approved: number;
  characters: number;
  characters_approved: number;
  shots: number;
  keyframes_approved: number;
  clips_approved: number;
  episode_ready: number;
  needs_review: number;
  stale: number;
};

type StageRow = Pick<SummaryRow, 'episode_ready' | 'shots' | 'clips_approved' | 'keyframes_approved' | 'documents' | 'bible_approved' | 'script_approved' | 'shot_list_approved' | 'characters' | 'characters_approved'>;

export function deriveProjectStage(row: StageRow): { stage: ProjectSummary['stage']; stageLabel: string } {
  return stageFromCounts({
    episodeReady: Boolean(row.episode_ready), shots: row.shots, clipsApproved: row.clips_approved,
    keyframesApproved: row.keyframes_approved, bibleApproved: row.bible_approved === 1,
    scriptApproved: row.script_approved === 1, shotListApproved: row.shot_list_approved === 1,
    characters: row.characters, charactersApproved: row.characters_approved, documents: row.documents,
  });
}

const groupByProject = <T extends { projectId: string }>(rows: T[]) => {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const projectRows = grouped.get(row.projectId);
    if (projectRows) projectRows.push(row);
    else grouped.set(row.projectId, [row]);
  }
  return grouped;
};

export function createProjectSummaryRepository(db: Database.Database) {
  return {
    list(): ProjectSummary[] {
      const projects = db.prepare('SELECT id FROM projects ORDER BY created_at DESC').all() as Array<{ id: string }>;
      const documents = groupByProject((db.prepare('SELECT * FROM documents').all() as DocumentRow[]).map(mapDocument) as Document[]);
      const characters = groupByProject((db.prepare('SELECT * FROM characters').all() as CharacterRow[]).map(mapCharacter) as Character[]);
      const shots = groupByProject((db.prepare('SELECT * FROM shots').all() as ShotRow[]).map(mapShot) as Shot[]);
      const assets = groupByProject((db.prepare('SELECT * FROM assets').all() as AssetRow[]).map(mapAsset) as Asset[]);

      return projects.map(({ id }) => ({
        projectId: id,
        ...projectProgress({
          documents: documents.get(id) ?? [],
          characters: characters.get(id) ?? [],
          shots: shots.get(id) ?? [],
          assets: assets.get(id) ?? [],
        }),
      }));
    },
  };
}
