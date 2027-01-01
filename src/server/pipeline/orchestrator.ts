import { plannedDriftCheck, wardrobeCheckRequest } from './drift-check.js';
import { onDemandCheckRequest, resolveCheckIds, runChecks } from './check-runner.js';
import type Database from 'better-sqlite3';
import type { Project } from '../../shared/schema/index.js';
import { createProjectRepository } from '../db/repositories/index.js';
import { enqueueAssemblyJob } from '../jobs/assemble.js';
import { createJob, documentItemKey, getJob, mediaCallKey, progressUnits, type Call, type CallRole, type Job, type JobRegistry, type PlannedCall } from '../jobs/index.js';
import { checkedMedia, isCheckAction, isFrameAction, isMediaAction, type FrameAction, type PipelineAction } from '../../shared/actions.js';
import type { CostEstimate, GenerationProvider, GenerationRequest } from '../providers/types.js';
import { requiredShotCount } from './shot-list.js';
import { EpisodeScopeError, episodeScope } from '../db/repositories/episodes.js';
import { assertMediaNotRejected, isMediaRequest, keyframeFixSource, mediaWork, neutralAppearanceRequest, resolveCharacterReferenceIds, resolveShotIds, runMediaBatch } from './media.js';
import { captionRequest, captionSourcesEqual, runCaptions } from './captions.js';
import { documentRequest, planWriting, runWriting, styleDraftRequest } from './writing.js';
import { approvedDocument, characters, PipelineInput, requireEpisodeId, shots, type PipelineDeps } from './action-context.js';

export type PipelinePlan = Readonly<{
  episodeId: string | null;
  writingRetry?: true;
  provider: GenerationProvider;
  resolvedItemIds: readonly string[];
  requests: readonly GenerationRequest[];
  estimates: readonly CostEstimate[];
}>;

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
      await runCaptions(job, context, provider, input);
    } else if (input.action === 'bible' || input.action === 'script' || input.action === 'shot-list') {
      await runWriting(job, context, provider, { ...input, action: input.action });
    } else if (input.action === 'clip-checks' || input.action === 'end-keyframe-checks') {
      await runChecks(job, context, provider, input.action, decodeEstimates(input, provider));
    } else {
      await runMediaBatch(job, context, deps, provider, input, decodeEstimates(input, provider));
    }
    return undefined;
  });
}
