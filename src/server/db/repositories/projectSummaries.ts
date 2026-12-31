import type Database from 'better-sqlite3';
import type { Asset, Character, Document, DocumentKind, EpisodeSummary, ProjectSummary, ScriptInput, Shot } from '../../../shared/schema';
import { approvedOf, castCards, latest, scriptTitleOf, shotViews, stageFromCounts, thumbnailOf } from '../../../shared/progress';
import { foldSeriesMemory, memoryDigest, memoryScripts } from '../../pipeline/series-memory.js';
import { mapAsset, type AssetRow } from './assets';
import { mapCharacter, type CharacterRow } from './characters';
import { mapDocument, type DocumentRow } from './documents';
import { mapShot, type ShotRow } from './shots';
import { latestEpisodeRows, mapEpisode, type EpisodeRow } from './episodes';
import { listed } from './listed';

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

export function deriveProjectStage(row: StageRow): Pick<ProjectSummary, 'stage' | 'stageLabel' | 'reached'> {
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

const kinds: DocumentKind[] = ['bible', 'script', 'shot_list'];

function summarizeProject(documents: Document[], characters: Character[], shots: Shot[], assets: Asset[]): Omit<ProjectSummary, 'projectId'> {
  const approved = Object.fromEntries(kinds.map((kind) => [kind, Boolean(approvedOf(documents, kind))])) as Record<DocumentKind, boolean>;
  const cards = castCards({ characters, references: assets } as Parameters<typeof castCards>[0], {});
  const views = shotViews({ shots, assets, characters, jobs: [] } as unknown as Parameters<typeof shotViews>[0]);
  const keyframesApproved = shots.filter((shot) => shot.approvedKeyframeAssetId !== null).length;
  const clipsApproved = shots.filter((shot) => shot.approvedClipAssetId !== null).length;
  const episodeReady = assets.some((asset) => asset.kind === 'episode');
  return {
    ...stageFromCounts({
      episodeReady,
      shots: shots.length,
      clipsApproved,
      keyframesApproved,
      bibleApproved: approved.bible,
      scriptApproved: approved.script,
      shotListApproved: approved.shot_list,
      characters: characters.length,
      charactersApproved: characters.filter((character) => character.approvedAssetId !== null).length,
      documents: documents.length,
    }),
    needsReview: kinds.filter((kind) => latest(documents, kind)?.status === 'draft').length
      + cards.filter((card) => card.awaiting).length
      + views.reduce((count, view) => count + Number(!view.keyframeApproved && view.keyframe !== null) + Number(view.pendingClip !== null), 0),
    stale: kinds.filter((kind) => latest(documents, kind)?.status === 'stale').length
      + characters.filter((character) => character.staleAt !== null).length
      + shots.filter((shot) => shot.staleAt !== null).length,
    shots: shots.length,
    keyframesApproved,
    clipsApproved,
    episodeReady,
    scriptTitle: scriptTitleOf(documents),
    thumbnailAssetId: thumbnailOf(shots, assets),
  };
}

export function createProjectSummaryRepository(db: Database.Database) {
  return {
    list(): ProjectSummary[] {
      const projects = db.prepare('SELECT id, (SELECT COUNT(*) FROM episodes WHERE project_id = projects.id) AS episodes FROM projects ORDER BY created_at DESC').all() as Array<{ id: string; episodes: number }>;
      const documents = groupByProject((db.prepare(`SELECT * FROM documents WHERE ${latestEpisodeRows('documents')}`).all() as DocumentRow[]).map(mapDocument) as Document[]);
      const characters = groupByProject((db.prepare(`SELECT * FROM characters WHERE ${listed()}`).all() as CharacterRow[]).map(mapCharacter) as Character[]);
      const shots = groupByProject((db.prepare(`SELECT * FROM shots WHERE ${listed()} AND ${latestEpisodeRows('shots')}`).all() as ShotRow[]).map(mapShot) as Shot[]);
      const assets = groupByProject((db.prepare(`SELECT * FROM assets WHERE ${latestEpisodeRows('assets')}`).all() as AssetRow[]).map(mapAsset) as Asset[]);

      return projects.map(({ id, episodes }) => ({
        projectId: id,
        episodes,
        ...summarizeProject(documents.get(id) ?? [], characters.get(id) ?? [], shots.get(id) ?? [], assets.get(id) ?? []),
      }));
    },
    listEpisodes(projectId: string): EpisodeSummary[] {
      const projectEpisodes = (db.prepare('SELECT * FROM episodes WHERE project_id = ? ORDER BY number').all(projectId) as EpisodeRow[]).map(mapEpisode);
      const documents = (db.prepare('SELECT * FROM documents WHERE project_id = ?').all(projectId) as DocumentRow[]).map(mapDocument) as Document[];
      const characters = (db.prepare(`SELECT * FROM characters WHERE project_id = ? AND ${listed()}`).all(projectId) as CharacterRow[]).map(mapCharacter) as Character[];
      const shots = (db.prepare(`SELECT * FROM shots WHERE project_id = ? AND ${listed()}`).all(projectId) as ShotRow[]).map(mapShot) as Shot[];
      const assets = (db.prepare('SELECT * FROM assets WHERE project_id = ?').all(projectId) as AssetRow[]).map(mapAsset) as Asset[];
      const memoryByEpisode = new Map(memoryScripts(db, projectId).map((entry) => [entry.number, entry]));
      const priorScripts: Array<{ number: number; script: ScriptInput }> = [];

      return projectEpisodes.map((episode) => {
        const epDocuments = documents.filter((document) => document.kind === 'bible' || document.episodeId === episode.id);
        const epShots = shots.filter((shot) => shot.episodeId === episode.id);
        const epShotIds = new Set(epShots.map((shot) => shot.id));
        const epAssets = assets.filter((asset) => asset.episodeId === episode.id
          || (asset.shotId !== null && epShotIds.has(asset.shotId))
          || asset.kind === 'character_ref');
        const summary = summarizeProject(epDocuments, characters, epShots, epAssets);
        const memoryScript = memoryByEpisode.get(episode.number);
        const continuityChanged = episode.number > 1
          && memoryScript?.approved === true
          && episode.memoryDigest !== memoryDigest(foldSeriesMemory(priorScripts));
        if (memoryScript) priorScripts.push(memoryScript);
        return {
          id: episode.id,
          number: episode.number,
          ...(summary.scriptTitle !== undefined ? { scriptTitle: summary.scriptTitle } : {}),
          stage: summary.stage,
          reached: summary.reached,
          episodeReady: summary.episodeReady,
          ...(summary.thumbnailAssetId !== undefined ? { thumbnailAssetId: summary.thumbnailAssetId } : {}),
          continuityChanged,
          scriptApproved: memoryScript?.approved === true,
          castReady: characters.length > 0 && characters.every((character) => character.approvedAssetId !== null),
        };
      });
    },
  };
}
