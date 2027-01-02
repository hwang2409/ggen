/**
 * Running drift checks: the check chained after a published keyframe or clip in its own job, and the on-demand check
 * jobs. A check is advice: every outcome the ledger closed is saved on the asset it judged, and it never fails that
 * asset or its job. The calls come from the job's call chain, in the order and at the estimates it reserved them.
 */
import type Database from 'better-sqlite3';
import { CONTENT_REJECTION_TITLE, isContentRejection } from '../../shared/provider-errors.js';
import { laterFingerprint, type Asset, type BibleInput, type ClipCheckBasis, type DriftCheck, type ShotListShot } from '../../shared/schema/index.js';
import { createAssetRepository } from '../db/repositories/index.js';
import { ensureAttempts, GenerationCancelledError, getJob, latestAttempt, RecoverableHandlerError, releaseReservedAttempts, roleCall, runGeneration, type Job, type JobContext, type PlannedCall } from '../jobs/index.js';
import { shortAnchor } from '../providers/fal/subject-prompts.js';
import { GenerationOutputError, ProviderTerminalError, type CostEstimate, type GenerationProvider, type GenerationRequest } from '../providers/types.js';
import { checkedAsset, DRIFT_CHECK_REJECTED, DriftCheckOutput, driftCheckRequest, driftCheckSubject, freePreviewSkipped, judgeDriftCheck, needsDriftCheck, subjectNoun, wardrobeCheckRequest, WardrobeCheckOutput, wardrobeFindings, withWardrobeFindings, type DriftCheckRequest, type DriftCheckSubject, type WardrobeCheckRequest } from './drift-check.js';
import { ACTIONS, checkedMedia, type CheckAction } from '../../shared/actions.js';
import { EpisodeScopeError } from '../db/repositories/episodes.js';
import { approvedDocument, castReferences, characters, currentCastReferences, END_STATE_GATE_REASON, GateError, laterShotActions, mediaSubjects, requireEpisodeId, selectIds, shotForWork, shots, type ActionHandler, type CharacterRow, type PipelineDeps, type ShotRow } from './action-context.js';
import { shotFingerprint } from './staleness.js';

/** What a clip check is judged against: the shot's end position, its later actions, and the cast references it compared. */
function clipCheckBasis({ shot, later, castReferences }: { shot: ShotListShot; later?: readonly string[]; castReferences?: ReadonlyArray<{ assetId: string }> }): ClipCheckBasis {
  return { shot, later: later ?? [], castReferenceIds: (castReferences ?? []).map(({ assetId }) => assetId) };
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
 * What the ledger closed for a check call (`call` names it) that threw. A cancelled or unconfirmed call is nothing to
 * save: cancellation or reconcile owns it. A call still at fal throws `RecoverableHandlerError`, so the worker retries
 * the job after its back-off instead of at once. A settled or failed call is a failed outcome at its settled cost.
 */
function closedOutcome(db: Database.Database, jobId: string, itemKey: string, error: unknown, call: string): { reason: string; costUsdMicros: number } | undefined {
  if (error instanceof GenerationCancelledError) return undefined;
  const attempt = latestAttempt(db, jobId, itemKey);
  if (attempt?.state === 'submitted' || attempt?.state === 'collected') throw new RecoverableHandlerError(`${call} is still at fal`, { cause: error });
  if (attempt?.state !== 'settled' && attempt?.state !== 'failed') return undefined;
  return { reason: failureReason(error, attempt.error), costUsdMicros: settledUsdMicros(db, attempt.reservationId) };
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
 * A cancelled or unconfirmed call saves nothing, and a call still at fal backs the job off (`closedOutcome`).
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
    const closed = closedOutcome(context.db, job.id, itemKey, error, `the ${subjectNoun(subject)} check`);
    return closed && { state: 'failed', ...closed, ...base() };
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
    const closed = closedOutcome(context.db, job.id, itemKey, error, 'the wardrobe check');
    if (!closed) return undefined;
    const reason = closed.reason.replace(/^The check/, 'The wardrobe check');
    return { findings: [], part: { state: 'failed', reason, costUsdMicros: closed.costUsdMicros, referenceAssetIds } };
  }
}

/** The planned check of a check job's item: a clip check for `clip-checks`, an end frame check for `end-keyframe-checks`. */
function plannedCheck(action: CheckAction, request: GenerationRequest): DriftCheckRequest {
  const clips = action === 'clip-checks';
  if (clips && request.kind === 'clipCheck') return request;
  if (!clips && request.kind === 'keyframeCheck' && request.input.end) return request;
  throw new Error(`${action} plan contains a request that is not ${clips ? 'a clip' : 'an end frame'} check`);
}

/** A check job: each item's check of the current clip or end frame it was planned on, then the wardrobe call it was priced with. */
async function runChecks(job: Job, context: JobContext, provider: GenerationProvider, action: CheckAction, chains: readonly (readonly PlannedCall[])[]) {
  for (const chain of chains) {
    if (context.isCancellationRequested()) break;
    const [planned] = chain;
    const check = plannedCheck(action, planned.request);
    // the same item key as the check chained after the asset in its own job
    if (context.completedItemIds().has(planned.itemKey)) continue;
    // a new asset, a stale asset, or a check written meanwhile makes this claim void
    const asset = checkedAsset(check);
    const basis = check.kind === 'clipCheck' ? clipCheckBasis(check.input) : undefined;
    if (!checkClaimIsCurrent(context.db, job.id, planned.itemKey, asset.assetId, basis)) continue;
    if (provider.name === 'mock') saveDriftCheck(context.db, asset.assetId, skippedDriftCheck(driftCheckSubject(check), check.input.shot));
    else await runDriftCheck(job, context, provider, check, planned, roleCall(chain, 'wardrobe'));
  }
  return { completedItemIds: [...context.completedItemIds()] };
}

/**
 * The check chained after one media item, in the same job. Only shot keyframes and clips have one; for other media
 * every step is a no-op. Jobs planned before their check have no check estimate; they publish unchecked media.
 */
export type DriftCheckChain = {
  /** Reserve the asset and its check before spending on either. On recovery the same attempts are reused. */
  reserve(): void;
  /** After the asset is published: the paid check, or a skipped mark on free preview media. */
  run(asset: Pick<Asset, 'id'>): Promise<void>;
  /** Recovery after the asset was saved: finish a check that was reserved or already sent. */
  resume(): Promise<void>;
  /** An asset that did not complete is not checked: free its check reservation. */
  release(): void;
};

/** The check steps of one media item's call chain: the media, then its check and the check's wardrobe call when planned. */
export function withDriftCheck(
  job: Job,
  context: JobContext,
  deps: Pick<PipelineDeps, 'storage'>,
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
  const subject = driftCheckSubject(driftCheckRequest(request));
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
    return clipCheckBasis({ shot: content, later: laterShotActions(shot, rows), castReferences: currentCastReferences(db, content, characterRows) });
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

/** The on-demand check of each shot's current clip or end frame. */
export const CHECKS: ActionHandler<CheckAction> = {
  resolve: (db, projectId, action, episodeId, requested) => resolveCheckIds(db, projectId, requireEpisodeId(episodeId), action, requested),
  requests: ({ db, deps, projectId, action, episodeId, itemIds }) => {
    const bible = approvedDocument(db, projectId, 'bible').content;
    const shotRows = shots(db, projectId, requireEpisodeId(episodeId));
    const characterRows = characters(db, projectId);
    return { requests: itemIds.map((id) => onDemandCheckRequest(db, deps, bible, shotRows, characterRows, action, id)) };
  },
  run: (job, context, { provider, input, chains }) => runChecks(job, context, provider, input.action, chains()),
};
