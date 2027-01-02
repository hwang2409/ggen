/** The writing actions: the series guide (or a style draft of it), the script, and the shot list. */
import type Database from 'better-sqlite3';
import { Bible, type Project } from '../../shared/schema/index.js';
import { styleFromSeed } from '../../shared/style.js';
import { createEpisodeRepository, EpisodeScopeError } from '../db/repositories/episodes.js';
import { createDocumentRepository, createProjectRepository } from '../db/repositories/index.js';
import { documentItemKey, latestAttempt, runGeneration, type Job, type JobContext } from '../jobs/index.js';
import { GenerationOutputError, WritingRepairNeededError, type CostEstimate, type GenerationProvider, type GenerationRequest, type GenerationResult, type SeriesContext } from '../providers/types.js';
import { approvedDocument, rejectItemIds, requireEpisodeId, type ActionHandler, type PipelineInput } from './action-context.js';
import { seriesMemory } from './series-memory.js';
import { requiredShotCount, withNamedCast } from './shot-list.js';
import { approvedBible } from './staleness.js';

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

/** Run a queued writing job: one not yet submitted runs only while its source is still the one it was planned from. */
async function runWriting(job: Job, context: JobContext, provider: GenerationProvider, input: PipelineInput & { action: WritingAction }) {
  const request = input.requests[0];
  if (request.kind !== 'bible' && request.kind !== 'script' && request.kind !== 'shotList') throw new Error('writing action requires a document request');
  const itemKey = documentItemKey(request.kind, 'initial');
  if (!latestAttempt(context.db, job.id, itemKey) && !writingSourceIsCurrent(context.db, job, input.action, request)) return;
  // Queued fal writing jobs may carry estimates from before a token cap change.
  const estimate = provider.name === 'fal' ? provider.estimate(request) : input.estimates[0];
  await runDocument(job, context, provider, input.action, request, estimate, input.writingRetry);
}

/**
 * Whether the approved sources still make the request a writing job was planned with, apart from its retry and repair
 * input. A style draft whose approved bible changed fails instead: the draft would restyle a guide nobody approved.
 */
function writingSourceIsCurrent(db: Database.Database, job: Job, action: WritingAction, request: WritingRequest): boolean {
  if (request.kind === 'bible' && request.input.styleOnly) {
    const current = approvedDocument(db, job.projectId, 'bible').content;
    if (JSON.stringify(current) !== JSON.stringify(request.input.styleOnly)) throw new Error('the approved bible changed; start a new style draft');
    return true;
  }
  const current = documentRequest(db, job.projectId, action, job.episodeId);
  if (request.input.repair) current.input.repair = request.input.repair;
  if (request.input.afterTruncation) {
    current.input.afterTruncation = request.input.afterTruncation;
  }
  return JSON.stringify(current) === JSON.stringify(request);
}

/** The series guide (or a style draft of it), the script, and the shot list: each one request, written from its approved sources. */
export const WRITING: ActionHandler<WritingAction> = {
  resolve: (db, projectId, action, episodeId, requested) => {
    if (action === 'shot-list') {
      const stored = db.prepare('SELECT target_seconds FROM projects WHERE id = ?').get(projectId) as { target_seconds: number };
      requiredShotCount(stored.target_seconds);
    }
    rejectItemIds(action, requested);
    if (action === 'script') approvedDocument(db, projectId, 'bible');
    if (action === 'shot-list') {
      const scopedId = requireEpisodeId(episodeId);
      approvedDocument(db, projectId, 'bible');
      approvedDocument(db, projectId, 'script', scopedId);
    }
    return undefined;
  },
  requests: ({ db, projectId, action, episodeId, provider, styleDraft }) => {
    const request = styleDraft ? styleDraftRequest(db, projectId, styleDraft) : documentRequest(db, projectId, action, episodeId);
    const writing = provider.name === 'fal' ? planWriting(db, projectId, episodeId, action, request) : { request };
    return { requests: [writing.request], writingRetry: writing.retry };
  },
  run: (job, context, { provider, input }) => runWriting(job, context, provider, input),
};
