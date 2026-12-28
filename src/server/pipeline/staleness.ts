import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Document, DocumentKind, AssetKind, StalenessImpact } from '../../shared/schema';

const now = () => new Date().toISOString();

type DocumentRow = {
  id: string;
  project_id: string;
  kind: DocumentKind;
  version: number;
  status: Document['status'];
  content_json: string;
  source_document_id: string | null;
  created_at: string;
  updated_at: string;
};

type CharacterRow = {
  id: string;
  slug: string;
  description_json: string;
  approved_asset_id: string | null;
  stale_at: string | null;
};

type ShotRow = {
  id: string;
  ordinal: number;
  duration_seconds: number;
  content_json: string;
  approved_keyframe_asset_id: string | null;
  approved_clip_asset_id: string | null;
  stale_at: string | null;
};

function mapDocument(row: DocumentRow): Document {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    version: row.version,
    status: row.status,
    content: JSON.parse(row.content_json),
    sourceDocumentId: row.source_document_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as Document;
}

function staleAssets(
  db: Database.Database,
  timestamp: string,
  where: string,
  values: unknown[],
): void {
  db.prepare(`UPDATE assets SET stale_at = ? WHERE stale_at IS NULL AND ${where}`).run(timestamp, ...values);
}

function staleShotOutputs(db: Database.Database, timestamp: string, shotId: string): void {
  staleAssets(db, timestamp, "shot_id = ? AND kind IN ('keyframe', 'clip')", [shotId]);
}

function staleEpisode(db: Database.Database, timestamp: string, projectId: string): void {
  staleAssets(db, timestamp, "project_id = ? AND kind = 'episode'", [projectId]);
}

function materializeBible(db: Database.Database, document: Extract<Document, { kind: 'bible' }>, timestamp: string): void {
  const current = db.prepare(`SELECT id, slug, description_json, approved_asset_id, stale_at
    FROM characters WHERE project_id = ?`)
    .all(document.projectId) as CharacterRow[];
  const bySlug = new Map(current.map((row) => [row.slug, row]));
  const seen = new Set<string>();

  for (const character of document.content.characters) {
    seen.add(character.slug);
    const existing = bySlug.get(character.slug);
    const content = JSON.stringify(character);
    if (!existing) {
      db.prepare(`INSERT INTO characters
        (id, project_id, slug, name, description_json, approved_asset_id, stale_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`)
        .run(randomUUID(), document.projectId, character.slug, character.name, content, timestamp, timestamp);
      continue;
    }

    const changed = existing.description_json !== content;
    db.prepare(`UPDATE characters
      SET name = ?, description_json = ?, stale_at = ?, updated_at = ?
      WHERE id = ?`)
      .run(character.name, content, changed ? timestamp : existing.stale_at, timestamp, existing.id);
    if (changed) {
      staleAssets(db, timestamp, "character_id = ? AND kind = 'character_ref'", [existing.id]);
    }
  }

  for (const character of current) {
    if (seen.has(character.slug)) continue;
    db.prepare('UPDATE characters SET stale_at = ?, updated_at = ? WHERE id = ?')
      .run(timestamp, timestamp, character.id);
    staleAssets(db, timestamp, "character_id = ? AND kind = 'character_ref'", [character.id]);
  }
}

function materializeShotList(
  db: Database.Database,
  document: Extract<Document, { kind: 'shot_list' }>,
  timestamp: string,
): void {
  const current = db.prepare(`SELECT id, ordinal, duration_seconds, content_json,
      approved_keyframe_asset_id, approved_clip_asset_id, stale_at
    FROM shots WHERE project_id = ?`)
    .all(document.projectId) as ShotRow[];
  const byOrdinal = new Map(current.map((row) => [row.ordinal, row]));
  const seen = new Set<number>();

  for (const shot of document.content.shots) {
    seen.add(shot.ordinal);
    const existing = byOrdinal.get(shot.ordinal);
    const content = JSON.stringify(shot);
    if (!existing) {
      db.prepare(`INSERT INTO shots
        (id, project_id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id,
         approved_clip_asset_id, stale_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`)
        .run(randomUUID(), document.projectId, shot.ordinal, shot.durationSeconds, content, timestamp, timestamp);
      continue;
    }

    const changed = existing.duration_seconds !== shot.durationSeconds || existing.content_json !== content;
    db.prepare(`UPDATE shots
      SET duration_seconds = ?, content_json = ?, stale_at = ?, updated_at = ?
      WHERE id = ?`)
      .run(shot.durationSeconds, content, changed ? timestamp : existing.stale_at, timestamp, existing.id);
    if (changed) staleShotOutputs(db, timestamp, existing.id);
  }

  for (const shot of current) {
    if (seen.has(shot.ordinal)) continue;
    db.prepare('UPDATE shots SET stale_at = ?, updated_at = ? WHERE id = ?')
      .run(timestamp, timestamp, shot.id);
    staleShotOutputs(db, timestamp, shot.id);
  }
}

function staleDocumentDependents(
  db: Database.Database,
  timestamp: string,
  impact: StalenessImpact,
): void {
  const documentIds = impact.stale.documents.ids;
  if (documentIds.length) db.prepare(`UPDATE documents SET status = 'stale', updated_at = ? WHERE id IN (${documentIds.map(() => '?').join(',')})`).run(timestamp, ...documentIds);
  const characterIds = impact.stale.characters.ids;
  if (characterIds.length) db.prepare(`UPDATE characters SET stale_at = ?, updated_at = ? WHERE stale_at IS NULL AND id IN (${characterIds.map(() => '?').join(',')})`).run(timestamp, timestamp, ...characterIds);
  const shotIds = impact.stale.shots.ids;
  if (shotIds.length) db.prepare(`UPDATE shots SET stale_at = ?, updated_at = ? WHERE stale_at IS NULL AND id IN (${shotIds.map(() => '?').join(',')})`).run(timestamp, timestamp, ...shotIds);
  for (const kind of Object.keys(impact.stale.assets) as AssetKind[]) {
    const ids = impact.stale.assets[kind].ids;
    if (ids.length) db.prepare(`UPDATE assets SET stale_at = ? WHERE stale_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).run(timestamp, ...ids);
  }
}

type ImpactBucket = { count: number; ids: string[] };
const bucket = (ids: string[]): ImpactBucket => ({ count: ids.length, ids });
const emptyImpact = (): StalenessImpact => ({
  stale: {
    documents: bucket([]), characters: bucket([]), shots: bucket([]),
    assets: Object.fromEntries((['character_ref', 'keyframe', 'clip', 'episode', 'subtitle'] as AssetKind[]).map((kind) => [kind, bucket([])])) as Record<AssetKind, ImpactBucket>,
  },
  episodePlayable: true,
});

function addAssets(db: Database.Database, impact: StalenessImpact, where: string, values: unknown[]): void {
  const rows = db.prepare(`SELECT id, kind FROM assets WHERE stale_at IS NULL AND ${where} ORDER BY id`).all(...values) as Array<{ id: string; kind: AssetKind }>;
  for (const row of rows) impact.stale.assets[row.kind].ids.push(row.id);
  for (const kind of Object.keys(impact.stale.assets) as AssetKind[]) impact.stale.assets[kind].count = impact.stale.assets[kind].ids.length;
}
function finishImpact(db: Database.Database, projectId: string, impact: StalenessImpact): StalenessImpact {
  const episode = db.prepare("SELECT id, local_path FROM assets WHERE project_id = ? AND kind = 'episode' ORDER BY created_at DESC LIMIT 1").get(projectId) as { id: string; local_path: string } | undefined;
  // staleness schedules replacement; the retained episode file remains playable until that job finishes.
  impact.episodePlayable = Boolean(episode?.id && episode.local_path);
  return impact;
}
function addDocumentKinds(db: Database.Database, impact: StalenessImpact, projectId: string, kinds: DocumentKind[]): void {
  if (kinds.length === 0) return;
  const rows = db.prepare(`SELECT id FROM documents WHERE project_id = ? AND status != 'stale' AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY id`).all(projectId, ...kinds) as Array<{ id: string }>;
  impact.stale.documents.ids.push(...rows.map((row) => row.id));
  impact.stale.documents.count = impact.stale.documents.ids.length;
}

/** Pure read-only forecast shared by the impact endpoint and approval's stale rules. */
export function planDocumentStaleness(db: Database.Database, document: Document): StalenessImpact {
  const impact = emptyImpact();
  if (document.kind === 'bible') {
    addDocumentKinds(db, impact, document.projectId, ['script', 'shot_list']);
    addAssets(db, impact, 'project_id = ? AND kind IN (\'keyframe\', \'clip\', \'episode\')', [document.projectId]);
    const shots = db.prepare("SELECT id FROM shots WHERE project_id = ? AND stale_at IS NULL ORDER BY ordinal").all(document.projectId) as Array<{ id: string }>;
    impact.stale.shots.ids.push(...shots.map((row) => row.id));
    impact.stale.shots.count = impact.stale.shots.ids.length;
    const current = db.prepare('SELECT id, slug, description_json, stale_at FROM characters WHERE project_id = ? ORDER BY slug').all(document.projectId) as Array<{ id: string; slug: string; description_json: string; stale_at: string | null }>;
    const bySlug = new Map(current.map((row) => [row.slug, row]));
    const seen = new Set<string>();
    for (const character of document.content.characters) {
      seen.add(character.slug);
      const row = bySlug.get(character.slug);
      if (row && row.stale_at === null && row.description_json !== JSON.stringify(character)) {
        impact.stale.characters.ids.push(row.id);
        addAssets(db, impact, "character_id = ? AND kind = 'character_ref'", [row.id]);
      }
    }
    for (const row of current) if (row.stale_at === null && !seen.has(row.slug)) {
      impact.stale.characters.ids.push(row.id);
      addAssets(db, impact, "character_id = ? AND kind = 'character_ref'", [row.id]);
    }
  } else if (document.kind === 'script') {
    addDocumentKinds(db, impact, document.projectId, ['shot_list']);
    addAssets(db, impact, 'project_id = ? AND kind IN (\'keyframe\', \'clip\', \'episode\')', [document.projectId]);
    const rows = db.prepare("SELECT id FROM shots WHERE project_id = ? AND stale_at IS NULL ORDER BY ordinal").all(document.projectId) as Array<{ id: string }>;
    impact.stale.shots.ids.push(...rows.map((row) => row.id));
  } else {
    addAssets(db, impact, "project_id = ? AND kind = 'episode'", [document.projectId]);
    const current = db.prepare('SELECT id, ordinal, duration_seconds, content_json, stale_at FROM shots WHERE project_id = ? ORDER BY ordinal').all(document.projectId) as Array<{ id: string; ordinal: number; duration_seconds: number; content_json: string; stale_at: string | null }>;
    const byOrdinal = new Map(current.map((row) => [row.ordinal, row]));
    const seen = new Set<number>();
    for (const shot of document.content.shots) {
      seen.add(shot.ordinal);
      const row = byOrdinal.get(shot.ordinal);
      if (row && row.stale_at === null && (row.duration_seconds !== shot.durationSeconds || row.content_json !== JSON.stringify(shot))) {
        impact.stale.shots.ids.push(row.id);
        addAssets(db, impact, "shot_id = ? AND kind IN ('keyframe', 'clip')", [row.id]);
      }
    }
    for (const row of current) if (row.stale_at === null && !seen.has(row.ordinal)) {
      impact.stale.shots.ids.push(row.id);
      addAssets(db, impact, "shot_id = ? AND kind IN ('keyframe', 'clip')", [row.id]);
    }
  }
  impact.stale.shots.count = impact.stale.shots.ids.length;
  impact.stale.characters.count = impact.stale.characters.ids.length;
  return finishImpact(db, document.projectId, impact);
}

export function planCharacterReferenceStaleness(db: Database.Database, characterId: string, assetId: string): StalenessImpact | undefined {
  const character = db.prepare('SELECT project_id, slug, approved_asset_id FROM characters WHERE id = ?').get(characterId) as { project_id: string; slug: string; approved_asset_id: string | null } | undefined;
  const asset = db.prepare("SELECT id FROM assets WHERE id = ? AND project_id = ? AND character_id = ? AND kind = 'character_ref'").get(assetId, character?.project_id, characterId) as { id: string } | undefined;
  if (!character || !asset) return undefined;
  const impact = emptyImpact();
  if (character.approved_asset_id === assetId) return finishImpact(db, character.project_id, impact);
  const shots = db.prepare('SELECT id FROM shots WHERE project_id = ? AND stale_at IS NULL AND EXISTS (SELECT 1 FROM json_each(shots.content_json, \'$.castSlugs\') WHERE json_each.value = ?) ORDER BY ordinal').all(character.project_id, character.slug) as Array<{ id: string }>;
  // character approval keeps shot rows current; only their derived outputs transition.
  for (const shot of shots) addAssets(db, impact, "shot_id = ? AND kind IN ('keyframe', 'clip')", [shot.id]);
  addAssets(db, impact, "project_id = ? AND kind = 'episode'", [character.project_id]);
  impact.stale.shots.count = impact.stale.shots.ids.length;
  return finishImpact(db, character.project_id, impact);
}

export function setDocumentStatus(
  db: Database.Database,
  id: string,
  status: Document['status'],
): Document | undefined {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow | undefined;
    if (!row) return undefined;
    const timestamp = now();

    if (status === 'approved') {
      const candidate = mapDocument({ ...row, status: 'approved' });
      const impact = planDocumentStaleness(db, candidate);
      db.prepare(`UPDATE documents
        SET status = 'draft', updated_at = ?
        WHERE project_id = ? AND kind = ? AND status = 'approved' AND id != ?`)
        .run(timestamp, row.project_id, row.kind, id);
      db.prepare("UPDATE documents SET status = 'approved', updated_at = ? WHERE id = ?")
        .run(timestamp, id);
      const document = mapDocument({ ...row, status: 'approved', updated_at: timestamp });
      if (document.kind === 'bible') materializeBible(db, document, timestamp);
      if (document.kind === 'shot_list') materializeShotList(db, document, timestamp);
      staleDocumentDependents(db, timestamp, impact);
    } else {
      db.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, timestamp, id);
    }

    return mapDocument(db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow);
  })();
}

export function isAssetSourceCurrent(db: Database.Database, assetId: string): boolean {
  const asset = db.prepare(`SELECT project_id, shot_id, kind, metadata_json, stale_at
    FROM assets WHERE id = ?`).get(assetId) as {
      project_id: string;
      shot_id: string | null;
      kind: string;
      metadata_json: string;
      stale_at: string | null;
    } | undefined;
  if (!asset || asset.stale_at !== null) return false;
  if (asset.kind !== 'keyframe' && asset.kind !== 'clip') return true;
  if (!asset.shot_id) return false;

  const shot = db.prepare(`SELECT project_id, content_json, approved_keyframe_asset_id
    FROM shots WHERE id = ?`).get(asset.shot_id) as {
      project_id: string;
      content_json: string;
      approved_keyframe_asset_id: string | null;
    } | undefined;
  if (!shot || shot.project_id !== asset.project_id) return false;
  const metadata = JSON.parse(asset.metadata_json) as { referenceAssetIds?: unknown; sourceAssetId?: unknown };

  if (asset.kind === 'clip') {
    return typeof metadata.sourceAssetId === 'string'
      && metadata.sourceAssetId === shot.approved_keyframe_asset_id
      && isAssetSourceCurrent(db, metadata.sourceAssetId);
  }

  const content = JSON.parse(shot.content_json) as { castSlugs?: unknown };
  const castSlugs = Array.isArray(content.castSlugs) ? content.castSlugs : [];
  const referenceAssetIds = metadata.referenceAssetIds;
  if (!Array.isArray(referenceAssetIds)) return false;
  const approvedBySlug = new Map((db.prepare(`SELECT slug, approved_asset_id FROM characters WHERE project_id = ?`)
    .all(asset.project_id) as Array<{ slug: string; approved_asset_id: string | null }>).map((row) => [row.slug, row.approved_asset_id]));
  const current = castSlugs.map((slug) => typeof slug === 'string' ? approvedBySlug.get(slug) : undefined);
  return current.every((id): id is string => typeof id === 'string' && isAssetSourceCurrent(db, id))
    && current.length === referenceAssetIds.length
    && current.every((id, index) => id === referenceAssetIds[index]);
}

export function finalizeAssetSourceCurrency(db: Database.Database, assetId: string): boolean {
  const finalize = () => {
    const current = isAssetSourceCurrent(db, assetId);
    if (!current) db.prepare('UPDATE assets SET stale_at = coalesce(stale_at, ?) WHERE id = ?').run(now(), assetId);
    return current;
  };
  return db.inTransaction ? finalize() : db.transaction(finalize)();
}

type ApprovalResult = 'not_found' | 'invalid' | 'stale_source' | 'updated' | { currentApprovedId: string | null };

export function approveCharacterAsset(
  db: Database.Database,
  characterId: string,
  assetId: string,
  expectedApprovedId?: string | null,
): ApprovalResult {
  return db.transaction(() => {
    const character = db.prepare(`SELECT id, project_id, slug, approved_asset_id
      FROM characters WHERE id = ?`)
      .get(characterId) as { id: string; project_id: string; slug: string; approved_asset_id: string | null } | undefined;
    const asset = db.prepare('SELECT id, project_id, character_id, kind FROM assets WHERE id = ?')
      .get(assetId) as { id: string; project_id: string; character_id: string | null; kind: string } | undefined;
    if (!character || !asset) return 'not_found';
    if (asset.project_id !== character.project_id || asset.character_id !== character.id || asset.kind !== 'character_ref') {
      return 'invalid';
    }
    if (!isAssetSourceCurrent(db, assetId)) return 'stale_source';
    if (expectedApprovedId !== undefined && character.approved_asset_id !== expectedApprovedId) {
      return { conflict: true, currentApprovedId: character.approved_asset_id };
    }

    const impact = planCharacterReferenceStaleness(db, characterId, assetId)!;
    const timestamp = now();
    db.prepare(`UPDATE characters
      SET approved_asset_id = ?, stale_at = NULL, updated_at = ?
      WHERE id = ?`)
      .run(assetId, timestamp, character.id);
    db.prepare('UPDATE assets SET stale_at = NULL WHERE id = ?').run(assetId);
    if (character.approved_asset_id === assetId) return 'updated';

    for (const kind of Object.keys(impact.stale.assets) as AssetKind[]) {
      const ids = impact.stale.assets[kind].ids;
      if (ids.length) db.prepare(`UPDATE assets SET stale_at = ? WHERE stale_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).run(timestamp, ...ids);
    }
    return 'updated';
  })();
}

export function approveShotAsset(
  db: Database.Database,
  shotId: string,
  assetId: string,
  kind: 'keyframe' | 'clip',
  expectedApprovedId?: string | null,
): ApprovalResult {
  return db.transaction(() => {
    const shot = db.prepare(`SELECT id, project_id, approved_keyframe_asset_id, approved_clip_asset_id
      FROM shots WHERE id = ?`)
      .get(shotId) as {
        id: string;
        project_id: string;
        approved_keyframe_asset_id: string | null;
        approved_clip_asset_id: string | null;
      } | undefined;
    const asset = db.prepare('SELECT id, project_id, shot_id, kind FROM assets WHERE id = ?')
      .get(assetId) as { id: string; project_id: string; shot_id: string | null; kind: string } | undefined;
    if (!shot || !asset) return 'not_found';
    if (asset.project_id !== shot.project_id || asset.shot_id !== shot.id || asset.kind !== kind) {
      return 'invalid';
    }
    const previous = kind === 'keyframe' ? shot.approved_keyframe_asset_id : shot.approved_clip_asset_id;
    if (!isAssetSourceCurrent(db, assetId)) return 'stale_source';
    if (expectedApprovedId !== undefined && previous !== expectedApprovedId) {
      return { conflict: true, currentApprovedId: previous };
    }

    const timestamp = now();
    const column = kind === 'keyframe' ? 'approved_keyframe_asset_id' : 'approved_clip_asset_id';
    db.prepare(`UPDATE shots SET ${column} = ?, stale_at = NULL, updated_at = ? WHERE id = ?`)
      .run(assetId, timestamp, shot.id);
    db.prepare('UPDATE assets SET stale_at = NULL WHERE id = ?').run(assetId);
    if (previous === assetId) return 'updated';

    if (kind === 'keyframe') {
      staleAssets(db, timestamp, "shot_id = ? AND kind = 'clip'", [shot.id]);
    }
    staleEpisode(db, timestamp, shot.project_id);
    return 'updated';
  })();
}
