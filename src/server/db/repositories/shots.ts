import type Database from 'better-sqlite3';
import type { Shot } from '../../../shared/schema';
import { episodeRows } from './episodes';
import { listed } from './listed';

export type ShotRow = { id:string; project_id:string; episode_id:string; shot_key:string; ordinal:number; duration_seconds:number; content_json:string; approved_keyframe_asset_id:string|null; approved_end_keyframe_asset_id:string|null; dismissed_end_keyframe_asset_id:string|null; approved_clip_asset_id:string|null; stale_at:string|null; created_at:string; updated_at:string };
export const mapShot = (row: ShotRow): Shot => ({ id:row.id, projectId:row.project_id, episodeId:row.episode_id, ordinal:row.ordinal, durationSeconds:row.duration_seconds, content:JSON.parse(row.content_json), approvedKeyframeAssetId:row.approved_keyframe_asset_id, approvedEndKeyframeAssetId:row.approved_end_keyframe_asset_id, dismissedEndKeyframeAssetId:row.dismissed_end_keyframe_asset_id, approvedClipAssetId:row.approved_clip_asset_id, staleAt:row.stale_at, createdAt:row.created_at, updatedAt:row.updated_at });
export function createShotRepository(db: Database.Database) {
  return { list: (projectId:string, episodeId:string) => (db.prepare(`SELECT * FROM shots WHERE project_id = @projectId AND ${episodeRows.shots} AND ${listed()} ORDER BY ordinal`).all({ projectId, episodeId }) as ShotRow[]).map(mapShot) };
}
