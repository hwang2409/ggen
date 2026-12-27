import type Database from 'better-sqlite3';
import type { ProjectSummary } from '../../../shared/schema';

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
  const storyReady = row.bible_approved === 1 && row.script_approved === 1 && row.shot_list_approved === 1;
  const castReady = storyReady && row.characters === row.characters_approved;
  let stage: ProjectSummary['stage'] = 'story';
  if (row.episode_ready || (row.shots > 0 && row.clips_approved === row.shots)) stage = 'review';
  else if (row.shots > 0 || castReady) stage = 'board';
  else if (row.bible_approved) stage = 'cast';

  let stageLabel = 'no draft yet';
  if (row.episode_ready) stageLabel = 'episode assembled';
  else if (row.clips_approved > 0) stageLabel = `${row.clips_approved}/${row.shots} clips`;
  else if (row.shots > 0) stageLabel = `${row.keyframes_approved}/${row.shots} keyframes`;
  else if (row.shot_list_approved) stageLabel = 'shot list approved';
  else if (row.script_approved) stageLabel = 'script approved';
  else if (row.bible_approved) stageLabel = 'bible approved';
  else if (row.documents > 0) stageLabel = 'bible draft';
  return { stage, stageLabel };
}

export function createProjectSummaryRepository(db: Database.Database) {
  return {
    list(): ProjectSummary[] {
      const rows = db.prepare(`
        WITH latest_documents AS (
          SELECT d.* FROM documents d
          INNER JOIN (SELECT project_id, kind, max(version) AS version FROM documents GROUP BY project_id, kind) latest
            ON latest.project_id = d.project_id AND latest.kind = d.kind AND latest.version = d.version
        ),
        latest_assets AS (
          SELECT a.* FROM assets a
          INNER JOIN (
            SELECT project_id, kind, character_id, shot_id, max(version) AS version
            FROM assets WHERE kind IN ('character_ref', 'keyframe', 'clip')
            GROUP BY project_id, kind, character_id, shot_id
          ) latest ON latest.project_id = a.project_id AND latest.kind = a.kind
            AND latest.version = a.version
            AND latest.character_id IS a.character_id AND latest.shot_id IS a.shot_id
        ),
        approved_documents AS (
          SELECT project_id,
            max(CASE WHEN kind = 'bible' AND status = 'approved' THEN 1 ELSE 0 END) AS bible_approved,
            max(CASE WHEN kind = 'script' AND status = 'approved' THEN 1 ELSE 0 END) AS script_approved,
            max(CASE WHEN kind = 'shot_list' AND status = 'approved' THEN 1 ELSE 0 END) AS shot_list_approved
          FROM documents GROUP BY project_id
        ),
        document_stats AS (
          SELECT project_id, count(*) AS documents,
            max(CASE WHEN kind = 'bible' AND status = 'approved' THEN 1 ELSE 0 END) AS bible_approved,
            max(CASE WHEN kind = 'script' AND status = 'approved' THEN 1 ELSE 0 END) AS script_approved,
            max(CASE WHEN kind = 'shot_list' AND status = 'approved' THEN 1 ELSE 0 END) AS shot_list_approved,
            sum(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale
          FROM latest_documents GROUP BY project_id
        ),
        character_stats AS (
          SELECT c.project_id, count(c.id) AS characters,
            sum(CASE WHEN r.id IS NOT NULL AND r.stale_at IS NULL AND c.approved_asset_id IS NOT r.id THEN 1 ELSE 0 END) AS needs_review,
            sum(CASE WHEN c.stale_at IS NOT NULL THEN 1 ELSE 0 END) AS stale
          FROM characters c LEFT JOIN latest_assets r ON r.character_id = c.id AND r.kind = 'character_ref'
          GROUP BY c.project_id
        ),
        approved_character_stats AS (
          SELECT c.project_id, sum(CASE WHEN c.approved_asset_id IS NOT NULL THEN 1 ELSE 0 END) AS approved
          FROM characters c GROUP BY c.project_id
        ),
        shot_stats AS (
          SELECT s.project_id, count(s.id) AS shots,
            sum(CASE WHEN k.id IS NOT NULL AND k.stale_at IS NULL AND s.approved_keyframe_asset_id IS NOT k.id THEN 1 ELSE 0 END)
              + sum(CASE WHEN c.id IS NOT NULL AND c.stale_at IS NULL AND s.approved_clip_asset_id IS NOT c.id THEN 1 ELSE 0 END) AS needs_review,
            sum(CASE WHEN s.stale_at IS NOT NULL THEN 1 ELSE 0 END) AS stale
          FROM shots s
          LEFT JOIN latest_assets k ON k.shot_id = s.id AND k.kind = 'keyframe'
          LEFT JOIN latest_assets c ON c.shot_id = s.id AND c.kind = 'clip'
          GROUP BY s.project_id
        ),
        approved_shot_stats AS (
          SELECT project_id,
            sum(CASE WHEN approved_keyframe_asset_id IS NOT NULL THEN 1 ELSE 0 END) AS keyframes_approved,
            sum(CASE WHEN approved_clip_asset_id IS NOT NULL THEN 1 ELSE 0 END) AS clips_approved
          FROM shots GROUP BY project_id
        ),
        episode_stats AS (
          SELECT project_id, max(CASE WHEN kind = 'episode' THEN 1 ELSE 0 END) AS episode_ready
          FROM assets GROUP BY project_id
        )
        SELECT p.id AS project_id,
          coalesce(d.documents, 0) AS documents,
          coalesce(ad.bible_approved, 0) AS bible_approved,
          coalesce(ad.script_approved, 0) AS script_approved,
          coalesce(ad.shot_list_approved, 0) AS shot_list_approved,
          coalesce(ch.characters, 0) AS characters,
          coalesce(ac.approved, 0) AS characters_approved,
          coalesce(sh.shots, 0) AS shots,
          coalesce(ash.keyframes_approved, 0) AS keyframes_approved,
          coalesce(ash.clips_approved, 0) AS clips_approved,
          coalesce(e.episode_ready, 0) AS episode_ready,
          coalesce(ch.needs_review, 0) + coalesce(sh.needs_review, 0)
            + coalesce((SELECT sum(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) FROM latest_documents ld WHERE ld.project_id = p.id), 0) AS needs_review,
          coalesce(d.stale, 0) + coalesce(ch.stale, 0) + coalesce(sh.stale, 0) AS stale
        FROM projects p
        LEFT JOIN document_stats d ON d.project_id = p.id
        LEFT JOIN approved_documents ad ON ad.project_id = p.id
        LEFT JOIN character_stats ch ON ch.project_id = p.id
        LEFT JOIN approved_character_stats ac ON ac.project_id = p.id
        LEFT JOIN shot_stats sh ON sh.project_id = p.id
        LEFT JOIN approved_shot_stats ash ON ash.project_id = p.id
        LEFT JOIN episode_stats e ON e.project_id = p.id
        ORDER BY p.created_at DESC
      `).all() as SummaryRow[];
      return rows.map((row) => {
        const { stage, stageLabel } = deriveProjectStage(row);
        return {
          projectId: row.project_id, stage, stageLabel,
          needsReview: row.needs_review, stale: row.stale, shots: row.shots,
          keyframesApproved: row.keyframes_approved, clipsApproved: row.clips_approved,
          episodeReady: Boolean(row.episode_ready),
        };
      });
    },
  };
}
