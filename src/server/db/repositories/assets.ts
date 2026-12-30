import type Database from 'better-sqlite3';
import { DriftCheck, type Asset, type AssetKind } from '../../../shared/schema';
import { episodeRows } from './episodes';

export type AssetInsert = {
  projectId:string; characterId?:string; shotId?:string; episodeId?:string; kind:AssetKind; provider:string; model?:string;
  sourceUrl?:string; mime:string; width?:number; height?:number; durationSeconds?:number; prompt?:string;
  seed?:number; costUsdMicros?:number; metadata?:unknown;
};
export type AssetRow = { id:string; project_id:string; character_id:string|null; shot_id:string|null; episode_id:string|null; kind:AssetKind; version:number; provider:string; model:string|null; local_path:string; source_url:string|null; mime_type:string; width:number|null; height:number|null; duration_seconds:number|null; prompt:string|null; seed:number|null; cost_usd_micros:number; metadata_json:string|null; drift_check_json:string|null; stale_at:string|null; created_at:string };
// A stored check that no longer parses reads as no check, so the asset list always loads.
const readDriftCheck = (json:string|null) => json === null ? null : DriftCheck.safeParse(JSON.parse(json)).data ?? null;
export const mapAsset = (row:AssetRow):Asset => ({ id:row.id, projectId:row.project_id, episodeId:row.episode_id, characterId:row.character_id, shotId:row.shot_id, kind:row.kind, version:row.version, provider:row.provider, model:row.model, sourceUrl:row.source_url, mime:row.mime_type, width:row.width, height:row.height, durationSeconds:row.duration_seconds, prompt:row.prompt, seed:row.seed, costUsdMicros:row.cost_usd_micros, metadata:row.metadata_json ? JSON.parse(row.metadata_json) : {}, driftCheck:readDriftCheck(row.drift_check_json), staleAt:row.stale_at, createdAt:row.created_at });

export function createAssetRepository(db:Database.Database) {
  function readAsset(row: AssetRow): Asset {
    const asset = mapAsset(row);
    const metadata = asset.metadata as { propReferenceRule?: unknown; jobId?: unknown } | null;
    if (asset.kind !== 'character_ref' || asset.provider !== 'fal' || !asset.characterId
      || metadata?.propReferenceRule !== 2 || typeof metadata.jobId !== 'string') return asset;

    // Rule 2 used authored neutral text when present. The job snapshot, not today's guide,
    // tells us which path produced this particular image.
    const planned = db.prepare(`
      SELECT json_extract(j.input_json, '$.requests[' || items.key || '].input.prop.neutralAppearance') AS appearance
      FROM jobs j JOIN json_each(j.input_json, '$.itemIds') items ON items.value = ?
      WHERE j.id = ? AND j.project_id = ? AND j.type = 'pipeline'
        AND json_extract(j.input_json, '$.requests[' || items.key || '].kind') = 'characterReference'
    `).get(asset.characterId, metadata.jobId, asset.projectId) as { appearance: unknown } | undefined;
    if (typeof planned?.appearance === 'string' && planned.appearance.trim()) {
      return { ...asset, metadata: { ...metadata, neutralAppearanceAuthored: true } };
    }
    return asset;
  }

  const row = (id:string) => db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as AssetRow | undefined;
  const get = (id:string) => { const value=row(id); return value && readAsset(value); };
  const insertRows = (rows:Array<{ input:AssetInsert; id:string; publish:(version:number)=>string }>):Asset[] => rows.map(({ input, id, publish }) => {
    const episodeId = input.kind === 'episode' || input.kind === 'subtitle' ? (input.episodeId ?? null) : null;
    const identity = [input.projectId, input.kind, input.characterId ?? null, input.shotId ?? null];
    const { version } = db.prepare(`SELECT coalesce(max(version), 0) + 1 AS version FROM assets
      WHERE project_id = ? AND kind = ? AND character_id IS ? AND shot_id IS ?`).get(...identity) as {version:number};
    const localPath=publish(version);
    db.prepare(`INSERT INTO assets
      (id, project_id, character_id, shot_id, episode_id, kind, version, provider, model, local_path, source_url, mime_type,
       width, height, duration_seconds, prompt, seed, cost_usd_micros, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id,input.projectId,input.characterId??null,input.shotId??null,episodeId,input.kind,version,input.provider,input.model??null,localPath,input.sourceUrl??null,input.mime,input.width??null,input.height??null,input.durationSeconds??null,input.prompt??null,input.seed??null,input.costUsdMicros??0,JSON.stringify(input.metadata??{}),new Date().toISOString());
    return get(id)!;
  });
  const insertNext = db.transaction((input:AssetInsert, id:string, publish:(version:number)=>string):Asset => insertRows([{ input, id, publish }])[0]);
  const insertGroup = db.transaction((rows:Array<{ input:AssetInsert; id:string; publish:(version:number)=>string }>, finalize?: (assets:Asset[]) => void) => {
    const assets = insertRows(rows);
    finalize?.(assets);
    return assets.map((asset) => get(asset.id)!);
  });
  return {
    row,
    get,
    /** The only write to an asset after insert besides `stale_at`. */
    setDriftCheck(id:string, check:DriftCheck) {
      const changed = db.prepare('UPDATE assets SET drift_check_json = ? WHERE id = ?').run(JSON.stringify(DriftCheck.parse(check)), id);
      if (!changed.changes) throw new Error(`asset ${id} not found`);
    },
    insertNext,
    insertGroup,
    list(projectId: string, episodeId: string | null, kind?: AssetKind): Asset[] {
      const rows = db.prepare(`SELECT * FROM assets WHERE project_id = @projectId AND ${episodeRows.assets}
        ${kind ? 'AND kind = @kind' : ''} ORDER BY created_at`).all({ projectId, episodeId, kind });
      return (rows as AssetRow[]).map(readAsset);
    },
  };
}
