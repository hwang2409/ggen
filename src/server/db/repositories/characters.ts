import type Database from 'better-sqlite3';
import type { Character, CharacterKind } from '../../../shared/schema';
import { listed } from './listed';

// A characters row is a reference subject (a character or a prop).
export type CharacterRow = { id:string; project_id:string; slug:string; name:string; kind:CharacterKind; description_json:string; approved_asset_id:string|null; stale_at:string|null; created_at:string; updated_at:string };
export const mapCharacter = (row: CharacterRow): Character => ({ id:row.id, projectId:row.project_id, slug:row.slug, name:row.name, kind:row.kind, description:JSON.parse(row.description_json), approvedAssetId:row.approved_asset_id, staleAt:row.stale_at, createdAt:row.created_at, updatedAt:row.updated_at });
export function createCharacterRepository(db: Database.Database) {
  return { list: (projectId:string) => (db.prepare(`SELECT * FROM characters WHERE project_id = ? AND ${listed()} ORDER BY created_at`).all(projectId) as CharacterRow[]).map(mapCharacter) };
}
