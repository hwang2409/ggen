import { CONTENT_REJECTION_TITLE, isContentRejection } from '../../shared/provider-errors.js';
import { checkedAsset, DRIFT_CHECK_REJECTED, DriftCheckOutput, driftCheckRequest, driftCheckSubject, freePreviewSkipped, judgeDriftCheck, needsDriftCheck, plannedDriftCheck, subjectNoun, wardrobeCheckRequest, WardrobeCheckOutput, wardrobeFindings, withWardrobeFindings, type DriftCheckRequest, type DriftCheckSubject, type WardrobeCheckRequest } from './drift-check.js';
import { shortAnchor } from '../providers/fal/subject-prompts.js';
import { styleReferenceIssues } from './style-reference.js';
import { readFile } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { Bible, CAST_REFERENCES_MAX, laterActions, laterFingerprint, referenceSlugs, startKeyframeShowsAction, type Asset, type BibleCharacter, type BibleInput, type BibleProp, type ClipCheckBasis, type CharacterKind, type Document, type DriftCheck, type Project, type ShotListInput, type ShotListShot } from '../../shared/schema/index.js';
import { NEUTRAL_PROP_REFERENCE_RULE_VERSION } from '../../shared/prop-reference.js';
import type { createAssetStorage } from '../assets/storage.js';
import {
  createAssetRepository,
  createDocumentRepository,
  createProjectRepository,
} from '../db/repositories/index.js';
import { enqueueAssemblyJob } from '../jobs/assemble.js';
import { createJob, documentItemKey, ensureAttempts, GenerationCancelledError, getJob, latestAttempt, mediaCallKey, progressUnits, RecoverableHandlerError, releaseReservedAttempts, runGeneration, type CallRole, type Job, type JobContext, type JobRegistry } from '../jobs/index.js';
import { ACTIONS, checkedMedia, isCheckAction, isFrameAction, isMediaAction, PipelineActionSchema, withArticle, type CheckAction, type FrameAction, type MediaAction, type PipelineAction, type ShotMediaAction } from '../../shared/actions.js';
import { GenerationOutputError, MediaProfileSchema, ProviderTerminalError, WritingRepairNeededError, type CastReference, type CostEstimate, type GenerationProvider, type GenerationRequest, type GenerationResult, type KeyframeFix, type SeriesContext } from '../providers/types.js';
import { keyframeImages, keyframeRequestPrompt, referencePrompt } from '../providers/fal/images.js';
import { frameReferenceSlugs } from '../../shared/prop-frame.js';
import { motionPrompt } from '../providers/fal/video.js';
import { removeDownloadedFile } from '../providers/fal/media.js';
import { REFERENCES_MAX, requiredShotCount, withNamedCast } from './shot-list.js';
import { approvedBible, bibleProps, finalizeAssetSourceCurrency, isAssetSourceCurrent, shotFingerprint } from './staleness.js';
import { effectiveStyle, styleFingerprint, styleFromSeed } from '../../shared/style.js';
import { EpisodeScopeError, createEpisodeRepository, episodeScope } from '../db/repositories/episodes.js';
import { seriesMemory } from './series-memory.js';
import { listed } from '../db/repositories/listed.js';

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
const PipelineInput = z.object({
  action: PipelineActionSchema.exclude(['assembly']),
  intent: z.enum(['default', 'explicit']),
  itemIds: z.array(z.string().uuid()),
  requests: z.array(GenerationRequestValue),
  estimates: z.array(CostEstimateValue),
  writingRetry: z.literal(true).optional(),
}).strict();
type PipelineInput = z.infer<typeof PipelineInput>;
export type PipelinePlan = Readonly<{
  episodeId: string | null;
  writingRetry?: true;
  provider: GenerationProvider;
  resolvedItemIds: readonly string[];
  requests: readonly GenerationRequest[];
  estimates: readonly CostEstimate[];
}>;
type Storage = ReturnType<typeof createAssetStorage>;

export type PipelineDeps = {
  providers: { mock: GenerationProvider | (() => GenerationProvider); fal?: GenerationProvider | (() => GenerationProvider) };
  storage: Storage;
};

type ApprovedDocument<K extends Document['kind']> = Extract<Document, { kind: K }>;
type CharacterRow = { id: string; slug: string; kind: CharacterKind; description_json: string; approved_asset_id: string | null; stale_at: string | null };
type ShotRow = { id: string; ordinal: number; duration_seconds: number; content_json: string; approved_keyframe_asset_id: string | null; approved_end_keyframe_asset_id: string | null; approved_clip_asset_id: string | null; stale_at: string | null };

function approvedDocument<K extends Document['kind']>(db: Database.Database, projectId: string, kind: K, ...scope: K extends 'bible' ? [] : [episodeId: string]): ApprovedDocument<K> {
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

function characters(db: Database.Database, projectId: string): CharacterRow[] {
  return db.prepare(`SELECT id, slug, kind, description_json, approved_asset_id, stale_at FROM characters WHERE project_id = ? AND ${listed()} ORDER BY created_at`)
    .all(projectId) as CharacterRow[];
}

function shots(db: Database.Database, projectId: string, episodeId: string): ShotRow[] {
  return db.prepare(`SELECT id, ordinal, duration_seconds, content_json, approved_keyframe_asset_id, approved_end_keyframe_asset_id, approved_clip_asset_id, stale_at FROM shots WHERE project_id = ? AND episode_id = ? AND ${listed()} ORDER BY ordinal`)
    .all(projectId, episodeId) as ShotRow[];
}

function currentAssetExists(db: Database.Database, column: 'character_id' | 'shot_id', id: string, kind: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM assets WHERE ${column} = ? AND kind = ? AND stale_at IS NULL LIMIT 1`).get(id, kind));
}

function selectIds(all: string[], requested: string[] | undefined, hasCurrent: (id: string) => boolean): string[] {
  if (requested) {
    if (new Set(requested).size !== requested.length || requested.some((id) => !all.includes(id))) throw new Error('itemIds must be unique ids in this project');
    return requested;
  }
  return all.filter((id) => !hasCurrent(id));
}

function resolveCharacterReferenceIds(db: Database.Database, projectId: string, requested: string[] | undefined): string[] {
  approvedDocument(db, projectId, 'bible');
  const rows = characters(db, projectId);
  return selectIds(rows.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'character_id', id, 'character_ref'));
}

function validateClipGate(db: Database.Database, shot: ShotRow): void {
  const current = shot.approved_keyframe_asset_id
    && db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'keyframe' AND stale_at IS NULL").get(shot.approved_keyframe_asset_id);
  if (!current) throw new GateError(`shot ${shot.ordinal} needs an approved current keyframe`, 'an approved keyframe is required for every clip');
  // a stale approved end frame would silently fall back to a plain clip the user did not ask for
  const end = clipEnd(shot);
  if (end && !isAssetSourceCurrent(db, end.assetId)) {
    throw new GateError(`shot ${shot.ordinal} has a stale end frame; redraw the end frame, or clear the end position`);
  }
}

/** The approved end keyframe a clip ends on: only while the shot has an end state. Without one the clip is a plain clip. */
function clipEnd(shot: ShotRow): { assetId: string; endState: string } | undefined {
  const { endState } = JSON.parse(shot.content_json) as ShotListShot;
  return endState && shot.approved_end_keyframe_asset_id ? { assetId: shot.approved_end_keyframe_asset_id, endState } : undefined;
}

function validateKeyframeGate(db: Database.Database, projectId: string, shot: ShotRow, moment: 'opening' | 'closing' = 'opening'): void {
  const content = JSON.parse(shot.content_json) as ShotListInput['shots'][number];
  if (referenceSlugs(content).length > REFERENCES_MAX) throw new GateError(`shot ${shot.ordinal} has ${referenceSlugs(content).length} references; at most ${REFERENCES_MAX} are supported`);
  const rows = characters(db, projectId);
  // a prop its state keeps out of frame sends no image, so it needs no approved reference
  const slugs = frameReferenceSlugs(content, bibleProps(db, projectId), moment);
  const bySlug = new Map(rows.map((character) => [character.slug, character]));
  const propSet = new Set(content.propSlugs ?? []);
  for (const slug of slugs) {
    const character = bySlug.get(slug);
    const current = character?.approved_asset_id
      && db.prepare("SELECT 1 FROM assets WHERE id = ? AND kind = 'character_ref' AND stale_at IS NULL").get(character.approved_asset_id);
    // the name, not the slug: this text reaches the board as the estimate's blockedReason
    const name = character ? (JSON.parse(character.description_json) as { name?: string }).name ?? slug : slug;
    const isProp = character ? character.kind === 'prop' : propSet.has(slug);
    if (!current) {
      throw isProp
        ? new GateError(`shot ${shot.ordinal} needs an approved current prop reference for ${name}`, `an approved prop reference is required for ${name}`)
        : new GateError(`shot ${shot.ordinal} needs an approved current reference for ${name}`, `an approved character reference is required for ${name}`);
    }
  }
}

/** An end keyframe edits the approved current start keyframe toward the shot's end state, with the same references after it. */
function validateEndKeyframeGate(db: Database.Database, projectId: string, shot: ShotRow): void {
  const content = JSON.parse(shot.content_json) as ShotListShot;
  if (!content.endState) throw new GateError(`shot ${shot.ordinal} has no end state; write one in the shot list first`, END_STATE_GATE_REASON);
  const references = frameReferenceSlugs(content, bibleProps(db, projectId), 'closing').length;
  if (references > END_KEYFRAME_REFERENCES_MAX) {
    throw new GateError(`shot ${shot.ordinal} has ${references} references; an end frame supports at most ${END_KEYFRAME_REFERENCES_MAX} beside its start frame`);
  }
  validateKeyframeGate(db, projectId, shot, 'closing');
  if (!shot.approved_keyframe_asset_id || !isAssetSourceCurrent(db, shot.approved_keyframe_asset_id)) {
    throw new GateError(`shot ${shot.ordinal} needs an approved current keyframe before its end frame`, 'an approved current keyframe is required before an end frame');
  }
}
// the edit routes take at most 10 input images: the start frame and the references
const END_KEYFRAME_REFERENCES_MAX = REFERENCES_MAX - 1;
const END_STATE_GATE_REASON = 'an end state in the shot list is required for an end frame';

function resolveShotIds(db: Database.Database, projectId: string, episodeId: string, action: ShotMediaAction, requested: string[] | undefined): string[] {
  const rows = shots(db, projectId, episodeId);
  if (requested?.some((id) => !rows.some((shot) => shot.id === id))) {
    throw new EpisodeScopeError('itemIds must be listed shots in this episode');
  }
  approvedDocument(db, projectId, 'shot_list', episodeId);
  const { assetKind } = ACTIONS[action];
  // only a shot with an end state has an end frame to draw
  const candidates = assetKind === 'end_keyframe' ? rows.filter((shot) => (JSON.parse(shot.content_json) as ShotListShot).endState) : rows;
  const ids = selectIds(requested ? rows.map(({ id }) => id) : candidates.map(({ id }) => id), requested, (id) => currentAssetExists(db, 'shot_id', id, assetKind));
  for (const shot of rows.filter(({ id }) => ids.includes(id))) {
    if (assetKind === 'clip') validateClipGate(db, shot);
    else if (assetKind === 'end_keyframe') validateEndKeyframeGate(db, projectId, shot);
    else validateKeyframeGate(db, projectId, shot);
  }
  return ids;
}

const CHECKED = {
  'clip-checks': { approved: 'approved_clip_asset_id', redo: 'Make a new clip' },
  'end-keyframe-checks': { approved: 'approved_end_keyframe_asset_id', redo: 'Draw a new end frame' },
} as const satisfies Record<CheckAction, { approved: keyof ShotRow; redo: string }>;

/** The clip or end frame of a shot a check judges: the approved one while it is current, else the newest current one. */
function checkableAsset(db: Database.Database, shot: ShotRow, action: CheckAction): Asset | undefined {
  const { approved: column } = CHECKED[action];
  const { assetKind: kind } = ACTIONS[action];
  const assets = createAssetRepository(db);
  const approvedId = shot[column];
  const approved = approvedId ? assets.get(approvedId) : undefined;
  if (approved && !approved.staleAt) return approved;
  const newest = db.prepare('SELECT id FROM assets WHERE shot_id = ? AND kind = ? AND stale_at IS NULL ORDER BY version DESC LIMIT 1').get(shot.id, kind) as { id: string } | undefined;
  return newest ? assets.get(newest.id) : undefined;
}

function resolveCheckIds(db: Database.Database, projectId: string, episodeId: string, action: CheckAction, requested: string[] | undefined): string[] {
  const rows = shots(db, projectId, episodeId);
  if (requested?.some((id) => !rows.some((shot) => shot.id === id))) throw new EpisodeScopeError('itemIds must be listed shots in this episode');
  approvedDocument(db, projectId, 'shot_list', episodeId);
  const characterRows = characters(db, projectId);
  const { redo } = CHECKED[action];
  const { noun } = ACTIONS[checkedMedia(action)];
  // a clip check is also offered again once what it judged changed; an end frame changes with its shot (it goes stale)
  const basis = (shot: ShotRow) => {
    if (action !== 'clip-checks') return undefined;
    const content = JSON.parse(shot.content_json) as ShotListShot;
    return { shot: content, later: laterShotActions(shot, rows), castReferenceIds: currentCastReferences(db, content, characterRows).map(({ assetId }) => assetId) };
  };
  const ids = selectIds(rows.map(({ id }) => id), requested, (id) => {
    const shot = rows.find((row) => row.id === id)!;
    const asset = checkableAsset(db, shot, action);
    return !asset || !needsDriftCheck(asset.driftCheck, basis(shot));
  });
  for (const shot of rows.filter(({ id }) => ids.includes(id))) {
    const asset = checkableAsset(db, shot, action);
    if (!asset) throw new GateError(`shot ${shot.ordinal} has no current ${noun} to check`);
    if (asset.driftCheck?.state === 'failed' && asset.driftCheck.reason === DRIFT_CHECK_REJECTED) {
      throw new GateError(`${CONTENT_REJECTION_TITLE}. ${redo} to check it.`);
    }
    if (!needsDriftCheck(asset.driftCheck, basis(shot))) throw new GateError(`the ${noun} of shot ${shot.ordinal} is already checked`);
  }
  return ids;
}

function validateAndResolveItems(
  db: Database.Database,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  episodeId: string | null,
  requested: string[] | undefined,
): string[] | undefined {
  if (requested && (action === 'bible' || action === 'script' || action === 'shot-list' || action === 'captions')) {
    throw new EpisodeScopeError(`${action} does not accept itemIds`);
  }
  if (action === 'bible') return undefined;
  if (action === 'script') { approvedDocument(db, projectId, 'bible'); return undefined; }
  if (action === 'character-references') return resolveCharacterReferenceIds(db, projectId, requested);
  const scopedId = requireEpisodeId(episodeId);
  if (action === 'shot-list') {
    approvedDocument(db, projectId, 'bible');
    approvedDocument(db, projectId, 'script', scopedId);
    return undefined;
  }
  if (action === 'captions') {
    approvedDocument(db, projectId, 'script', scopedId);
    approvedDocument(db, projectId, 'shot_list', scopedId);
    if (!shots(db, projectId, scopedId).length) throw new Error('current shots are required');
    return undefined;
  }
  if (isCheckAction(action)) return resolveCheckIds(db, projectId, scopedId, action, requested);
  return resolveShotIds(db, projectId, scopedId, action, requested);
}

function requireEpisodeId(episodeId: string | null): string {
  if (!episodeId) throw new EpisodeScopeError('episode is required');
  return episodeId;
}

function immediate<T>(db: Database.Database, work: () => T): T {
  if (db.inTransaction) return work();
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** A different job of the same action is queued or running: the scope runs one per action, so this one must wait for it. */
export class PipelineJobRunningError extends Error {
  constructor(readonly action: Exclude<PipelineAction, 'assembly'>, readonly activeJobId: string) {
    super(`another ${action} job is running for this project; retry after it finishes`);
    this.name = 'PipelineJobRunningError';
  }
}

export type ActivePipelineItems = { jobId: string; itemIds: readonly string[]; intent: 'default' | 'explicit'; requests: readonly GenerationRequest[] };

export function activePipelineItems(db: Database.Database, projectId: string, action: Exclude<PipelineAction, 'assembly'>, episodeId: string | null): ActivePipelineItems | null {
  const active = db.prepare(`
    SELECT id, input_json FROM jobs
    WHERE project_id = ? AND episode_id IS ? AND type = 'pipeline'
      AND status IN ('queued', 'running', 'recovering', 'cancel_requested')
      AND json_extract(input_json, '$.action') = ?
    ORDER BY created_at LIMIT 1
  `).get(projectId, episodeId, action) as { id: string; input_json: string } | undefined;
  if (!active) return null;
  const input = PipelineInput.parse(JSON.parse(active.input_json));
  return { jobId: active.id, itemIds: Object.freeze([...input.itemIds]), intent: input.intent, requests: Object.freeze([...input.requests]) };
}

export function enqueuePipelinePlan(
  db: Database.Database,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  plan: PipelinePlan,
  intent: 'default' | 'explicit',
  repair = false,
): Job {
  if (repair !== (plan.estimates[0]?.repair === true)) throw new Error(repair ? 'No schema repair is available for this source.' : 'An explicit, separately priced schema repair is required.');
  return immediate(db, () => {
    const project = createProjectRepository(db).get(projectId);
    if (!project) throw new Error('project not found');
    const resolved = [...plan.resolvedItemIds];
    const chains = planCalls(action, resolved, plan.requests, plan.provider);
    if (project.providerMode === 'fal') chains.forEach((chain, index) => {
      if (isMediaRequest(chain[0].request)) assertMediaNotRejected(db, projectId, resolved[index], chain);
    });
    const active = activePipelineItems(db, projectId, action, plan.episodeId);
    if (active) {
      // a fix is its own request: a redraw of the shot does not cover it, and it covers only the same fix
      const fixes = [...active.requests, ...plan.requests].some((request) => request.kind === 'keyframe' && request.input.fix);
      const coversRequest = action === 'captions'
        ? captionSourcesEqual(active.requests[0], plan.requests[0])
        : action === 'bible' || fixes ? JSON.stringify(active.requests) === JSON.stringify(plan.requests)
        : (active.intent === 'default' || intent === 'explicit') && resolved.every((id) => active.itemIds.includes(id));
      if (coversRequest) return getJob(db, active.jobId)!;
      throw new PipelineJobRunningError(action, active.jobId);
    }
    return createJob(db, {
      type: 'pipeline',
      projectId,
      episodeId: plan.episodeId,
      provider: project.providerMode,
      input: {
        action,
        intent,
        itemIds: resolved,
        requests: [...plan.requests],
        estimates: [...plan.estimates],
        ...(plan.writingRetry ? { writingRetry: true } : {}),
      },
      // a keyframe or clip and its check (with its wardrobe call) are one unit of progress
      progressTotal: Math.max(resolved.length, progressUnits(chains.flat().map(({ role }) => role))),
    });
  });
}

export function enqueueAssemblyAction(db: Database.Database, projectId: string, episode: number, itemIds?: string[]): Job {
  if (itemIds !== undefined) throw new Error('assembly does not accept itemIds');
  return enqueueAssemblyJob(db, projectId, episodeScope(db, projectId, episode).id);
}

function mediaPrompt(request: GenerationRequest): string {
  if (request.kind === 'characterReference') {
    return referencePrompt(request.input);
  }
  if (request.kind === 'keyframe') return keyframeRequestPrompt(request.input);
  if (request.kind === 'clip') return motionPrompt(request.input);
  throw new Error('document requests do not have media prompts');
}

function existingPublishedAsset(db: Database.Database, job: Job, itemKey: string, providerRequestId: string) {
  return createAssetRepository(db).list(job.projectId, job.episodeId)
    .find((asset) => {
      const metadata = asset.metadata as Record<string, unknown>;
      return metadata.jobId === job.id && metadata.itemKey === itemKey && metadata.providerRequestId === providerRequestId;
    });
}

async function publishMedia(
  job: Job,
  context: JobContext,
  deps: PipelineDeps,
  provider: GenerationProvider,
  request: Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' | 'clip' }>,
  result: Extract<GenerationResult, { kind: 'characterReference' | 'keyframe' | 'clip' }>,
  itemKey: string,
  identity: { characterId?: string; shotId?: string },
) {
  try {
    const existing = existingPublishedAsset(context.db, job, itemKey, result.providerRequestId);
    if (existing) {
      finalizeAssetSourceCurrency(context.db, existing.id);
      return createAssetRepository(context.db).get(existing.id)!;
    }
    const referenceAssetIds = request.kind === 'keyframe'
      ? request.input.referenceAssets.map(({ assetId }) => assetId)
      : request.kind === 'clip' ? [request.input.keyframe.assetId] : [];
    const asset = await deps.storage.put(await readFile(result.file.path), {
      projectId: job.projectId,
      ...identity,
      kind: result.kind === 'characterReference' ? 'character_ref' : request.kind === 'keyframe' && request.input.end ? 'end_keyframe' : result.kind,
      provider: provider.name,
      model: result.model,
      sourceUrl: result.sourceUrl,
      mime: result.file.mime,
      width: result.file.width,
      height: result.file.height,
      durationSeconds: result.file.durationSeconds,
      prompt: mediaPrompt(request),
      seed: result.seed,
      costUsdMicros: result.actualUsdMicros,
      metadata: {
        jobId: job.id,
        itemKey,
        providerRequestId: result.providerRequestId,
        referenceAssetIds,
        ...(result.media ? { media: result.media } : {}),
        ...(request.input.visualRules ? { styleFingerprint: styleFingerprint(request.input.visualRules) } : {}),
        ...(request.kind === 'characterReference' && 'prop' in request.input ? { propReferenceRule: NEUTRAL_PROP_REFERENCE_RULE_VERSION, neutralAppearance: request.input.prop.neutralAppearance } : {}),
        ...(request.kind === 'clip' ? { sourceAssetId: request.input.keyframe.assetId } : {}),
        ...(request.kind === 'clip' && request.input.end ? { endSourceAssetId: request.input.end.assetId } : {}),
        ...(request.kind === 'keyframe' && request.input.end ? { sourceAssetId: request.input.end.start.assetId, endState: request.input.end.endState } : {}),
        // a fix is an edit of one keyframe version by an instruction; its currency is that of any keyframe of the shot
        ...(request.kind === 'keyframe' && request.input.fix ? { editOf: { assetId: request.input.fix.source.assetId, version: request.input.fix.source.version, instruction: request.input.fix.instruction } } : {}),
        ...(request.kind !== 'characterReference' ? { shotFingerprint: shotFingerprint(request.input.shot) } : {}),
      },
    }, {
      finalize: ([inserted]) => {
        if (!inserted) throw new Error('media publication did not register an asset');
        finalizeAssetSourceCurrency(context.db, inserted.id);
      },
    });
    return createAssetRepository(context.db).get(asset.id)!;
  } finally {
    await removeDownloadedFile(result.file.path);
  }
}

type WritingAction = 'bible' | 'script' | 'shot-list';
type WritingRequest = Extract<GenerationRequest, { kind: 'bible' | 'script' | 'shotList' }>;

function styleDraftRequest(db: Database.Database, projectId: string, seed: Project['styleSeed']): WritingRequest {
  const styleOnly = approvedDocument(db, projectId, 'bible').content;
  const project = createProjectRepository(db).get(projectId)!;
  return { kind: 'bible', input: { logline: styleOnly.premise, targetSeconds: project.targetSeconds, style: styleFromSeed(seed), styleOnly, resolveStyle: true } };
}

function documentRequest(db: Database.Database, projectId: string, action: WritingAction, episodeId: string | null): WritingRequest {
  const project = createProjectRepository(db).get(projectId)!;
  if (action === 'bible') {
    const approved = approvedBible(db, projectId);
    // The implicit photoreal snapshot also keeps pre-migration queued bible requests compatible.
    const style = approved ? approved.visualRules.style
      : project.styleSeed.mode === 'anime' ? styleFromSeed(project.styleSeed) : undefined;
    return { kind: 'bible', input: { logline: project.logline, genre: project.genre, tropes: project.tropes, targetSeconds: project.targetSeconds, ...(style ? { style } : {}), ...(!approved && style?.reference ? { resolveStyle: true } : {}) } };
  }
  const bible = approvedDocument(db, projectId, 'bible').content;
  const visualRules = { ...bible.visualRules };
  delete visualRules.style;
  const storyBible = { ...bible, visualRules };
  const scopedEpisodeId = requireEpisodeId(episodeId);
  const episode = createEpisodeRepository(db).byId(scopedEpisodeId);
  if (!episode || episode.projectId !== projectId) throw new EpisodeScopeError('episode does not belong to this project');
  const series: SeriesContext = {
    episodeNumber: episode.number,
    memory: seriesMemory(db, projectId, episode.number),
  };
  return action === 'script'
    ? { kind: 'script', input: { bible: storyBible, targetSeconds: project.targetSeconds, series } }
    : { kind: 'shotList', input: { bible: bible.visualRules.style?.mode === 'anime' ? bible : storyBible, script: approvedDocument(db, projectId, 'script', scopedEpisodeId).content, targetSeconds: project.targetSeconds, series } };
}

function planWriting(db: Database.Database, projectId: string, episodeId: string | null, action: WritingAction, request: WritingRequest): { request: WritingRequest; retry?: true } {
  // Match the source and episode. Active jobs deduplicate on enqueue; non-output failures do not spend the writing retry.
  const previous = db.prepare(`
    SELECT id, status, json_extract(error_json, '$.code') AS code,
      json_extract(error_json, '$.outputErrorKind') AS errorKind,
      json_extract(input_json, '$.requests[0].input.afterTruncation') AS wasLarger,
      json_type(input_json, '$.requests[0].input.repair') IS NOT NULL AS wasRepair,
      json_extract(input_json, '$.writingRetry') AS wasRetry
    FROM jobs
    WHERE project_id = ? AND episode_id IS ? AND type = 'pipeline' AND provider = 'fal'
      AND (status = 'complete' OR (status = 'failed' AND (
        json_extract(error_json, '$.outputErrorKind') IN ('truncated', 'malformed')
        OR json_extract(error_json, '$.code') = 'repair_needed'
      ))) AND json_extract(input_json, '$.action') = ?
      AND json_remove(json_extract(input_json, '$.requests[0]'), '$.input.afterTruncation', '$.input.repair') = json(?)
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(projectId, episodeId, action, JSON.stringify(request)) as { id: string; status: string; code: string | null; errorKind: string | null; wasLarger: number | null; wasRepair: number; wasRetry: number | null } | undefined;
  if (previous?.status !== 'failed') return { request };
  if (previous.wasRepair) throw new Error('The schema repair failed. Edit the source before generating again.');
  if (previous.code === 'repair_needed') {
    const repair = (latestAttempt(db, previous.id, documentItemKey(request.kind, 'initial'))?.error as GenerationOutputError | null)?.repair;
    if (!repair?.repairAllowed) throw new Error('The retry needs repair, but there is no repairable output.');
    return { request: { ...request, input: { ...request.input, repair: { invalidOutput: repair.invalidOutput, issues: repair.issues } } } as WritingRequest };
  }
  const canUseLargerCap = request.kind !== 'bible' || (request.input.style?.mode === 'anime' && !request.input.styleOnly);
  if (previous.errorKind !== 'truncated' || !canUseLargerCap) {
    if (previous.wasRetry || previous.wasLarger) throw new Error('The retry failed. Edit the source before generating again.');
    return { request, retry: true };
  }
  if (previous.wasLarger || previous.wasRetry) {
    const guidance = {
      bible: 'The larger anime bible retry also hit its length limit. Simplify the logline in a new project before generating again.',
      script: 'The larger script retry also hit its length limit. Shorten the episode or simplify the approved bible before generating again.',
      'shot-list': 'The larger shot list retry also hit its length limit. Simplify the approved script before generating again.',
    };
    throw new Error(guidance[action]);
  }
  return { request: { ...request, input: { ...request.input, afterTruncation: true } } as WritingRequest, retry: true };
}

function captionRequest(db: Database.Database, projectId: string, episodeId: string): Extract<GenerationRequest, { kind: 'captions' }> {
  const script = approvedDocument(db, projectId, 'script', episodeId);
  const shotList = approvedDocument(db, projectId, 'shot_list', episodeId);
  const currentShots = shots(db, projectId, episodeId);
  if (!currentShots.length) throw new Error('current shots are required');
  return {
    kind: 'captions',
    input: {
      scriptDocumentId: script.id,
      shotListDocumentId: shotList.id,
      script: script.content,
      shots: currentShots.map((shot) => ({
        id: shot.id,
        ordinal: shot.ordinal,
        durationSeconds: shot.duration_seconds,
        content: JSON.parse(shot.content_json) as ShotListInput['shots'][number],
      })),
    },
  };
}

function captionSourcesEqual(left: GenerationRequest | undefined, right: GenerationRequest | undefined): boolean {
  return left?.kind === 'captions' && right?.kind === 'captions' && JSON.stringify(left.input) === JSON.stringify(right.input);
}

function captionSourceIsCurrent(db: Database.Database, job: Job, request: Extract<GenerationRequest, { kind: 'captions' }>): boolean {
  try {
    return captionSourcesEqual(captionRequest(db, job.projectId, requireEpisodeId(job.episodeId)), request);
  } catch {
    return false;
  }
}

async function runCaptions(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  request: Extract<GenerationRequest, { kind: 'captions' }>,
  estimate: CostEstimate,
) {
  const itemKey = documentItemKey('captions', 'initial');
  if (context.completedItemIds().has(itemKey)) return;
  const attempt = latestAttempt(context.db, job.id, itemKey);
  if ((!attempt || attempt.state === 'released') && !captionSourceIsCurrent(context.db, job, request)) throw new Error('caption source changed before submission');
  const result = await runGeneration(context.db, job.id, provider, request, { itemKey, plannedEstimate: estimate });
  if (result.kind !== 'captions') throw new Error('caption generation returned the wrong result kind');
  return context.db.transaction(() => {
    if (!captionSourceIsCurrent(context.db, job, request)) throw new Error('caption source changed during generation');
    const byId = new Map(result.captions.map((caption) => [caption.shotId, caption]));
    const update = context.db.prepare('UPDATE shots SET content_json = ?, updated_at = ? WHERE id = ?');
    const timestamp = new Date().toISOString();
    let changed = false;
    for (const shot of request.input.shots) {
      const caption = byId.get(shot.id)!;
      const content = { ...shot.content } as Record<string, unknown>;
      delete content.dialogue;
      delete content.subtitle;
      if (caption.dialogue) content.dialogue = caption.dialogue;
      if (caption.subtitle) content.subtitle = caption.subtitle;
      const contentJson = JSON.stringify(content);
      if (contentJson !== JSON.stringify(shot.content)) {
        changed = true;
        update.run(contentJson, timestamp, shot.id);
      }
    }
    if (changed) context.db.prepare("UPDATE assets SET stale_at = ? WHERE project_id = ? AND episode_id = ? AND kind IN ('episode', 'subtitle') AND stale_at IS NULL").run(timestamp, job.projectId, job.episodeId);
    const saved = { shotIds: request.input.shots.map(({ id }) => id) };
    context.saveItemResult(itemKey, saved);
    return saved;
  })();
}

async function runDocument(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  action: WritingAction,
  request: WritingRequest,
  estimate: CostEstimate,
  writingRetry?: true,
) {
  const documents = createDocumentRepository(context.db);
  const initialItemKey = documentItemKey(request.kind, 'initial');
  if (context.completedItemIds().has(initialItemKey)) return;
  let repairItemKey: string | undefined;
  let result: GenerationResult;
  try {
    result = await runGeneration(context.db, job.id, provider, request, { itemKey: initialItemKey, plannedEstimate: estimate });
  } catch (error) {
    if (!(error instanceof GenerationOutputError) || error.repair?.repairAllowed !== true) throw error;
    if (request.input.repair) throw error;
    if (writingRetry || request.input.afterTruncation) throw new WritingRepairNeededError();
    const repair = { invalidOutput: error.repair.invalidOutput, issues: error.repair.issues };
    repairItemKey = documentItemKey(request.kind, 'repair');
    result = await runGeneration(context.db, job.id, provider, { ...request, input: { ...request.input, repair } } as GenerationRequest, { itemKey: repairItemKey });
  }
  if (!('content' in result)) throw new Error('document generation returned media');
  const documentResult = result;
  const kind = documentResult.kind === 'shotList' ? 'shot_list' : documentResult.kind;
  const sourceDocumentId = action === 'script'
    ? approvedDocument(context.db, job.projectId, 'bible').id
    : action === 'shot-list' ? approvedDocument(context.db, job.projectId, 'script', requireEpisodeId(job.episodeId)).id : null;
  return context.db.transaction(() => {
    const content = documentResult.kind === 'bible' && request.kind === 'bible' && !request.input.resolveStyle
      ? Bible.parse({ ...documentResult.content, visualRules: { ...documentResult.content.visualRules, style: request.input.style } })
      : documentResult.kind === 'shotList' && request.kind === 'shotList' ? withNamedCast(documentResult.content, request.input.bible)
      : documentResult.content;
    const document = documents.create(job.projectId, { kind, content, sourceDocumentId, ...(kind === 'bible' ? {} : { episodeId: requireEpisodeId(job.episodeId) }) } as never);
    const saved = { documentId: document.id, version: document.version };
    context.saveItemResult(initialItemKey, saved);
    if (repairItemKey) context.saveItemResult(repairItemKey, saved);
    return saved;
  })();
}

type MediaRequest = Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' | 'clip' }>;
type MediaWork = { request: MediaRequest };

function characterReferenceWork(id: string, bible: BibleInput, characterRows: CharacterRow[]): MediaWork {
  const character = characterRows.find((row) => row.id === id);
  if (!character) throw new Error('character not found');
  const input = character.kind === 'prop'
    ? { prop: JSON.parse(character.description_json) as BibleProp, visualRules: bible.visualRules }
    : { character: JSON.parse(character.description_json) as BibleCharacter, props: (bible.props ?? []).map(({ slug, name }) => ({ slug, name })), visualRules: bible.visualRules };
  return {
    request: { kind: 'characterReference', input },
  };
}

function shotForWork(id: string, shotRows: ShotRow[]): { row: ShotRow; content: ShotListInput['shots'][number] } {
  const row = shotRows.find((shot) => shot.id === id);
  if (!row) throw new Error('shot not found');
  return { row, content: JSON.parse(row.content_json) as ShotListInput['shots'][number] };
}

/** What the episode's later shots make happen: the drift check flags any of it that already shows. */
function laterShotActions(row: ShotRow, shotRows: ShotRow[]): string[] {
  return laterActions(row.ordinal, shotRows.map((shot) => ({ ordinal: shot.ordinal, action: (JSON.parse(shot.content_json) as ShotListInput['shots'][number]).action })));
}

function mediaSubjects(shot: ShotListInput['shots'][number], bible: BibleInput): Pick<BibleInput, 'characters' | 'props'> {
  const slugs = new Set(referenceSlugs(shot));
  return {
    characters: bible.characters.filter(({ slug }) => slugs.has(slug)),
    props: (bible.props ?? []).filter(({ slug }) => slugs.has(slug)),
  };
}

/** The approved current reference of each cast member in the shot, in cast order and at most four: what the wardrobe call compares a clip with. */
function currentCastReferences(db: Database.Database, shot: ShotListShot, characterRows: CharacterRow[]): Array<{ slug: string; assetId: string }> {
  const bySlug = new Map(characterRows.map((character) => [character.slug, character]));
  return shot.castSlugs.flatMap((slug) => {
    const character = bySlug.get(slug);
    const assetId = character?.kind === 'character' ? character.approved_asset_id : null;
    return assetId && isAssetSourceCurrent(db, assetId) ? [{ slug, assetId }] : [];
  }).slice(0, CAST_REFERENCES_MAX);
}

function castReferences(db: Database.Database, deps: PipelineDeps, shot: ShotListShot, characterRows: CharacterRow[]): CastReference[] {
  return currentCastReferences(db, shot, characterRows).map((reference) => ({ ...reference, localPath: deps.storage.pathForTrustedAsset(reference.assetId) }));
}

/** A still of the shot, drawn from the references of the subjects on screen at its moment (`frameReferenceSlugs`). */
function keyframeWork(id: string, deps: PipelineDeps, bible: BibleInput, characterRows: CharacterRow[], shotRows: ShotRow[], moment: 'opening' | 'closing' = 'opening', fix?: KeyframeFix): MediaWork {
  const { row, content } = shotForWork(id, shotRows);
  const bySlug = new Map(characterRows.map((character) => [character.slug, character]));
  const referenceAssets = frameReferenceSlugs(content, bible.props ?? [], moment).map((slug) => {
    const assetId = bySlug.get(slug)?.approved_asset_id;
    if (!assetId) throw new Error(`missing approved reference for ${slug}`);
    return { assetId, localPath: deps.storage.pathForTrustedAsset(assetId) };
  });
  return {
    request: {
      kind: 'keyframe',
      input: {
        shot: content,
        referenceAssets,
        visualRules: bible.visualRules,
        subjects: mediaSubjects(content, bible),
        later: laterShotActions(row, shotRows),
        ...(fix ? { fix } : {}),
      },
    },
  };
}

/**
 * The keyframe or end frame version a fix edits: a current one of the shot that its check found different from the shot.
 * A fix is offered on a finding, so it never runs on a frame that matches or was not checked.
 */
function keyframeFixSource(db: Database.Database, deps: PipelineDeps, projectId: string, shotId: string, action: FrameAction, assetId: string): KeyframeFix['source'] {
  const asset = createAssetRepository(db).get(assetId);
  const { assetKind: kind, noun } = ACTIONS[action];
  const one = withArticle(noun);
  if (!asset || asset.projectId !== projectId || asset.shotId !== shotId || asset.kind !== kind) throw new Error(`the ${noun} to fix is not ${one} of this shot`);
  if (!isAssetSourceCurrent(db, asset.id)) throw new Error(`the ${noun} to fix is stale; redraw the ${noun} instead`);
  if (asset.driftCheck?.state !== 'done' || asset.driftCheck.verdict !== 'differs') throw new Error(`only ${one} that its check found different from the shot can be fixed with an edit`);
  return { assetId: asset.id, localPath: deps.storage.pathForTrustedAsset(asset.id), version: asset.version };
}

/**
 * The start keyframe's request with the approved start frame and the end state: same route, price, and references. A fix
 * edits the end frame version it names instead of the start frame.
 */
function endKeyframeWork(id: string, deps: PipelineDeps, bible: BibleInput, characterRows: CharacterRow[], shotRows: ShotRow[], fix?: KeyframeFix): MediaWork {
  const { row, content } = shotForWork(id, shotRows);
  if (!row.approved_keyframe_asset_id) throw new Error('missing approved keyframe');
  if (!content.endState) throw new Error('missing end state');
  const work = keyframeWork(id, deps, bible, characterRows, shotRows, 'closing', fix);
  if (work.request.kind !== 'keyframe') throw new Error('keyframe work returned another request');
  const start = { assetId: row.approved_keyframe_asset_id, localPath: deps.storage.pathForTrustedAsset(row.approved_keyframe_asset_id) };
  return { request: { ...work.request, input: { ...work.request.input, end: { start, endState: content.endState } } } };
}

function clipWork(db: Database.Database, id: string, deps: PipelineDeps, shotRows: ShotRow[], bible: BibleInput, characterRows: CharacterRow[]): MediaWork {
  const { row, content } = shotForWork(id, shotRows);
  const references = castReferences(db, deps, content, characterRows);
  if (!row.approved_keyframe_asset_id) throw new Error('missing approved keyframe');
  // the clip gate refuses a stale approved end frame, and a queued clip rechecks it before it reserves
  const end = clipEnd(row);
  return {
    request: { kind: 'clip', input: {
      shot: content,
      keyframe: { assetId: row.approved_keyframe_asset_id, localPath: deps.storage.pathForTrustedAsset(row.approved_keyframe_asset_id) },
      durationSeconds: row.duration_seconds,
      visualRules: bible.visualRules,
      subjects: mediaSubjects(content, bible),
      later: laterShotActions(row, shotRows),
      ...(end ? { end: { ...end, localPath: deps.storage.pathForTrustedAsset(end.assetId) } } : {}),
      ...(references.length ? { castReferences: references } : {}),
    } },
  };
}

class MediaStyleConflict extends Error {}

function mediaWork(db: Database.Database, action: PipelineInput['action'], id: string, deps: PipelineDeps, bible: BibleInput, characterRows: CharacterRow[], shotRows: ShotRow[], fix?: KeyframeFix): MediaWork {
  if (fix && !isFrameAction(action)) throw new Error('only a keyframe or an end frame can be fixed with an edit');
  // Recheck against current provenance: a style-only approval can keep an older shot list.
  const issues = styleReferenceIssues(bible.visualRules.style, bible);
  if (action !== 'character-references') {
    const shot = shotRows.find((row) => row.id === id);
    if (shot) issues.push(...styleReferenceIssues(bible.visualRules.style, { shots: [JSON.parse(shot.content_json)] }));
  }
  if (issues.length) throw new MediaStyleConflict(issues.join('; '));
  if (!isMediaAction(action)) throw new Error(`action ${action} does not generate media`);
  const work = {
    character_ref: () => characterReferenceWork(id, bible, characterRows),
    keyframe: () => keyframeWork(id, deps, bible, characterRows, shotRows, 'opening', fix),
    end_keyframe: () => endKeyframeWork(id, deps, bible, characterRows, shotRows, fix),
    clip: () => clipWork(db, id, deps, shotRows, bible, characterRows),
  }[ACTIONS[action].assetKind]();
  work.request.input.mediaProfile = effectiveStyle(bible.visualRules).mode;
  return work;
}

const mediaIdentity = (action: MediaAction, id: string): { characterId?: string; shotId?: string } => (action === 'character-references' ? { characterId: id } : { shotId: id });

/** One call an item makes, under its ledger key. */
type Call = Readonly<{ role: CallRole; itemKey: string; request: GenerationRequest }>;
/** A call of a stored job, with the estimate its plan priced it at; a job planned before the call existed has none. */
type PlannedCall = Call & Readonly<{ estimate: CostEstimate | undefined }>;

/**
 * Every call one planned item makes, in the order its job reserves and runs them: the media (or, for a check action,
 * the check), then the legacy prop writer, or the check of a paid keyframe or clip and the wardrobe call after a clip
 * check. A writing or captions job has one call and no item id.
 */
function itemCalls(action: PipelineInput['action'], itemId: string | undefined, request: GenerationRequest, provider: Pick<GenerationProvider, 'name'>): Call[] {
  if (action === 'bible' || action === 'script' || action === 'shot-list' || action === 'captions') {
    if (request.kind !== 'bible' && request.kind !== 'script' && request.kind !== 'shotList' && request.kind !== 'captions') throw new Error(`${action} plan contains a media request`);
    return [{ role: 'primary', itemKey: documentItemKey(request.kind, 'initial'), request }];
  }
  if (!itemId) throw new Error(`${action} plan has a request without its item`);
  // a check reuses the key of the check chained after the media it judges
  const media = isMediaAction(action) ? action : checkedMedia(action);
  const call = (role: CallRole, chained: GenerationRequest): Call => ({ role, itemKey: mediaCallKey(media, itemId, role), request: chained });
  const neutral = neutralAppearanceRequest(request);
  const check = isMediaAction(action) ? plannedDriftCheck(request, provider) : request;
  const wardrobe = check && wardrobeCheckRequest(check, provider);
  return [
    ...(isMediaAction(action) ? [call('primary', request)] : []),
    ...(neutral ? [call('neutral', neutral)] : []),
    ...(check ? [call('check', check)] : []),
    ...(wardrobe ? [call('wardrobe', wardrobe)] : []),
  ];
}

/** The calls of every planned item, in item order. */
function planCalls(action: PipelineInput['action'], itemIds: readonly string[], requests: readonly GenerationRequest[], provider: Pick<GenerationProvider, 'name'>): Call[][] {
  return requests.map((request, index) => itemCalls(action, itemIds[index], request, provider));
}

/**
 * The stored estimate layout: each item's first call in item order (aligned with `requests`), then the rest of every
 * item's calls in item order. Queued jobs hold this array, so the layout is a stored format.
 */
function encodeEstimates(chains: readonly Call[][], provider: GenerationProvider): CostEstimate[] {
  return [
    ...chains.map(([first]) => provider.estimate(first.request)),
    ...chains.flatMap(([, ...rest]) => rest.map(({ request }) => provider.estimate(request))),
  ];
}

/** The calls of a stored job, each with the estimate its plan stored for it (`encodeEstimates`). */
function decodeEstimates(input: PipelineInput, provider: Pick<GenerationProvider, 'name'>): PlannedCall[][] {
  let rest = input.requests.length;
  return planCalls(input.action, input.itemIds, input.requests, provider)
    .map((chain, index) => chain.map((call, position) => ({ ...call, estimate: input.estimates[position === 0 ? index : rest++] })));
}

const roleCall = <C extends Call>(chain: readonly C[], role: CallRole): C | undefined => chain.find((call) => call.role === role);

function isMediaRequest(request: GenerationRequest): request is MediaRequest {
  return request.kind === 'characterReference' || request.kind === 'keyframe' || request.kind === 'clip';
}

function mediaContent(request: MediaRequest): string {
  if (request.kind === 'clip') {
    const { keyframe, mediaProfile, durationSeconds, end } = request.input;
    return JSON.stringify([mediaProfile ?? 'photoreal', keyframe.assetId, durationSeconds, motionPrompt(request.input), ...(end ? [end.assetId] : [])]);
  }
  const { visualRules, mediaProfile, seed } = request.input;
  if (request.kind === 'keyframe') {
    const images = keyframeImages(request.input).map(({ assetId }) => assetId);
    return JSON.stringify([mediaProfile ?? 'photoreal', seed, images, keyframeRequestPrompt(request.input)]);
  }
  if ('prop' in request.input && !request.input.prop.neutralAppearance) {
    // A derived reference is keyed on its writer input, not a fresh (possibly different) writer response.
    return JSON.stringify([mediaProfile ?? 'photoreal', seed, styleFingerprint(visualRules), neutralAppearanceRequest(request)]);
  }
  return JSON.stringify([mediaProfile ?? 'photoreal', seed, referencePrompt(request.input)]);
}

/** Refuse media fal already refused for this same content, in its own call or its prop writer's, unless something changed. */
function assertMediaNotRejected(db: Database.Database, projectId: string, itemId: string, chain: readonly Call[]): void {
  const [{ itemKey, request }] = chain;
  if (!isMediaRequest(request)) throw new Error('media plan contains a non-media request');
  const writerKey = roleCall(chain, 'neutral')?.itemKey ?? null;
  const rejected = db.prepare(`
    SELECT json_extract(j.input_json, '$.requests[' || items.key || ']') AS request, a.error_json AS error
    FROM generation_attempts a JOIN jobs j ON a.job_id = j.id
    JOIN json_each(j.input_json, '$.itemIds') items ON items.value = @itemId
    WHERE j.project_id = @projectId AND a.provider = 'fal' AND a.state = 'failed' AND a.error_json IS NOT NULL
      AND (a.item_key = @writerKey OR (a.item_key = @itemKey AND (@writerKey IS NULL OR EXISTS (
        SELECT 1 FROM generation_attempts writer WHERE writer.job_id = j.id AND writer.item_key = @writerKey
      ))))
  `).all({ itemId, projectId, itemKey, writerKey }) as Array<{ request: string | null; error: string }>;
  if (!rejected.some((row) => row.request && isContentRejection(JSON.parse(row.error))
    && mediaContent(JSON.parse(row.request) as MediaRequest) === mediaContent(request))) return;
  const edit = request.kind === 'characterReference' ? 'Edit the character or prop in the series guide'
    : request.kind === 'clip' ? 'Edit the shot action or motion prompt, or use a different keyframe'
    : request.input.fix ? 'Change the edit instruction'
    : request.input.end ? 'Edit the shot end state, or use a different keyframe'
    : startKeyframeShowsAction(request.input.shot) ? 'Edit the shot action or image prompt'
    : 'Edit the shot image prompt';
  throw new Error(`${CONTENT_REJECTION_TITLE}. ${edit} before regenerating.`);
}

function mediaClaimIsCurrent(db: Database.Database, job: Job, deps: PipelineDeps, input: PipelineInput, index: number): boolean {
  const id = input.itemIds[index];
  const kind = ACTIONS[input.action as MediaAction].assetKind;
  const column = input.action === 'character-references' ? 'character_id' : 'shot_id';
  if (input.intent === 'default' && currentAssetExists(db, column, id, kind)) return false;
  try {
    const planned = input.requests[index];
    if (planned.kind !== 'clip' && planned.kind !== 'keyframe' && planned.kind !== 'characterReference') return false;
    const bible = approvedBible(db, job.projectId);
    if (!bible) return false;
    const plannedRules = planned.input.visualRules;
    // Old clip plans have no style snapshot; their approved source still has to be current.
    if (plannedRules ? styleFingerprint(plannedRules) !== styleFingerprint(bible.visualRules)
      : effectiveStyle(bible.visualRules).mode !== 'photoreal') return false;
    const characterRows = characters(db, job.projectId);
    const episodeId = planned.kind === 'characterReference' ? null : requireEpisodeId(job.episodeId);
    if (episodeId) approvedDocument(db, job.projectId, 'shot_list', episodeId);
    const current = mediaWork(db, input.action, id, deps, bible, characterRows, episodeId ? shots(db, job.projectId, episodeId) : [], planned.kind === 'keyframe' ? planned.input.fix : undefined);
    // the shot list may have changed this shot since the plan
    if (current.request.kind !== 'characterReference' && planned.kind !== 'characterReference'
      && shotFingerprint(current.request.input.shot) !== shotFingerprint(planned.input.shot)) return false;
    if (planned.kind === 'clip' && current.request.kind === 'clip') {
      // the approved end frame (or its absence) must also still be the planned one
      const plannedEnd = planned.input.end;
      const currentEnd = current.request.input.end;
      // every cast reference the wardrobe call was planned (and priced) with must still be that person's approved current one
      const currentReferences = new Set((current.request.input.castReferences ?? []).map(({ slug, assetId }) => `${slug}:${assetId}`));
      return (planned.input.castReferences ?? []).every(({ slug, assetId }) => currentReferences.has(`${slug}:${assetId}`))
        && current.request.input.keyframe.assetId === planned.input.keyframe.assetId
        && isAssetSourceCurrent(db, planned.input.keyframe.assetId)
        && currentEnd?.assetId === plannedEnd?.assetId && currentEnd?.endState === plannedEnd?.endState
        && (!plannedEnd || isAssetSourceCurrent(db, plannedEnd.assetId));
    }
    if (planned.kind === 'keyframe' && current.request.kind === 'keyframe') {
      // an end keyframe also needs the same current start frame and end state, and a fix the same current version it edits
      const images = (input: typeof planned.input) => keyframeImages(input).map(({ assetId }) => assetId);
      const plannedIds = images(planned.input);
      return images(current.request.input).join() === plannedIds.join()
        && current.request.input.end?.endState === planned.input.end?.endState
        && plannedIds.every((assetId) => isAssetSourceCurrent(db, assetId));
    }
    if (planned.kind === 'characterReference' && current.request.kind === 'characterReference') {
      const subject = (input: typeof planned.input) => 'prop' in input ? { prop: input.prop } : { character: input.character, props: input.props };
      return JSON.stringify(subject(current.request.input)) === JSON.stringify(subject(planned.input));
    }
    return false;
  } catch (error) {
    if (error instanceof MediaStyleConflict) throw error;
    return false;
  }
}

function neutralAppearanceRequest(request: GenerationRequest): Extract<GenerationRequest, { kind: 'neutralAppearance' }> | undefined {
  if (request.kind !== 'characterReference' || !('prop' in request.input) || request.input.prop.neutralAppearance) return;
  const { name, description } = request.input.prop;
  return { kind: 'neutralAppearance', input: { name, description } };
}

async function deriveNeutralReference(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  reference: {
    image: PlannedCall;
    writer: PlannedCall;
    request: Extract<MediaRequest, { kind: 'characterReference' }>;
    needsClaim: boolean;
    claimIsCurrent: () => boolean;
  },
): Promise<MediaRequest | undefined> {
  const { image, writer, request, needsClaim, claimIsCurrent } = reference;
  if (!('prop' in request.input)) throw new Error('only prop references need a neutral appearance');
  const { itemKey } = image;
  const { itemKey: writerKey, request: derive } = writer;
  if (!needsClaim && !latestAttempt(context.db, job.id, writerKey)) {
    // Settle an image already submitted by the old fallback, but never publish it as neutral.
    const old = await runGeneration(context.db, job.id, provider, request, { itemKey });
    if ('file' in old) await removeDownloadedFile(old.file.path);
    throw new Error('This reference used the previous prop rule. Generate a new reference.');
  }
  // Reserve both calls before spending on the writer. On recovery reuse the same attempts.
  ensureAttempts(context.db, job.id, provider.name, [
    { itemKey: writerKey, estimate: writer.estimate ?? provider.estimate(derive) },
    { itemKey, estimate: image.estimate ?? provider.estimate(request) },
  ]);
  const result = await runGeneration(context.db, job.id, provider, derive, { itemKey: writerKey });
  if (result.kind !== 'neutralAppearance' || !result.neutralAppearance.trim()) throw new Error('The writer did not return a neutral appearance.');
  context.saveItemResult(writerKey, { neutralAppearance: result.neutralAppearance });
  if (context.isCancellationRequested()) return;
  if (needsClaim && !claimIsCurrent()) throw new Error('The prop changed while deriving its neutral appearance. Generate a new reference.');
  return { ...request, input: { ...request.input, prop: { ...request.input.prop, neutralAppearance: result.neutralAppearance } } };
}

function skippedDriftCheck(subject: DriftCheckSubject, shot: ShotListShot): DriftCheck {
  return { state: 'skipped', reason: freePreviewSkipped(subject), costUsdMicros: 0, shotFingerprint: shotFingerprint(shot), checkedAt: new Date().toISOString() };
}

function settledUsdMicros(db: Database.Database, reservationId: string): number {
  const row = db.prepare("SELECT actual_usd_micros AS value FROM spend_entries WHERE reservation_id = ? AND state = 'settled'").get(reservationId) as { value: number | null } | undefined;
  return row?.value ?? 0;
}

function failureReason(error: unknown, attemptError: unknown): string {
  if (isContentRejection(error) || isContentRejection(attemptError)) return DRIFT_CHECK_REJECTED;
  if (error instanceof GenerationOutputError) {
    return error.outputErrorKind === 'truncated' ? 'The check output was cut off at its token limit.' : 'The check returned output that the app could not read.';
  }
  if (error instanceof ProviderTerminalError) return shortAnchor(error.message, 600);
  return 'The check call failed.';
}

/**
 * The check lands on its keyframe or clip. A paid check also saves its item, so the job knows the settled attempt is handled.
 * An asset removed meanwhile has nowhere to hold the check: the item is still saved, so the check never fails the asset or job.
 */
function saveDriftCheck(db: Database.Database, assetId: string, check: DriftCheck, item?: { context: Pick<JobContext, 'saveItemResult'>; itemKeys: string[] }): void {
  const assets = createAssetRepository(db);
  db.transaction(() => {
    const landed = Boolean(assets.get(assetId));
    if (landed) assets.setDriftCheck(assetId, check);
    for (const itemKey of item?.itemKeys ?? []) item!.context.saveItemResult(itemKey, { assetId, state: landed ? check.state : 'skipped' });
  })();
}

/** A check that has not spent yet runs only on a current asset that still needs one. A check already sent is always finished. */
function checkClaimIsCurrent(db: Database.Database, jobId: string, itemKey: string, assetId: string, clip?: ClipCheckBasis): boolean {
  const attempt = latestAttempt(db, jobId, itemKey);
  if (attempt && attempt.state !== 'reserved' && attempt.state !== 'released') return true;
  const asset = createAssetRepository(db).get(assetId);
  return Boolean(asset && !asset.staleAt && needsDriftCheck(asset.driftCheck, clip));
}

/**
 * One paid check of a published keyframe or clip, on an attempt that may already be reserved. Every outcome the ledger
 * has closed (a verdict, invalid or cut-off output, a refusal) is saved on the asset; a check never fails the asset or its job.
 * A cancelled or unconfirmed call saves nothing: cancellation or reconcile owns it. A call still at fal
 * throws `RecoverableHandlerError`, so the worker retries the job after its back-off instead of at once.
 */
async function runDriftCheck(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  request: DriftCheckRequest,
  planned: PlannedCall,
  plannedWardrobe: PlannedCall | undefined,
): Promise<void> {
  const wardrobe = chainedWardrobe(job, context, provider, request, planned, plannedWardrobe);
  const check = await checkCall(job, context, provider, planned.itemKey, request, planned.estimate);
  const joined = await wardrobe.after(check);
  if (joined) saveDriftCheck(context.db, checkedAsset(request).assetId, joined.check, { context, itemKeys: joined.itemKeys });
}

/** The check call: its judged result, a failed check the ledger closed, or undefined when it saves nothing. */
async function checkCall(job: Job, context: JobContext, provider: GenerationProvider, itemKey: string, request: DriftCheckRequest, estimate?: CostEstimate): Promise<DriftCheck | undefined> {
  const subject = driftCheckSubject(request);
  const { endState } = request.input.shot;
  // a clip or end frame check records the end position it judged against
  const base = () => ({ shotFingerprint: shotFingerprint(request.input.shot), ...(subject !== 'keyframe' && endState ? { endState } : {}), laterFingerprint: laterFingerprint(request.input.later ?? []), checkedAt: new Date().toISOString() });
  try {
    const result = await runGeneration(context.db, job.id, provider, request, { itemKey, plannedEstimate: estimate });
    if (result.kind !== request.kind) throw new Error(`the ${subjectNoun(subject)} check returned the wrong result kind`);
    return {
      state: 'done',
      // a replayed attempt holds the raw output it was collected with, maybe from an older check schema
      ...judgeDriftCheck(subject, DriftCheckOutput.parse(result.check), request.input.shot, request.input.subjects),
      ...(result.check.observed ? { observed: shortAnchor(result.check.observed, 600) } : {}),
      model: result.model, costUsdMicros: result.actualUsdMicros, ...base(),
    };
  } catch (error) {
    if (error instanceof GenerationCancelledError) return undefined;
    const attempt = latestAttempt(context.db, job.id, itemKey);
    if (attempt?.state === 'submitted' || attempt?.state === 'collected') {
      throw new RecoverableHandlerError(`the ${subjectNoun(subject)} check is still at fal`, { cause: error });
    }
    if (!attempt || (attempt.state !== 'settled' && attempt.state !== 'failed')) return undefined;
    return { state: 'failed', reason: failureReason(error, attempt.error), costUsdMicros: settledUsdMicros(context.db, attempt.reservationId), ...base() };
  }
}

/**
 * The wardrobe call chained after a clip check that was planned (and so priced) with one; for any other check both steps
 * are no-ops. On creation it reserves the check and the call before spending on either; on recovery the same attempts are
 * reused. `after` makes the call once the check is done and adds its findings; a check that is not done has nothing for
 * them to join, so its unsent call is released at once.
 */
function chainedWardrobe(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  request: DriftCheckRequest,
  planned: PlannedCall,
  plannedWardrobe: PlannedCall | undefined,
): { after(check: DriftCheck | undefined): Promise<{ check: DriftCheck; itemKeys: string[] } | undefined> } {
  const { itemKey } = planned;
  const wardrobeEstimate = plannedWardrobe?.estimate;
  // the call sent is built from the published check: the planned one priced a clip that did not exist yet
  const wardrobe = wardrobeEstimate && wardrobeCheckRequest(request, provider);
  if (!plannedWardrobe || !wardrobeEstimate || !wardrobe) return { async after(check) { return check && { check, itemKeys: [itemKey] }; } };
  const wardrobeKey = plannedWardrobe.itemKey;
  ensureAttempts(context.db, job.id, provider.name, [{ itemKey, estimate: planned.estimate ?? provider.estimate(request) }, { itemKey: wardrobeKey, estimate: wardrobeEstimate }]);
  return {
    async after(check) {
      if (check?.state !== 'done') {
        releaseReservedAttempts(context.db, job.id, 'the clip check did not complete', [wardrobeKey]);
        return check && { check, itemKeys: [itemKey] };
      }
      const outfit = await runWardrobeCheck(job, context, provider, wardrobeKey, wardrobe, wardrobeEstimate);
      if (!outfit) return { check, itemKeys: [itemKey] };
      const judged = withWardrobeFindings({ verdict: check.verdict!, findings: check.findings ?? [] }, outfit.findings);
      return { check: { ...check, ...judged, costUsdMicros: (check.costUsdMicros ?? 0) + outfit.part.costUsdMicros, wardrobe: outfit.part }, itemKeys: [itemKey, wardrobeKey] };
    },
  };
}

/**
 * The wardrobe call after a done clip check: its findings, or a failed part when the ledger closed it without a usable
 * answer (invalid or cut-off output, a refusal). It never fails the check or the clip. A cancelled call adds nothing.
 * Either part records the references it compared, so a newly approved one makes the check out of date.
 */
async function runWardrobeCheck(
  job: Job,
  context: JobContext,
  provider: GenerationProvider,
  itemKey: string,
  request: WardrobeCheckRequest,
  estimate: CostEstimate,
): Promise<{ findings: NonNullable<DriftCheck['findings']>; part: NonNullable<DriftCheck['wardrobe']> } | undefined> {
  const referenceAssetIds = request.input.references.map(({ assetId }) => assetId);
  try {
    const result = await runGeneration(context.db, job.id, provider, request, { itemKey, plannedEstimate: estimate });
    if (result.kind !== 'wardrobeCheck') throw new Error('the wardrobe check returned the wrong result kind');
    const findings = wardrobeFindings(WardrobeCheckOutput.parse(result.wardrobe), request.input.references, request.input.subjects);
    return { findings, part: { state: 'done', model: result.model, costUsdMicros: result.actualUsdMicros, referenceAssetIds } };
  } catch (error) {
    if (error instanceof GenerationCancelledError) return undefined;
    const attempt = latestAttempt(context.db, job.id, itemKey);
    if (attempt?.state === 'submitted' || attempt?.state === 'collected') {
      throw new RecoverableHandlerError('the wardrobe check is still at fal', { cause: error });
    }
    if (!attempt || (attempt.state !== 'settled' && attempt.state !== 'failed')) return undefined;
    const reason = failureReason(error, attempt.error).replace(/^The check/, 'The wardrobe check');
    return { findings: [], part: { state: 'failed', reason, costUsdMicros: settledUsdMicros(context.db, attempt.reservationId), referenceAssetIds } };
  }
}

/**
 * The check of a shot's current clip, against the keyframe that clip was animated from; or of its current end frame,
 * beside the start frame it was edited from.
 */
function onDemandCheckRequest(db: Database.Database, deps: PipelineDeps, bible: BibleInput, shotRows: ShotRow[], characterRows: CharacterRow[], action: CheckAction, id: string): DriftCheckRequest {
  const { row, content } = shotForWork(id, shotRows);
  const asset = checkableAsset(db, row, action);
  const sourceId = (asset?.metadata as { sourceAssetId?: unknown } | null)?.sourceAssetId;
  const subject = { shot: content, subjects: mediaSubjects(content, bible), later: laterShotActions(row, shotRows) };
  const published = (assetId: string) => ({ assetId, localPath: deps.storage.pathForTrustedAsset(assetId) });
  if (action === 'end-keyframe-checks') {
    if (!asset || typeof sourceId !== 'string') throw new Error(`shot ${row.ordinal} has no end frame with a known start frame to check`);
    if (!content.endState) throw new GateError(`shot ${row.ordinal} has no end state to check the end frame against`, END_STATE_GATE_REASON);
    return { kind: 'keyframeCheck', input: { ...subject, keyframe: published(asset.id), end: { start: published(sourceId), endState: content.endState } } };
  }
  if (!asset || typeof sourceId !== 'string') throw new Error(`shot ${row.ordinal} has no clip with a known keyframe to check`);
  const references = castReferences(db, deps, content, characterRows);
  return { kind: 'clipCheck', input: {
    ...subject, keyframe: published(sourceId), clip: published(asset.id),
    ...(references.length ? { castReferences: references } : {}),
  } };
}

async function runChecks(job: Job, context: JobContext, provider: GenerationProvider, input: PipelineInput & { action: CheckAction }) {
  const clips = input.action === 'clip-checks';
  for (const chain of decodeEstimates(input, provider)) {
    if (context.isCancellationRequested()) break;
    const [planned] = chain;
    const check = planned.request;
    const expected = clips ? 'clipCheck' : 'keyframeCheck';
    if (check.kind !== expected || (check.kind === 'keyframeCheck' && !check.input.end)) {
      throw new Error(`${input.action} plan contains a request that is not ${clips ? 'a clip' : 'an end frame'} check`);
    }
    // the same item key as the check chained after the asset in its own job
    const { itemKey } = planned;
    if (context.completedItemIds().has(itemKey)) continue;
    // a new asset, a stale asset, or a check written meanwhile makes this claim void
    const basis = check.kind === 'clipCheck'
      ? { shot: check.input.shot, later: check.input.later ?? [], castReferenceIds: (check.input.castReferences ?? []).map(({ assetId }) => assetId) } : undefined;
    const asset = checkedAsset(check);
    if (!checkClaimIsCurrent(context.db, job.id, itemKey, asset.assetId, basis)) continue;
    if (provider.name === 'mock') saveDriftCheck(context.db, asset.assetId, skippedDriftCheck(driftCheckSubject(check), check.input.shot));
    else await runDriftCheck(job, context, provider, check, planned, roleCall(chain, 'wardrobe'));
  }
  return { completedItemIds: [...context.completedItemIds()] };
}

/**
 * The check chained after one media item, in the same job. Only shot keyframes and clips have one; for other media
 * every step is a no-op. Jobs planned before their check have no check estimate; they publish unchecked media.
 */
type DriftCheckChain = {
  /** Reserve the asset and its check before spending on either. On recovery the same attempts are reused. */
  reserve(): void;
  /** After the asset is published: the paid check, or a skipped mark on free preview media. */
  run(asset: Pick<Asset, 'id'>): Promise<void>;
  /** Recovery after the asset was saved: finish a check that was reserved or already sent. */
  resume(): Promise<void>;
  /** An asset that did not complete is not checked: free its check reservation. */
  release(): void;
};

function withDriftCheck(
  job: Job,
  context: JobContext,
  deps: PipelineDeps,
  provider: GenerationProvider,
  chain: readonly PlannedCall[],
): DriftCheckChain {
  const [media] = chain;
  const { request, itemKey: assetKey } = media;
  if (request.kind !== 'clip' && request.kind !== 'keyframe') return { reserve() {}, async run() {}, async resume() {}, release() {} };
  const { db } = context;
  const planned = roleCall(chain, 'check');
  const wardrobe = roleCall(chain, 'wardrobe');
  const estimate = planned?.estimate;
  // an end keyframe is judged as the shot's closing moment, beside its start frame
  const subject: DriftCheckSubject = request.kind === 'keyframe' && request.input.end ? 'end_keyframe' : request.kind;
  const check = async (asset: Pick<Asset, 'id'>) => {
    if (!planned || !estimate || !checkClaimIsCurrent(db, job.id, planned.itemKey, asset.id)) return;
    const published = driftCheckRequest(request, { assetId: asset.id, localPath: deps.storage.pathForTrustedAsset(asset.id) });
    await runDriftCheck(job, context, provider, published, planned, wardrobe);
  };
  return {
    reserve() {
      // the calls in chain order: the asset, its check, and the check's wardrobe call when the plan priced one
      if (estimate) ensureAttempts(db, job.id, provider.name, chain.flatMap((call) => (call.estimate ? [{ itemKey: call.itemKey, estimate: call.estimate }] : [])));
    },
    async run(asset) {
      if (estimate) await check(asset);
      else if (provider.name === 'mock') saveDriftCheck(db, asset.id, skippedDriftCheck(subject, request.input.shot));
    },
    async resume() {
      if (!planned || !estimate || context.completedItemIds().has(planned.itemKey) || !latestAttempt(db, job.id, planned.itemKey)) return;
      const saved = (getJob(db, job.id)?.result as { items?: Record<string, { assetId?: string }> } | null)?.items?.[assetKey];
      if (saved?.assetId && createAssetRepository(db).get(saved.assetId)) await check({ id: saved.assetId });
    },
    release() {
      // only this item's unsent calls: the asset, its check, and the check's wardrobe call
      releaseReservedAttempts(db, job.id, `the ${subjectNoun(subject)} did not complete`, chain.map(({ itemKey }) => itemKey));
    },
  };
}

async function runMediaBatch(job: Job, context: JobContext, deps: PipelineDeps, provider: GenerationProvider, input: PipelineInput) {
  const failures: Array<{ itemId: string; error: string }> = [];
  const { action } = input;
  if (!isMediaAction(action)) throw new Error(`action ${action} does not generate media`);
  for (const [index, chain] of decodeEstimates(input, provider).entries()) {
    if (context.isCancellationRequested()) break;
    const id = input.itemIds[index];
    const [media] = chain;
    const { itemKey } = media;
    let { request } = media;
    const writer = roleCall(chain, 'neutral');
    const driftCheck = withDriftCheck(job, context, deps, provider, chain);
    if (context.completedItemIds().has(itemKey)) {
      await driftCheck.resume();
      continue;
    }
    const attempt = latestAttempt(context.db, job.id, itemKey);
    const needsClaim = !attempt || attempt.state === 'reserved' || attempt.state === 'released';
    const claimIsCurrent = () => mediaClaimIsCurrent(context.db, job, deps, input, index);
    try {
      if (needsClaim && !claimIsCurrent()) continue;
      if (!isMediaRequest(request)) throw new Error('media plan contains a non-media request');
      if (provider.name === 'fal' && needsClaim) assertMediaNotRejected(context.db, job.projectId, id, chain);
      if (needsClaim) driftCheck.reserve();
      if (writer && request.kind === 'characterReference') {
        const neutral = await deriveNeutralReference(job, context, provider, { image: media, writer, request, needsClaim, claimIsCurrent });
        if (!neutral) break;
        request = neutral;
      }
      const result = await runGeneration(context.db, job.id, provider, request, { itemKey, plannedEstimate: media.estimate });
      if (!('file' in result)) throw new Error('media generation returned a document');
      const asset = await publishMedia(job, context, deps, provider, request, result, itemKey, mediaIdentity(action, id));
      context.saveItemResult(itemKey, { assetId: asset.id });
      await driftCheck.run(asset);
    } catch (error) {
      // a check still at fal backs the whole job off; it never fails its saved asset
      if (error instanceof RecoverableHandlerError) throw error;
      driftCheck.release();
      failures.push({ itemId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failures.length) throw new Error(`pipeline items failed: ${JSON.stringify(failures)}`);
  return { completedItemIds: [...context.completedItemIds()] };
}

function pipelineProvider(deps: PipelineDeps, providerName: 'mock' | 'fal'): GenerationProvider {
  const adapter = deps.providers[providerName];
  if (!adapter) throw new Error(`${providerName} provider not available`);
  return typeof adapter === 'function' ? adapter() : adapter;
}

export function planPipelineAction(
  db: Database.Database,
  deps: PipelineDeps,
  projectId: string,
  action: Exclude<PipelineAction, 'assembly'>,
  episode: number | undefined,
  itemIds?: string[],
  styleDraft?: Project['styleSeed'],
  fix?: { assetId: string; instruction: string },
): PipelinePlan | null {
  const project = createProjectRepository(db).get(projectId);
  if (!project) return null;
  const seriesWide = action === 'bible' || action === 'character-references';
  if (episode === undefined && !seriesWide) throw new EpisodeScopeError('episode is required');
  if (episode !== undefined && seriesWide) throw new EpisodeScopeError('episode is not allowed for this action');
  const episodeId = episode === undefined ? null : episodeScope(db, projectId, episode).id;
  if (styleDraft && (action !== 'bible' || !styleDraft.reference)) throw new Error('style resolution requires a bible action and a title');
  if (action === 'shot-list') {
    const stored = db.prepare('SELECT target_seconds FROM projects WHERE id = ?').get(projectId) as { target_seconds: number };
    requiredShotCount(stored.target_seconds);
  }
  const resolvedItemIds = validateAndResolveItems(db, projectId, action, episodeId, itemIds) ?? [];
  if (fix && (!isFrameAction(action) || itemIds?.length !== 1)) throw new Error('a fix edits the keyframe or end frame of one shot');
  const provider = pipelineProvider(deps, project.providerMode);
  let writingRetry: true | undefined;
  const requests = action === 'bible' || action === 'script' || action === 'shot-list'
    ? (() => {
        const request = styleDraft ? styleDraftRequest(db, projectId, styleDraft) : documentRequest(db, projectId, action, episodeId);
        const writing = provider.name === 'fal' ? planWriting(db, projectId, episodeId, action, request) : { request };
        writingRetry = writing.retry;
        return [writing.request];
      })()
    : action === 'captions' ? [captionRequest(db, projectId, requireEpisodeId(episodeId))]
    : isCheckAction(action) ? (() => {
        const bible = approvedDocument(db, projectId, 'bible').content;
        const shotRows = shots(db, projectId, requireEpisodeId(episodeId));
        const characterRows = characters(db, projectId);
        return resolvedItemIds.map((id) => onDemandCheckRequest(db, deps, bible, shotRows, characterRows, action, id));
      })()
    : (() => {
        const bible = approvedDocument(db, projectId, 'bible').content;
        const characterRows = characters(db, projectId);
        const shotRows = episodeId ? shots(db, projectId, episodeId) : [];
        return resolvedItemIds.map((id) => {
          const work = mediaWork(db, action, id, deps, bible, characterRows, shotRows,
            fix && { source: keyframeFixSource(db, deps, projectId, id, action as FrameAction, fix.assetId), instruction: fix.instruction });
          if (provider.name === 'fal') assertMediaNotRejected(db, projectId, id, itemCalls(action, id, work.request, provider));
          return work.request;
        });
      })();
  return Object.freeze({
    episodeId,
    provider,
    writingRetry,
    resolvedItemIds: Object.freeze([...resolvedItemIds]),
    requests: Object.freeze([...requests]),
    estimates: Object.freeze(encodeEstimates(planCalls(action, resolvedItemIds, requests, provider), provider)),
  });
}

export function registerPipelineHandler(registry: JobRegistry, deps: PipelineDeps): void {
  registry.register('pipeline', async (job, context) => {
    const input = PipelineInput.parse(job.input);
    if (job.provider !== 'mock' && job.provider !== 'fal') throw new Error(`unsupported persisted provider ${job.provider}`);
    const provider = pipelineProvider(deps, job.provider);
    context.heartbeat('generating');
    if (input.action === 'captions') {
      const request = input.requests[0];
      if (request.kind !== 'captions') throw new Error('captions action requires a captions request');
      await runCaptions(job, context, provider, request, input.estimates[0]);
    } else if (input.action === 'bible' || input.action === 'script' || input.action === 'shot-list') {
      const request = input.requests[0];
      if (request.kind !== 'bible' && request.kind !== 'script' && request.kind !== 'shotList') throw new Error('writing action requires a document request');
      const itemKey = documentItemKey(request.kind, 'initial');
      if (!latestAttempt(context.db, job.id, itemKey)) {
        if (request.kind === 'bible' && request.input.styleOnly) {
          const current = approvedDocument(context.db, job.projectId, 'bible').content;
          if (JSON.stringify(current) !== JSON.stringify(request.input.styleOnly)) throw new Error('the approved bible changed; start a new style draft');
        } else {
          const current = documentRequest(context.db, job.projectId, input.action, job.episodeId);
          if (request.input.repair) current.input.repair = request.input.repair;
          if (request.input.afterTruncation) {
            current.input.afterTruncation = request.input.afterTruncation;
          }
          if (JSON.stringify(current) !== JSON.stringify(request)) return undefined;
        }
      }
      // Queued fal writing jobs may carry estimates from before a token cap change.
      const estimate = provider.name === 'fal' ? provider.estimate(request) : input.estimates[0];
      await runDocument(job, context, provider, input.action, request, estimate, input.writingRetry);
    } else if (input.action === 'clip-checks' || input.action === 'end-keyframe-checks') {
      await runChecks(job, context, provider, { ...input, action: input.action });
    } else {
      await runMediaBatch(job, context, deps, provider, input);
    }
    return undefined;
  });
}
