/**
 * The media actions: character and prop references, keyframes, end frames, and clips. Each item is gated, built from
 * the current sources, claimed only while its plan is still current, and published as a new asset version.
 */
import { readFile } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { ACTIONS, isFrameAction, isMediaAction, withArticle, type FrameAction, type MediaAction, type ShotMediaAction } from '../../shared/actions.js';
import { frameReferenceSlugs } from '../../shared/prop-frame.js';
import { NEUTRAL_PROP_REFERENCE_RULE_VERSION } from '../../shared/prop-reference.js';
import { CONTENT_REJECTION_TITLE, isContentRejection } from '../../shared/provider-errors.js';
import { referenceSlugs, startKeyframeShowsAction, type BibleCharacter, type BibleInput, type BibleProp, type ShotListInput, type ShotListShot } from '../../shared/schema/index.js';
import { effectiveStyle, styleFingerprint } from '../../shared/style.js';
import { EpisodeScopeError } from '../db/repositories/episodes.js';
import { createAssetRepository } from '../db/repositories/index.js';
import { ensureAttempts, latestAttempt, RecoverableHandlerError, roleCall, runGeneration, type Call, type Job, type JobContext, type PlannedCall } from '../jobs/index.js';
import { keyframeImages, keyframeRequestPrompt, referencePrompt } from '../providers/fal/images.js';
import { removeDownloadedFile } from '../providers/fal/media.js';
import { motionPrompt } from '../providers/fal/video.js';
import type { GenerationProvider, GenerationRequest, GenerationResult, KeyframeFix } from '../providers/types.js';
import { approvedDocument, castReferences, characters, END_STATE_GATE_REASON, GateError, laterShotActions, mediaSubjects, requireEpisodeId, selectIds, shotForWork, shots, type ActionHandler, type CharacterRow, type PipelineDeps, type PipelineInput, type RequestPlan, type ShotRow } from './action-context.js';
import { withDriftCheck } from './check-runner.js';
import { REFERENCES_MAX } from './shot-list.js';
import { approvedBible, bibleProps, finalizeAssetSourceCurrency, isAssetSourceCurrent, shotFingerprint } from './staleness.js';
import { styleReferenceIssues } from './style-reference.js';

function currentAssetExists(db: Database.Database, column: 'character_id' | 'shot_id', id: string, kind: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM assets WHERE ${column} = ? AND kind = ? AND stale_at IS NULL LIMIT 1`).get(id, kind));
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

export function isMediaRequest(request: GenerationRequest): request is MediaRequest {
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
export function assertMediaNotRejected(db: Database.Database, projectId: string, itemId: string, chain: readonly Call[]): void {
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

/**
 * Whether a planned item may still be claimed: nothing current replaced it (for a default run), and the request its
 * current sources make matches the planned one in everything its kind depends on.
 */
function mediaClaimIsCurrent(db: Database.Database, job: Job, deps: PipelineDeps, input: PipelineInput, index: number): boolean {
  const id = input.itemIds[index];
  const kind = ACTIONS[input.action as MediaAction].assetKind;
  const column = input.action === 'character-references' ? 'character_id' : 'shot_id';
  if (input.intent === 'default' && currentAssetExists(db, column, id, kind)) return false;
  try {
    const planned = input.requests[index];
    if (!isMediaRequest(planned)) return false;
    const current = currentMediaRequest(db, job, deps, input.action, id, planned);
    return current !== undefined && claimMatches(db, planned, current);
  } catch (error) {
    if (error instanceof MediaStyleConflict) throw error;
    return false;
  }
}

/** The request the current sources make for a planned item: none once the style, or the shot of a shot item, changed. */
function currentMediaRequest(db: Database.Database, job: Job, deps: PipelineDeps, action: PipelineInput['action'], id: string, planned: MediaRequest): MediaRequest | undefined {
  const bible = approvedBible(db, job.projectId);
  if (!bible) return undefined;
  const plannedRules = planned.input.visualRules;
  // Old clip plans have no style snapshot; their approved source still has to be current.
  if (plannedRules ? styleFingerprint(plannedRules) !== styleFingerprint(bible.visualRules)
    : effectiveStyle(bible.visualRules).mode !== 'photoreal') return undefined;
  const characterRows = characters(db, job.projectId);
  const episodeId = planned.kind === 'characterReference' ? null : requireEpisodeId(job.episodeId);
  if (episodeId) approvedDocument(db, job.projectId, 'shot_list', episodeId);
  const current = mediaWork(db, action, id, deps, bible, characterRows, episodeId ? shots(db, job.projectId, episodeId) : [], planned.kind === 'keyframe' ? planned.input.fix : undefined);
  // the shot list may have changed this shot since the plan
  if (current.request.kind !== 'characterReference' && planned.kind !== 'characterReference'
    && shotFingerprint(current.request.input.shot) !== shotFingerprint(planned.input.shot)) return undefined;
  return current.request;
}

type MediaInput<K extends MediaRequest['kind']> = Extract<MediaRequest, { kind: K }>['input'];

/** The comparator of the planned request's kind; a request of another kind never matches. */
function claimMatches(db: Database.Database, planned: MediaRequest, current: MediaRequest): boolean {
  if (planned.kind === 'clip') return current.kind === 'clip' && clipClaimMatches(db, planned.input, current.input);
  if (planned.kind === 'keyframe') return current.kind === 'keyframe' && keyframeClaimMatches(db, planned.input, current.input);
  return current.kind === 'characterReference' && referenceClaimMatches(planned.input, current.input);
}

function clipClaimMatches(db: Database.Database, planned: MediaInput<'clip'>, current: MediaInput<'clip'>): boolean {
  // the approved end frame (or its absence) must also still be the planned one
  const plannedEnd = planned.end;
  const currentEnd = current.end;
  // every cast reference the wardrobe call was planned (and priced) with must still be that person's approved current one
  const currentReferences = new Set((current.castReferences ?? []).map(({ slug, assetId }) => `${slug}:${assetId}`));
  return (planned.castReferences ?? []).every(({ slug, assetId }) => currentReferences.has(`${slug}:${assetId}`))
    && current.keyframe.assetId === planned.keyframe.assetId
    && isAssetSourceCurrent(db, planned.keyframe.assetId)
    && currentEnd?.assetId === plannedEnd?.assetId && currentEnd?.endState === plannedEnd?.endState
    && (!plannedEnd || isAssetSourceCurrent(db, plannedEnd.assetId));
}

function keyframeClaimMatches(db: Database.Database, planned: MediaInput<'keyframe'>, current: MediaInput<'keyframe'>): boolean {
  // an end keyframe also needs the same current start frame and end state, and a fix the same current version it edits
  const images = (input: MediaInput<'keyframe'>) => keyframeImages(input).map(({ assetId }) => assetId);
  const plannedIds = images(planned);
  return images(current).join() === plannedIds.join()
    && current.end?.endState === planned.end?.endState
    && plannedIds.every((assetId) => isAssetSourceCurrent(db, assetId));
}

function referenceClaimMatches(planned: MediaInput<'characterReference'>, current: MediaInput<'characterReference'>): boolean {
  const subject = (input: MediaInput<'characterReference'>) => 'prop' in input ? { prop: input.prop } : { character: input.character, props: input.props };
  return JSON.stringify(subject(current)) === JSON.stringify(subject(planned));
}

export function neutralAppearanceRequest(request: GenerationRequest): Extract<GenerationRequest, { kind: 'neutralAppearance' }> | undefined {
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

async function runMediaBatch(job: Job, context: JobContext, deps: PipelineDeps, provider: GenerationProvider, input: PipelineInput, chains: PlannedCall[][]) {
  const failures: Array<{ itemId: string; error: string }> = [];
  const { action } = input;
  if (!isMediaAction(action)) throw new Error(`action ${action} does not generate media`);
  for (const [index, chain] of chains.entries()) {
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

/** The request of each resolved item, built from the current sources; a paid plan refuses an item fal already refused. */
function mediaRequests({ db, deps, projectId, action, episodeId, itemIds, provider, fix, calls }: RequestPlan<MediaAction>) {
  const bible = approvedDocument(db, projectId, 'bible').content;
  const characterRows = characters(db, projectId);
  const shotRows = episodeId ? shots(db, projectId, episodeId) : [];
  const requests = itemIds.map((id) => {
    const work = mediaWork(db, action, id, deps, bible, characterRows, shotRows,
      fix && { source: keyframeFixSource(db, deps, projectId, id, action as FrameAction, fix.assetId), instruction: fix.instruction });
    if (provider.name === 'fal') assertMediaNotRejected(db, projectId, id, calls(id, work.request));
    return work.request;
  });
  return { requests };
}

const runMedia: ActionHandler<MediaAction>['run'] = (job, context, { deps, provider, input, chains }) => runMediaBatch(job, context, deps, provider, input, chains());

/** A reference image of each character or prop of the series. */
export const REFERENCES: ActionHandler<'character-references'> = {
  resolve: (db, projectId, _action, _episodeId, requested) => resolveCharacterReferenceIds(db, projectId, requested),
  requests: mediaRequests,
  run: runMedia,
};

/** A keyframe, end frame, or clip of each shot of the episode. */
export const SHOT_MEDIA: ActionHandler<ShotMediaAction> = {
  resolve: (db, projectId, action, episodeId, requested) => resolveShotIds(db, projectId, requireEpisodeId(episodeId), action, requested),
  requests: mediaRequests,
  run: runMedia,
};
