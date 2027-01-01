/**
 * What every pipeline action module shares: the handler interface the orchestrator dispatches to, the stored job input,
 * the deps, the gate error, and the project and shot rows a plan reads.
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { PipelineActionSchema, type GenerationAction } from '../../shared/actions.js';
import { CAST_REFERENCES_MAX, laterActions, referenceSlugs, type BibleInput, type CharacterKind, type Document, type Project, type ShotListInput, type ShotListShot } from '../../shared/schema/index.js';
import type { createAssetStorage } from '../assets/storage.js';
import { EpisodeScopeError } from '../db/repositories/episodes.js';
import { createDocumentRepository } from '../db/repositories/index.js';
import { listed } from '../db/repositories/listed.js';
import type { Call, Job, JobContext, PlannedCall } from '../jobs/index.js';
import { MediaProfileSchema, type CastReference, type CostEstimate, type GenerationProvider, type GenerationRequest } from '../providers/types.js';
import { isAssetSourceCurrent } from './staleness.js';

/**
 * A precondition a plan does not meet: `message` says what is missing, `blockedReason` is what the board shows on the
 * estimate. Both are user-facing text.
 */
export class GateError extends Error {
  constructor(message: string, readonly blockedReason: string = message) {
    super(message);
    this.name = 'GateError';
  }
}

// Active-work estimates also read legacy kind-only request records.
const PersistedMediaProfile = z.object({ input: z.object({ mediaProfile: MediaProfileSchema.optional() }).optional() });

const GenerationRequestValue = z.custom<GenerationRequest>((value) => {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  if (value.kind !== 'characterReference' && value.kind !== 'keyframe' && value.kind !== 'clip') return true;
  return PersistedMediaProfile.safeParse(value).success;
});

const CostEstimateValue = z.custom<CostEstimate>((value) => Boolean(value && typeof value === 'object' && 'usdMicros' in value));

export const PipelineInput = z.object({
  action: PipelineActionSchema.exclude(['assembly']),
  intent: z.enum(['default', 'explicit']),
  itemIds: z.array(z.string().uuid()),
  requests: z.array(GenerationRequestValue),
  estimates: z.array(CostEstimateValue),
  writingRetry: z.literal(true).optional(),
}).strict();

export type PipelineInput = z.infer<typeof PipelineInput>;

type Storage = ReturnType<typeof createAssetStorage>;

export type PipelineDeps = {
  providers: { mock: GenerationProvider | (() => GenerationProvider); fal?: GenerationProvider | (() => GenerationProvider) };
  storage: Storage;
};

/**
 * One pipeline action, as the orchestrator dispatches it. `resolve` checks the gates and picks the items (undefined for
 * an action without items); `requests` builds one request per resolved item, or the one request of a writing or
 * captions job; `run` runs a stored job of the action.
 */
export type ActionHandler<A extends GenerationAction> = Readonly<{
  resolve: (db: Database.Database, projectId: string, action: A, episodeId: string | null, requested: string[] | undefined) => string[] | undefined;
  requests: (plan: RequestPlan<A>) => { requests: GenerationRequest[]; writingRetry?: true };
  run: (job: Job, context: JobContext, run: ActionRun<A>) => Promise<unknown>;
}>;

export type RequestPlan<A extends GenerationAction> = Readonly<{
  db: Database.Database;
  deps: PipelineDeps;
  projectId: string;
  action: A;
  episodeId: string | null;
  itemIds: readonly string[];
  provider: GenerationProvider;
  styleDraft?: Project['styleSeed'];
  fix?: { assetId: string; instruction: string };
  /** Every call one item makes, in the order its job reserves them. */
  calls: (itemId: string, request: GenerationRequest) => Call[];
}>;

type ActionRun<A extends GenerationAction> = Readonly<{
  deps: PipelineDeps;
  provider: GenerationProvider;
  input: PipelineInput & { action: A };
  /** The stored call chain of every item, each call with the estimate its plan reserved. */
  chains: () => PlannedCall[][];
}>;

/** A writing or captions job has one request and no items. */
export function rejectItemIds(action: GenerationAction, requested: string[] | undefined): void {
  if (requested) throw new EpisodeScopeError(`${action} does not accept itemIds`);
}

type ApprovedDocument<K extends Document['kind']> = Extract<Document, { kind: K }>;

export type CharacterRow = { id: string; slug: string; kind: CharacterKind; description_json: string; approved_asset_id: string | null; stale_at: string | null };

export type ShotRow = { id: string; ordinal: number; duration_seconds: number; content_json: string; approved_keyframe_asset_id: string | null; approved_end_keyframe_asset_id: string | null; approved_clip_asset_id: string | null; stale_at: string | null };

export function approvedDocument<K extends Document['kind']>(db: Database.Database, projectId: string, kind: K, ...scope: K extends 'bible' ? [] : [episodeId: string]): ApprovedDocument<K> {
  const document = createDocumentRepository(db).list(projectId, scope[0] ?? null, kind).find((item) => item.status === 'approved');
  if (!document) throw new GateError(`${kind.replace('_', ' ')} must be approved first`, DOCUMENT_GATE_REASON[kind]);
  return document as ApprovedDocument<K>;
}

const DOCUMENT_GATE_REASON: Record<Document['kind'], string> = {
  bible: 'an approved bible is required',
  script: 'an approved script is required',
  // the board has always shown the shot list gate's own message
  shot_list: 'shot list must be approved first',
};

export function characters(db: Database.Database, projectId: string): CharacterRow[] {
  return db.prepare(`SELECT id, slug, kind, description_json, approved_asset_id, stale_at FROM characters WHERE project_id = ? AND ${listed()} ORDER BY created_at`)
    .all(projectId) as CharacterRow[];
}

export function shots(db: Database.Database, projectId: string, episodeId: string): ShotRow[] {
  return db.prepare(`SELECT id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_end_keyframe_asset_id, approved_clip_asset_id, stale_at FROM shots WHERE project_id = ? AND episode_id = ? AND ${listed()} ORDER BY ordinal`)
    .all(projectId, episodeId) as ShotRow[];
}

export function selectIds(all: string[], requested: string[] | undefined, hasCurrent: (id: string) => boolean): string[] {
  if (requested) {
    if (new Set(requested).size !== requested.length || requested.some((id) => !all.includes(id))) throw new Error('itemIds must be unique ids in this project');
    return requested;
  }
  return all.filter((id) => !hasCurrent(id));
}

export const END_STATE_GATE_REASON = 'an end state in the shot list is required for an end frame';

export function requireEpisodeId(episodeId: string | null): string {
  if (!episodeId) throw new EpisodeScopeError('episode is required');
  return episodeId;
}

export function shotForWork(id: string, shotRows: ShotRow[]): { row: ShotRow; content: ShotListInput['shots'][number] } {
  const row = shotRows.find((shot) => shot.id === id);
  if (!row) throw new Error('shot not found');
  return { row, content: JSON.parse(row.content_json) as ShotListInput['shots'][number] };
}

/** What the episode's later shots make happen: the drift check flags any of it that already shows. */
export function laterShotActions(row: ShotRow, shotRows: ShotRow[]): string[] {
  return laterActions(row.ordinal, shotRows.map((shot) => ({ ordinal: shot.ordinal, action: (JSON.parse(shot.content_json) as ShotListInput['shots'][number]).action })));
}

export function mediaSubjects(shot: ShotListInput['shots'][number], bible: BibleInput): Pick<BibleInput, 'characters' | 'props'> {
  const slugs = new Set(referenceSlugs(shot));
  return {
    characters: bible.characters.filter(({ slug }) => slugs.has(slug)),
    props: (bible.props ?? []).filter(({ slug }) => slugs.has(slug)),
  };
}

/** The approved current reference of each cast member in the shot, in cast order and at most four: what the wardrobe call compares a clip with. */
export function currentCastReferences(db: Database.Database, shot: ShotListShot, characterRows: CharacterRow[]): Array<{ slug: string; assetId: string }> {
  const bySlug = new Map(characterRows.map((character) => [character.slug, character]));
  return shot.castSlugs.flatMap((slug) => {
    const character = bySlug.get(slug);
    const assetId = character?.kind === 'character' ? character.approved_asset_id : null;
    return assetId && isAssetSourceCurrent(db, assetId) ? [{ slug, assetId }] : [];
  }).slice(0, CAST_REFERENCES_MAX);
}

export function castReferences(db: Database.Database, deps: PipelineDeps, shot: ShotListShot, characterRows: CharacterRow[]): CastReference[] {
  return currentCastReferences(db, shot, characterRows).map((reference) => ({ ...reference, localPath: deps.storage.pathForTrustedAsset(reference.assetId) }));
}
