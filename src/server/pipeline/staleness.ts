import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ZodType } from 'zod';
import { AssetKind, Bible, BibleCharacter, BibleProp, SHOT_FRAME_KINDS, ShotListShot, referenceSlugs, shotAssetImpactFingerprint, type ShotFrameKind, type CharacterKind, type Document, type DocumentKind, type StalenessImpact } from '../../shared/schema';
import { styleFingerprint } from '../../shared/style.js';
import { frameReferenceSlugs, shotReferenceSlugs } from '../../shared/prop-frame.js';
import { mapDocument, type DocumentRow } from '../db/repositories/documents.js';
import { listed } from '../db/repositories/listed.js';
import { continuityImpact, memoryDigest, seriesMemory } from './series-memory.js';

const now = () => new Date().toISOString();

function normalizeElement(schema: ZodType, raw: unknown): string {
  const parsed = schema.safeParse(raw);
  return JSON.stringify(parsed.success ? parsed.data : raw);
}

function normalizeStoredJson(schema: ZodType, json: string): string {
  try {
    return normalizeElement(schema, JSON.parse(json));
  } catch {
    return json;
  }
}

/** identity of the shot content a keyframe or clip was made from; a shot-list edit mid-generation makes the result stale. */
export function shotFingerprint(shot: unknown): string {
  // captions rewrite dialogue and subtitle without touching any image or motion input
  const visual = JSON.parse(normalizeElement(ShotListShot, shot)) as Record<string, unknown>;
  delete visual.dialogue;
  delete visual.subtitle;
  // adding or removing an end position drops or restores the action in the start keyframe prompt, but on purpose
  // it does not make an approved start keyframe (or a plain clip) stale; adding one must not rebuy them
  delete visual.endState;
  delete visual.ordinal;
  delete visual.shotKey;
  if (Array.isArray(visual.propStates) && !visual.propStates.length) delete visual.propStates;
  return createHash('sha256').update(JSON.stringify(visual)).digest('hex');
}

/** reference subjects of a stored shot row; legacy rows may lack propSlugs or propStates. */
function storedShot(contentJson: string): Parameters<typeof referenceSlugs>[0] & Pick<ShotListShot, 'propStates'> {
  const content = JSON.parse(contentJson) as { castSlugs?: unknown; propSlugs?: unknown; propStates?: unknown };
  return {
    castSlugs: Array.isArray(content.castSlugs) ? content.castSlugs as string[] : [],
    propSlugs: Array.isArray(content.propSlugs) ? content.propSlugs as string[] : [],
    ...(Array.isArray(content.propStates) ? { propStates: content.propStates as ShotListShot['propStates'] } : {}),
  };
}

function storedReferenceSlugs(contentJson: string): string[] {
  return referenceSlugs(storedShot(contentJson));
}

/**
 * The approved bible's props: the one source of prop names for the framing rules (keyframe gate, keyframe work,
 * reference currency and staleness), so they can never disagree about whether a prop is in frame.
 */
export function bibleProps(db: Database.Database, projectId: string): BibleProp[] {
  return approvedBible(db, projectId)?.props ?? [];
}

function staleAssets(
  db: Database.Database,
  timestamp: string,
  where: string,
  values: unknown[],
): void {
  db.prepare(`UPDATE assets SET stale_at = ? WHERE stale_at IS NULL AND ${where}`).run(timestamp, ...values);
}

function materializeBible(db: Database.Database, document: Extract<Document, { kind: 'bible' }>, timestamp: string): void {
  const current = db.prepare('SELECT id, slug FROM characters WHERE project_id = ?')
    .all(document.projectId) as Array<{ id: string; slug: string }>;
  const bySlug = new Map(current.map((row) => [row.slug, row.id]));

  const subjects: Array<{ kind: CharacterKind; slug: string; name: string; content: string }> = [
    ...document.content.characters.map((character) => ({
      kind: 'character' as const,
      slug: character.slug,
      name: character.name,
      content: JSON.stringify(character),
    })),
    ...(document.content.props ?? []).map((prop) => ({
      kind: 'prop' as const,
      slug: prop.slug,
      name: prop.name,
      content: JSON.stringify(prop),
    })),
  ];

  for (const subject of subjects) {
    const id = bySlug.get(subject.slug);
    if (id) {
      db.prepare('UPDATE characters SET name = ?, kind = ?, description_json = ?, retired_at = NULL, updated_at = ? WHERE id = ?')
        .run(subject.name, subject.kind, subject.content, timestamp, id);
    } else {
      db.prepare(`INSERT INTO characters
        (id, project_id, slug, name, kind, description_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), document.projectId, subject.slug, subject.name, subject.kind, subject.content, timestamp, timestamp);
    }
  }
}

type StoredShot = { id: string; shot_key: string; ordinal: number; duration_seconds: number; content_json: string; retired_at: string | null };
type ListedShot = Extract<Document, { kind: 'shot_list' }>['content']['shots'][number];

const sameShot = (row: StoredShot, shot: ListedShot) =>
  row.duration_seconds === shot.durationSeconds && shotFingerprint(JSON.parse(row.content_json)) === shotFingerprint(shot);
/** dialogue and subtitle: burned into the cut and its subtitle file, never into a frame */
const captions = (shot: unknown) => {
  const { dialogue, subtitle } = JSON.parse(normalizeElement(ShotListShot, shot)) as { dialogue?: string; subtitle?: string };
  return JSON.stringify([dialogue ?? null, subtitle ?? null]);
};
const endStateOf = (shot: unknown) => (JSON.parse(normalizeElement(ShotListShot, shot)) as { endState?: string }).endState ?? null;
const sameCaptions = (row: StoredShot, shot: ListedShot) => captions(JSON.parse(row.content_json)) === captions(shot);

/** The row a keyed shot writes to: the one with its key, listed or back from history. Its position never decides it. */
const rowFor = <T extends StoredShot>(rows: T[], shot: ListedShot): T | undefined => rows.find((row) => row.shot_key === shot.shotKey);
const storedShots = (db: Database.Database, projectId: string, episodeId: string) =>
  // listed rows first, in timeline order, so a keyless shot takes the listed twin before one from history
  db.prepare(`SELECT id, coalesce(shot_key, id) AS shot_key, ordinal, duration_seconds, content_json, stale_at, retired_at,
      (SELECT stale_at IS NOT NULL FROM assets WHERE id = shots.approved_keyframe_asset_id) AS frame_stale
    FROM shots WHERE project_id = ? AND episode_id = ? ORDER BY retired_at IS NOT NULL, ordinal`)
    .all(projectId, episodeId) as Array<StoredShot & { stale_at: string | null; frame_stale: number | null }>;

/**
 * The one owner of shot identity: every shot of the list gets its stable key and its position as ordinal. A shot keeps its key;
 * a shot without one (writer output, a version saved before keys existed) takes the key of an unclaimed row with the same
 * content, else a new key. Never the row at its position, so a frame never moves to another shot's content.
 */
function withShotKeys(db: Database.Database, document: Extract<Document, { kind: 'shot_list' }>): Extract<Document, { kind: 'shot_list' }> {
  const rows = storedShots(db, document.projectId, document.episodeId);
  const foreign = new Set((db.prepare('SELECT shot_key FROM shots WHERE project_id = ? AND episode_id IS NOT ?')
    .all(document.projectId, document.episodeId) as Array<{ shot_key: string }>).map(({ shot_key }) => shot_key));
  const claimed = new Set(document.content.shots.flatMap((shot) => shot.shotKey ? [shot.shotKey] : []));
  const shots = document.content.shots.map((shot, index) => {
    const shotKey = shot.shotKey
      ? foreign.has(shot.shotKey) ? randomUUID() : shot.shotKey
      : rows.find((row) => !claimed.has(row.shot_key) && sameShot(row, shot))?.shot_key ?? randomUUID();
    claimed.add(shotKey);
    return { ...shot, shotKey, ordinal: index + 1 };
  });
  return { ...document, content: { shots } };
}

function materializeShotList(
  db: Database.Database,
  document: Extract<Document, { kind: 'shot_list' }>,
  timestamp: string,
): void {
  const current = storedShots(db, document.projectId, document.episodeId);
  const episodeId = document.episodeId;
  for (const shot of document.content.shots) {
    const row = rowFor(current, shot);
    const content = JSON.stringify(shot);
    if (row) {
      // a shot that only moved keeps its last write time, so a version made before the move still waits for review
      const touched = row.retired_at !== null || !sameShot(row, shot) || !sameCaptions(row, shot) ? timestamp : null;
      db.prepare('UPDATE shots SET shot_key = ?, ordinal = ?, duration_seconds = ?, content_json = ?, retired_at = NULL, updated_at = coalesce(?, updated_at) WHERE id = ?')
        .run(shot.shotKey, shot.ordinal, shot.durationSeconds, content, touched, row.id);
    } else {
      db.prepare(`INSERT INTO shots
        (id, project_id, episode_id, shot_key, ordinal, duration_seconds, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), document.projectId, episodeId, shot.shotKey, shot.ordinal, shot.durationSeconds, content, timestamp, timestamp);
    }
  }
}

function staleDocumentDependents(
  db: Database.Database,
  timestamp: string,
  impact: StalenessImpact,
): void {
  const documentIds = [...impact.stale.documents.ids, ...impact.history.documents];
  if (documentIds.length) db.prepare(`UPDATE documents SET status = 'stale', updated_at = ? WHERE id IN (${documentIds.map(() => '?').join(',')})`).run(timestamp, ...documentIds);
  const characterIds = impact.stale.characters.ids;
  if (characterIds.length) db.prepare(`UPDATE characters SET stale_at = ?, updated_at = ? WHERE stale_at IS NULL AND id IN (${characterIds.map(() => '?').join(',')})`).run(timestamp, timestamp, ...characterIds);
  const shotIds = impact.stale.shots.ids;
  if (shotIds.length) db.prepare(`UPDATE shots SET stale_at = ?, updated_at = ? WHERE stale_at IS NULL AND id IN (${shotIds.map(() => '?').join(',')})`).run(timestamp, timestamp, ...shotIds);
  staleImpactAssets(db, timestamp, impact);
  // a row that left its document keeps its row and assets but is no longer part of the episode
  for (const table of ['characters', 'shots'] as const) {
    const ids = impact.retired[table].ids;
    if (ids.length) db.prepare(`UPDATE ${table} SET retired_at = ?, updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(timestamp, timestamp, ...ids);
  }
}

function staleImpactAssets(
  db: Database.Database,
  timestamp: string,
  impact: StalenessImpact,
): void {
  for (const { ids } of [...Object.values(impact.stale.assets), { ids: impact.history.assets }]) {
    if (ids.length) staleAssets(db, timestamp, `id IN (${ids.map(() => '?').join(',')})`, ids);
  }
}

type ImpactBucket = { count: number; ids: string[] };
const bucket = (ids: string[]): ImpactBucket => ({ count: ids.length, ids });
const emptyImpact = (): StalenessImpact => ({
  stale: {
    documents: bucket([]), characters: bucket([]), shots: bucket([]),
    assets: Object.fromEntries(AssetKind.options.map((kind) => [kind, bucket([])])) as Record<AssetKind, ImpactBucket>,
  },
  retired: { characters: bucket([]), shots: bucket([]) },
  added: { shots: [] },
  lines: { shots: [] },
  history: { documents: [], assets: [] },
  subjects: {},
  continuity: { episodes: [], changes: [] },
  episodeCount: 1,
  episodeHasPath: false,
});

/** listed rows whose key the approved document no longer names. */
function addRetired(db: Database.Database, impact: StalenessImpact, table: 'characters' | 'shots', projectId: string, keys: string[], episodeId?: string): void {
  const key = table === 'shots' ? 'coalesce(shot_key, id)' : 'slug';
  const rows = db.prepare(`SELECT id FROM ${table} WHERE project_id = ? AND ${listed()} ${episodeId ? 'AND episode_id = ?' : ''} AND ${key} NOT IN (${keys.map(() => '?').join(',')}) ORDER BY id`)
    .all(projectId, ...(episodeId ? [episodeId] : []), ...keys) as Array<{ id: string }>;
  impact.retired[table] = bucket(rows.map(({ id }) => id));
}

/**
 * A current asset is one a user sees: a listed shot's or character's approved version or a newer one waiting for review, or the
 * newest cut. Older versions go stale with it, as history, so they cannot be approved again, but are not counted.
 */
/** SQL list of the asset kinds drawn or animated from one shot's content: a change to that content stales them all. */
const shotFrameKinds = `(${SHOT_FRAME_KINDS.map((kind) => `'${kind}'`).join(', ')})`;
/** SQL: the shot column that approves an asset of kind `a.kind`. */
const approvedShotAsset = "CASE a.kind WHEN 'clip' THEN s.approved_clip_asset_id WHEN 'end_keyframe' THEN s.approved_end_keyframe_asset_id ELSE s.approved_keyframe_asset_id END";
/** SQL: a clip animated toward an end keyframe. */
const endFrameClip = "json_extract(metadata_json, '$.endSourceAssetId') IS NOT NULL";
const approvedColumn: Record<ShotFrameKind, string> = { keyframe: 'approved_keyframe_asset_id', end_keyframe: 'approved_end_keyframe_asset_id', clip: 'approved_clip_asset_id' };

const currentAsset = `CASE
  WHEN a.shot_id IS NOT NULL THEN (SELECT s.retired_at IS NULL AND a.version >= coalesce((SELECT v.version FROM assets v
    WHERE v.id = ${approvedShotAsset}), 0) FROM shots s WHERE s.id = a.shot_id)
  WHEN a.character_id IS NOT NULL THEN (SELECT c.retired_at IS NULL AND a.version >= coalesce((SELECT v.version FROM assets v WHERE v.id = c.approved_asset_id), 0)
    FROM characters c WHERE c.id = a.character_id)
  ELSE a.version = (SELECT max(v.version) FROM assets v WHERE v.project_id = a.project_id AND v.kind = a.kind AND v.episode_id IS a.episode_id AND v.shot_id IS NULL AND v.character_id IS NULL)
END`;
function addAssets(db: Database.Database, impact: StalenessImpact, where: string, values: unknown[]): void {
  const rows = db.prepare(`SELECT id, kind, coalesce(${currentAsset}, 0) AS current FROM assets a WHERE stale_at IS NULL AND ${where} ORDER BY id`).all(...values) as Array<{ id: string; kind: AssetKind; current: number }>;
  for (const row of rows) {
    if (row.current) impact.stale.assets[row.kind].ids.push(row.id);
    else impact.history.assets.push(row.id);
  }
  for (const kind of Object.keys(impact.stale.assets) as AssetKind[]) impact.stale.assets[kind].count = impact.stale.assets[kind].ids.length;
}
function finishImpact(db: Database.Database, projectId: string, impact: StalenessImpact, episodeIds: string[] | 'all'): StalenessImpact {
  const ids = (table: 'characters' | 'shots') => [...new Set([...impact.stale[table].ids, ...impact.retired[table].ids])];
  const characterIds = ids('characters');
  const shotIds = ids('shots');
  if (characterIds.length) {
    for (const row of db.prepare(`SELECT id, kind, name FROM characters WHERE id IN (${characterIds.map(() => '?').join(',')})`).all(...characterIds) as Array<{ id: string; kind: CharacterKind; name: string }>) {
      impact.subjects[row.id] = { kind: row.kind, name: row.name };
    }
  }
  if (shotIds.length) {
    for (const row of db.prepare(`SELECT s.id, s.ordinal, e.number AS episode FROM shots s JOIN episodes e ON e.id = s.episode_id
      WHERE s.id IN (${shotIds.map(() => '?').join(',')})`).all(...shotIds) as Array<{ id: string; ordinal: number; episode: number }>) {
      impact.subjects[row.id] = { kind: 'shot', ordinal: row.ordinal, episode: row.episode };
    }
  }
  impact.episodeCount = (db.prepare('SELECT count(*) AS count FROM episodes WHERE project_id = ?').get(projectId) as { count: number }).count;
  impact.episodeHasPath = Boolean(db.prepare(`SELECT 1 FROM assets WHERE project_id = ? AND kind = 'episode'
    AND local_path != '' ${cutScope(episodeIds)} LIMIT 1`).get(projectId, ...(episodeIds === 'all' ? [] : episodeIds)));
  return impact;
}
function addDocumentKinds(db: Database.Database, impact: StalenessImpact, projectId: string, kinds: DocumentKind[], episodeId?: string): void {
  if (kinds.length === 0) return;
  // current: each kind's approved and latest versions; older drafts are history
  const rows = db.prepare(`SELECT id, status = 'approved' OR version = (SELECT max(version) FROM documents v WHERE v.project_id = d.project_id AND v.episode_id IS d.episode_id AND v.kind = d.kind) AS current
    FROM documents d WHERE project_id = ? AND status != 'stale' ${episodeId ? 'AND episode_id = ?' : ''} AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY id`).all(projectId, ...(episodeId ? [episodeId] : []), ...kinds) as Array<{ id: string; current: number }>;
  impact.stale.documents.ids.push(...rows.filter((row) => row.current).map((row) => row.id));
  impact.history.documents.push(...rows.filter((row) => !row.current).map((row) => row.id));
  impact.stale.documents.count = impact.stale.documents.ids.length;
}

export function approvedBible(db: Database.Database, projectId: string) {
  const row = db.prepare("SELECT * FROM documents WHERE project_id = ? AND kind = 'bible' AND status = 'approved'")
    .get(projectId) as DocumentRow | undefined;
  if (!row) return undefined;
  let content: unknown;
  try { content = JSON.parse(row.content_json); } catch { return undefined; }
  const parsed = Bible.safeParse(content);
  if (parsed.success) return parsed.data;
  // A malformed style snapshot must not opt a historical project into anime.
  const stored = content as { visualRules?: Record<string, unknown> } | null;
  const legacy = Bible.safeParse({ ...stored, visualRules: { ...stored?.visualRules, style: undefined } });
  return legacy.data;
}

/** the guide's story without its cast and props: a change here can reach any shot */
const castless = (bible: Extract<Document, { kind: 'bible' }>['content']) => JSON.stringify({ ...bible, visualRules: undefined, characters: undefined, props: undefined });

/** A shot-list approval: retired, added, and changed shots by key; frames go stale only when their shot's picture changed. */
function planShotListStaleness(db: Database.Database, document: Extract<Document, { kind: 'shot_list' }>, impact: StalenessImpact): StalenessImpact {
  const { shots } = withShotKeys(db, document).content;
  const current = storedShots(db, document.projectId, document.episodeId);
  addRetired(db, impact, 'shots', document.projectId, shots.map((shot) => shot.shotKey!), document.episodeId);
  const listedKeys = current.filter((row) => row.retired_at === null).map((row) => row.shot_key);
  // a shot added, taken out, or moved changes the cut
  let changed = listedKeys.join() !== shots.map((shot) => shot.shotKey).join();
  let captionsChanged = false;
  const renamed: Record<string, number> = {};
  for (const shot of shots) {
    const row = rowFor(current, shot);
    const back = row?.retired_at !== null;
    // the first shot list adds to nothing: only an episode that already has shots gains one
    if (back && listedKeys.length) impact.added.shots.push(shot.ordinal);
    if (!row) continue;
    // a caption edit changes the burned-in cut and its subtitle file, not the frames (as the captions job does)
    if (!sameCaptions(row, shot)) {
      changed = captionsChanged = true;
      if (!back) impact.lines.shots.push(shot.ordinal);
    }
    // a retired row keeps its frames as history; one that comes back unchanged brings them back, current unless they went stale meanwhile
    if (sameShot(row, shot) && !(back && row.frame_stale)) {
      // the end state is drawn only into the end keyframe and the clips that end on one; a plain clip stays current
      if (endStateOf(JSON.parse(row.content_json)) !== endStateOf(shot)) {
        const clips = impact.stale.assets.clip.count;
        addAssets(db, impact, `shot_id = ? AND (kind = 'end_keyframe' OR (kind = 'clip' AND ${endFrameClip}))`, [row.id]);
        if (impact.stale.assets.clip.count > clips) changed = true;
      }
      continue;
    }
    changed = true;
    renamed[row.id] = shot.ordinal;
    if (row.stale_at === null) impact.stale.shots.ids.push(row.id);
    addAssets(db, impact, `shot_id = ? AND kind IN ${shotFrameKinds}`, [row.id]);
  }
  if (changed) addAssets(db, impact, "project_id = ? AND episode_id = ? AND kind = 'episode'", [document.projectId, document.episodeId]);
  if (captionsChanged) addAssets(db, impact, "project_id = ? AND episode_id = ? AND kind = 'subtitle'", [document.projectId, document.episodeId]);
  impact.stale.shots.count = impact.stale.shots.ids.length;
  finishImpact(db, document.projectId, impact, [document.episodeId]);
  // a stale shot is named by its place in the new list, a retired one by the place it leaves
  for (const [id, ordinal] of Object.entries(renamed)) {
    const subject = impact.subjects[id];
    if (subject?.kind === 'shot') subject.ordinal = ordinal;
  }
  return impact;
}

type GuideShot = { id: string; episode_id: string; content_json: string; stale_at: string | null; retired_at: string | null };
const guideShots = (db: Database.Database, projectId: string) =>
  db.prepare('SELECT id, episode_id, content_json, stale_at, retired_at FROM shots WHERE project_id = ? ORDER BY episode_id, ordinal')
    .all(projectId) as GuideShot[];

// Historical shot outputs also become stale, but a retired shot is not part of any current cut or script.
const affectedEpisodes = (shots: GuideShot[]) => [...new Set(shots.filter((shot) => shot.retired_at === null).map((shot) => shot.episode_id))];
const cutScope = (episodeIds: string[] | 'all') => episodeIds === 'all' ? '' : `AND episode_id IN (${episodeIds.map(() => '?').join(',')})`;
function addCuts(db: Database.Database, impact: StalenessImpact, projectId: string, episodeIds: string[] | 'all') {
  addAssets(db, impact, `project_id = ? AND kind = 'episode' ${cutScope(episodeIds)}`, [projectId, ...(episodeIds === 'all' ? [] : episodeIds)]);
}

/** A guide change: story reaches every episode; cast changes reach only episodes that show those subjects. */
function planBibleStaleness(db: Database.Database, document: Extract<Document, { kind: 'bible' }>, impact: StalenessImpact): StalenessImpact {
  const previous = approvedBible(db, document.projectId);
  const next = Bible.parse(document.content);
  const storyChanged = !previous || castless(previous) !== castless(next);
  const styleChanged = previous && styleFingerprint(previous.visualRules) !== styleFingerprint(next.visualRules);
  const bySlug = new Map<string, { kind: CharacterKind; normalized: string }>([
    ...next.characters.map((character) => [character.slug, { kind: 'character' as const, normalized: normalizeElement(BibleCharacter, character) }] as const),
    ...(next.props ?? []).map((prop) => [prop.slug, { kind: 'prop' as const, normalized: normalizeElement(BibleProp, prop) }] as const),
  ]);
  addRetired(db, impact, 'characters', document.projectId, [...bySlug.keys()]);
  const changedSlugs = new Set<string>();
  const current = db.prepare('SELECT id, slug, kind, description_json, stale_at, retired_at FROM characters WHERE project_id = ? ORDER BY slug')
    .all(document.projectId) as Array<{ id: string; slug: string; kind: CharacterKind; description_json: string; stale_at: string | null; retired_at: string | null }>;
  for (const row of current) {
    // A retired slug returning to the guide is an addition, not a change to a current entry.
    if (row.retired_at !== null) continue;
    const entry = bySlug.get(row.slug);
    const schema = row.kind === 'prop' ? BibleProp : BibleCharacter;
    if (entry && entry.kind === row.kind && normalizeStoredJson(schema, row.description_json) === entry.normalized) continue;
    changedSlugs.add(row.slug);
    if (entry && row.stale_at === null) impact.stale.characters.ids.push(row.id);
    if (!styleChanged) addAssets(db, impact, "character_id = ? AND kind = 'character_ref'", [row.id]);
  }
  const shots = storyChanged || changedSlugs.size ? guideShots(db, document.projectId)
    .filter((row) => storyChanged || storedReferenceSlugs(row.content_json).some((slug) => changedSlugs.has(slug))) : [];
  const episodes = affectedEpisodes(shots);
  if (storyChanged) addDocumentKinds(db, impact, document.projectId, ['script', 'shot_list']);
  else for (const episodeId of episodes) addDocumentKinds(db, impact, document.projectId, ['script', 'shot_list'], episodeId);
  impact.stale.shots = bucket(shots.filter((row) => row.stale_at === null && row.retired_at === null).map((row) => row.id));
  if (styleChanged || storyChanged) addAssets(db, impact, `project_id = ? AND kind IN ${shotFrameKinds}`, [document.projectId]);
  else for (const row of shots) addAssets(db, impact, `shot_id = ? AND kind IN ${shotFrameKinds}`, [row.id]);
  if (styleChanged) addAssets(db, impact, "project_id = ? AND kind = 'character_ref'", [document.projectId]);
  const cuts = styleChanged || storyChanged ? 'all' : episodes;
  addCuts(db, impact, document.projectId, cuts);
  impact.stale.characters.count = impact.stale.characters.ids.length;
  return finishImpact(db, document.projectId, impact, cuts);
}

/** Pure read-only forecast shared by the impact endpoint and approval's stale rules. */
export function planDocumentStaleness(db: Database.Database, document: Document): StalenessImpact {
  const impact = emptyImpact();
  if (document.kind === 'bible') return planBibleStaleness(db, document, impact);
  if (document.kind === 'shot_list') return planShotListStaleness(db, document, impact);
  // A new script changes only this episode's downstream work. Later episodes get a notice, not a stale write.
  impact.continuity = continuityImpact(db, document);
  addDocumentKinds(db, impact, document.projectId, ['shot_list'], document.episodeId);
  addAssets(db, impact, `project_id = ? AND ((episode_id = ? AND kind = 'episode')
    OR (shot_id IN (SELECT id FROM shots WHERE episode_id = ?) AND kind IN ${shotFrameKinds}))`,
  [document.projectId, document.episodeId, document.episodeId]);
  const rows = db.prepare(`SELECT id FROM shots WHERE project_id = ? AND episode_id = ? AND stale_at IS NULL AND ${listed()} ORDER BY ordinal`)
    .all(document.projectId, document.episodeId) as Array<{ id: string }>;
  impact.stale.shots = bucket(rows.map(({ id }) => id));
  return finishImpact(db, document.projectId, impact, [document.episodeId]);
}

export function planCharacterReferenceStaleness(db: Database.Database, characterId: string, assetId: string): StalenessImpact | undefined {
  const character = db.prepare('SELECT project_id, slug, approved_asset_id FROM characters WHERE id = ?').get(characterId) as { project_id: string; slug: string; approved_asset_id: string | null } | undefined;
  const asset = db.prepare("SELECT id FROM assets WHERE id = ? AND project_id = ? AND character_id = ? AND kind = 'character_ref'").get(assetId, character?.project_id, characterId) as { id: string } | undefined;
  if (!character || !asset) return undefined;
  const impact = emptyImpact();
  if (character.approved_asset_id === assetId) return finishImpact(db, character.project_id, impact, []);
  // a shot whose stills keep this prop out of frame draws no image of it, as if it were not tagged
  const props = bibleProps(db, character.project_id);
  const shots = guideShots(db, character.project_id)
    .filter((shot) => shotReferenceSlugs(storedShot(shot.content_json), props).includes(character.slug));
  // Character approval keeps shot rows current; only their derived outputs transition.
  for (const shot of shots) addAssets(db, impact, `shot_id = ? AND kind IN ${shotFrameKinds}`, [shot.id]);
  const episodes = affectedEpisodes(shots);
  addCuts(db, impact, character.project_id, episodes);
  return finishImpact(db, character.project_id, impact, episodes);
}

/** Plan before changing the approval pointer so current and historical assets are classified from the same state as the preview. */
export function planShotAssetStaleness(db: Database.Database, projectId: string, shotId: string, assetId: string): StalenessImpact | 'stale_source' | undefined {
  const target = db.prepare(`SELECT s.episode_id, a.kind, ${approvedShotAsset} AS approved_id
    FROM shots s JOIN assets a ON a.shot_id = s.id AND a.project_id = s.project_id
    WHERE s.project_id = ? AND s.id = ? AND a.id = ? AND a.kind IN ${shotFrameKinds}`)
    .get(projectId, shotId, assetId) as { episode_id: string; kind: ShotFrameKind; approved_id: string | null } | undefined;
  if (!target) return undefined;
  if (!isAssetSourceCurrent(db, assetId)) return 'stale_source';
  const impact = emptyImpact();
  if (target.approved_id === assetId) return finishImpact(db, projectId, impact, []);
  // a new start frame stales the clip and the end frame drawn from the old one
  if (target.kind === 'keyframe') addAssets(db, impact, "shot_id = ? AND kind IN ('clip', 'end_keyframe')", [shotId]);
  // a new end frame stales the clip, which ended on the old one or on none
  if (target.kind === 'end_keyframe') addAssets(db, impact, "shot_id = ? AND kind = 'clip'", [shotId]);
  addAssets(db, impact, "project_id = ? AND episode_id = ? AND kind IN ('episode', 'subtitle')", [projectId, target.episode_id]);
  return finishImpact(db, projectId, impact, [target.episode_id]);
}

export type ShotAssetChoice = { shotId: string; assetId: string };
/**
 * One plan for approving several shot versions at once: the union of each one's plan, every plan read from the state before any
 * of them is written, so an asset two approvals share (the episode cut) is counted once.
 */
export function planShotAssetsStaleness(db: Database.Database, projectId: string, choices: ShotAssetChoice[]): StalenessImpact | 'stale_source' | 'invalid' | undefined {
  // a batch is scoped to one episode, the same as a single approval
  const episodes = new Set(choices.map(({ shotId }) => (db.prepare('SELECT episode_id FROM shots WHERE project_id = ? AND id = ?')
    .get(projectId, shotId) as { episode_id: string } | undefined)?.episode_id));
  if (episodes.size > 1) return 'invalid';
  const plans: StalenessImpact[] = [];
  for (const { shotId, assetId } of choices) {
    const plan = planShotAssetStaleness(db, projectId, shotId, assetId);
    if (plan === undefined || plan === 'stale_source') return plan;
    plans.push(plan);
  }
  if (plans.length === 1) return plans[0];
  const union = (ids: string[]) => [...new Set(ids)].sort();
  const impact = emptyImpact();
  for (const kind of Object.keys(impact.stale.assets) as AssetKind[]) impact.stale.assets[kind] = bucket(union(plans.flatMap((plan) => plan.stale.assets[kind].ids)));
  impact.history.assets = union(plans.flatMap((plan) => plan.history.assets));
  impact.episodeCount = plans[0].episodeCount;
  impact.episodeHasPath = plans.some((plan) => plan.episodeHasPath);
  return impact;
}

export function setDocumentStatus(
  db: Database.Database,
  id: string,
  status: Document['status'],
  expectedApprovedId?: string | null,
): Document | { conflict: true; currentApprovedId: string | null } | undefined {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow | undefined;
    if (!row) return undefined;
    if (expectedApprovedId !== undefined) {
      // the impact the user confirmed was planned against this approved version; any other one means it is out of date
      const current = db.prepare("SELECT id FROM documents WHERE project_id = ? AND episode_id IS ? AND kind = ? AND status = 'approved'").get(row.project_id, row.episode_id, row.kind) as { id: string } | undefined;
      if ((current?.id ?? null) !== expectedApprovedId) return { conflict: true as const, currentApprovedId: current?.id ?? null };
    }
    const timestamp = now();

    if (status === 'approved') {
      let document = mapDocument({ ...row, status: 'approved', updated_at: timestamp });
      if (document.kind === 'shot_list') document = withShotKeys(db, document);
      const impact = planDocumentStaleness(db, document);
      db.prepare(`UPDATE documents
        SET status = 'draft', updated_at = ?
        WHERE project_id = ? AND episode_id IS ? AND kind = ? AND status = 'approved' AND id != ?`)
        .run(timestamp, row.project_id, row.episode_id, row.kind, id);
      db.prepare("UPDATE documents SET status = 'approved', updated_at = ?, approved_at = ? WHERE id = ?")
        .run(timestamp, timestamp, id);
      if (document.kind === 'bible') materializeBible(db, document, timestamp);
      if (document.kind === 'script') {
        const episode = db.prepare('SELECT number FROM episodes WHERE id = ?').get(document.episodeId) as { number: number } | undefined;
        if (episode) {
          const digest = memoryDigest(seriesMemory(db, document.projectId, episode.number));
          db.prepare('UPDATE episodes SET memory_digest = ?, updated_at = ? WHERE id = ?')
            .run(digest, timestamp, document.episodeId);
        }
      }
      if (document.kind === 'shot_list') {
        materializeShotList(db, document, timestamp);
        db.prepare('UPDATE documents SET content_json = ? WHERE id = ?').run(JSON.stringify(document.content), row.id);
      }
      staleDocumentDependents(db, timestamp, impact);
    } else {
      db.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, timestamp, id);
    }

    return mapDocument(db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow);
  })();
}

export function isAssetSourceCurrent(db: Database.Database, assetId: string): boolean {
  const asset = db.prepare(`SELECT project_id, character_id, shot_id, kind, metadata_json, stale_at
    FROM assets WHERE id = ?`).get(assetId) as {
      project_id: string;
      character_id: string | null;
      shot_id: string | null;
      kind: string;
      metadata_json: string;
      stale_at: string | null;
    } | undefined;
  if (!asset || asset.stale_at !== null) return false;
  const metadata = JSON.parse(asset.metadata_json) as { referenceAssetIds?: unknown; sourceAssetId?: unknown; endSourceAssetId?: unknown; styleFingerprint?: string; shotFingerprint?: string; endState?: unknown };
  if (metadata.styleFingerprint !== undefined) {
    const bible = approvedBible(db, asset.project_id);
    if (!bible || styleFingerprint(bible.visualRules) !== metadata.styleFingerprint) return false;
  }
  if (asset.kind === 'character_ref') return Boolean(db.prepare(`SELECT 1 FROM characters WHERE id = ? AND ${listed()}`).get(asset.character_id));
  if (!(SHOT_FRAME_KINDS as readonly string[]).includes(asset.kind)) return true;
  if (!asset.shot_id) return false;

  const shot = db.prepare(`SELECT project_id, content_json, approved_keyframe_asset_id, approved_end_keyframe_asset_id, retired_at
    FROM shots WHERE id = ?`).get(asset.shot_id) as {
      project_id: string;
      content_json: string;
      approved_keyframe_asset_id: string | null;
      approved_end_keyframe_asset_id: string | null;
      retired_at: string | null;
    } | undefined;
  if (!shot || shot.project_id !== asset.project_id || shot.retired_at !== null) return false;
  // older assets carry no fingerprint; approval staleness already covered their shot content
  if (metadata.shotFingerprint !== undefined && metadata.shotFingerprint !== shotFingerprint(JSON.parse(shot.content_json))) return false;

  if (asset.kind === 'clip') {
    return typeof metadata.sourceAssetId === 'string'
      && metadata.sourceAssetId === shot.approved_keyframe_asset_id
      && isAssetSourceCurrent(db, metadata.sourceAssetId)
      && (metadata.endSourceAssetId ?? null) === expectedClipEnd(db, shot);
  }

  // an end keyframe is drawn from the approved start frame toward the shot's end state, with the same references
  if (asset.kind === 'end_keyframe' && (typeof metadata.sourceAssetId !== 'string'
    || metadata.sourceAssetId !== shot.approved_keyframe_asset_id
    || metadata.endState !== endStateOf(JSON.parse(shot.content_json))
    || !isAssetSourceCurrent(db, metadata.sourceAssetId))) return false;

  const stored = storedShot(shot.content_json);
  // only a prop state can keep a prop out of frame: a shot without one needs no bible read
  const slugs = frameReferenceSlugs(stored, stored.propStates?.length ? bibleProps(db, asset.project_id) : [], asset.kind === 'end_keyframe' ? 'closing' : 'opening');
  const referenceAssetIds = metadata.referenceAssetIds;
  if (!Array.isArray(referenceAssetIds)) return false;
  const approvedBySlug = new Map((db.prepare(`SELECT slug, approved_asset_id FROM characters WHERE project_id = ?`)
    .all(asset.project_id) as Array<{ slug: string; approved_asset_id: string | null }>).map((row) => [row.slug, row.approved_asset_id]));
  const current = slugs.map((slug) => approvedBySlug.get(slug));
  return current.every((id): id is string => typeof id === 'string' && isAssetSourceCurrent(db, id))
    && current.length === referenceAssetIds.length
    && current.every((id, index) => id === referenceAssetIds[index]);
}

// a clip ends on the shot's approved current end frame while it has an end state, else on none
function expectedClipEnd(db: Database.Database, shot: { content_json: string; approved_end_keyframe_asset_id: string | null }): string | null {
  const endId = shot.approved_end_keyframe_asset_id;
  return endId && endStateOf(JSON.parse(shot.content_json)) !== null && isAssetSourceCurrent(db, endId) ? endId : null;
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
    staleImpactAssets(db, timestamp, impact);
    return 'updated';
  })();
}

export function approveShotAsset(
  db: Database.Database,
  shotId: string,
  assetId: string,
  kind: ShotFrameKind,
  expectedApprovedId?: string | null,
  expectedImpact?: string,
): ApprovalResult | 'impact_changed' {
  const shot = db.prepare('SELECT project_id FROM shots WHERE id = ?').get(shotId) as { project_id: string } | undefined;
  if (!shot) return 'not_found';
  const result = approveShotAssets(db, shot.project_id, kind, [{ shotId, assetId, expectedApprovedId }], expectedImpact);
  return typeof result === 'object' && 'impact' in result ? 'impact_changed' : result;
}

/**
 * Approves several versions of one kind in one transaction, or none. Every choice is checked (it belongs to its shot, its source is
 * current, the shot still approves `expectedApprovedId`), then the combined plan must still be `expectedImpact`; any refusal writes
 * nothing. A changed plan comes back whole, so the caller confirms the new one.
 */
export function approveShotAssets(
  db: Database.Database,
  projectId: string,
  kind: ShotFrameKind,
  choices: Array<ShotAssetChoice & { expectedApprovedId?: string | null }>,
  expectedImpact?: string,
): ApprovalResult | { impact: StalenessImpact } {
  return db.transaction(() => {
    if (new Set(choices.map((choice) => choice.shotId)).size !== choices.length) return 'invalid';
    for (const { shotId, assetId, expectedApprovedId } of choices) {
      const shot = db.prepare(`SELECT id, project_id, ${approvedColumn[kind]} AS approved_id FROM shots WHERE id = ?`)
        .get(shotId) as { id: string; project_id: string; approved_id: string | null } | undefined;
      const asset = db.prepare('SELECT id, project_id, shot_id, kind FROM assets WHERE id = ?')
        .get(assetId) as { id: string; project_id: string; shot_id: string | null; kind: string } | undefined;
      if (!shot || !asset || shot.project_id !== projectId) return 'not_found';
      if (asset.project_id !== shot.project_id || asset.shot_id !== shot.id || asset.kind !== kind) return 'invalid';
      if (!isAssetSourceCurrent(db, assetId)) return 'stale_source';
      const previous = shot.approved_id;
      if (expectedApprovedId !== undefined && previous !== expectedApprovedId) return { currentApprovedId: previous };
    }
    const impact = planShotAssetsStaleness(db, projectId, choices);
    if (impact === 'stale_source' || impact === 'invalid') return impact;
    if (!impact) return 'invalid';
    if (expectedImpact !== undefined && shotAssetImpactFingerprint(impact) !== expectedImpact) return { impact };

    const timestamp = now();
    const column = approvedColumn[kind];
    for (const { shotId, assetId } of choices) {
      db.prepare(`UPDATE shots SET ${column} = ?, stale_at = NULL, updated_at = ? WHERE id = ?`).run(assetId, timestamp, shotId);
      db.prepare('UPDATE assets SET stale_at = NULL WHERE id = ?').run(assetId);
    }
    staleImpactAssets(db, timestamp, impact);
    return 'updated';
  })();
}

/**
 * The user's choice not to use an end frame: `assetId` stops waiting for review and nothing is deleted; a newer version waits again.
 * The clip then runs with no end frame, so an approved end frame that went stale is let go too. That changes no staleness: a clip
 * ends only on a current approved end frame (`expectedClipEnd`), and a stale one already counts as none. A current approved end frame
 * is in use and is refused here (`in_use`): replacing it is an approval, with its own impact preview.
 */
export function dismissEndKeyframe(db: Database.Database, shotId: string, assetId: string): 'not_found' | 'invalid' | 'in_use' | 'updated' {
  return db.transaction(() => {
    const shot = db.prepare(`SELECT id, project_id, approved_end_keyframe_asset_id FROM shots WHERE id = ? AND ${listed()}`)
      .get(shotId) as { id: string; project_id: string; approved_end_keyframe_asset_id: string | null } | undefined;
    const asset = db.prepare('SELECT project_id, shot_id, kind FROM assets WHERE id = ?')
      .get(assetId) as { project_id: string; shot_id: string | null; kind: string } | undefined;
    if (!shot || !asset) return 'not_found';
    if (asset.project_id !== shot.project_id || asset.shot_id !== shot.id || asset.kind !== 'end_keyframe') return 'invalid';
    const approved = shot.approved_end_keyframe_asset_id;
    const inUse = approved !== null && isAssetSourceCurrent(db, approved) ? approved : null;
    if (inUse === assetId) return 'in_use';
    db.prepare('UPDATE shots SET dismissed_end_keyframe_asset_id = ?, approved_end_keyframe_asset_id = ? WHERE id = ?').run(assetId, inUse, shotId);
    return 'updated';
  })();
}
