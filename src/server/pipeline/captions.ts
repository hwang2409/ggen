/** The captions action: dialogue and subtitles for every current shot, written back into the shots. */
import type Database from 'better-sqlite3';
import type { ShotListInput } from '../../shared/schema/index.js';
import { documentItemKey, latestAttempt, runGeneration, type Job, type JobContext } from '../jobs/index.js';
import type { GenerationProvider, GenerationRequest } from '../providers/types.js';
import { approvedDocument, rejectItemIds, requireEpisodeId, shots, type ActionHandler, type PipelineInput } from './action-context.js';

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

export function captionSourcesEqual(left: GenerationRequest | undefined, right: GenerationRequest | undefined): boolean {
  return left?.kind === 'captions' && right?.kind === 'captions' && JSON.stringify(left.input) === JSON.stringify(right.input);
}

function captionSourceIsCurrent(db: Database.Database, job: Job, request: Extract<GenerationRequest, { kind: 'captions' }>): boolean {
  try {
    return captionSourcesEqual(captionRequest(db, job.projectId, requireEpisodeId(job.episodeId)), request);
  } catch {
    return false;
  }
}

async function runCaptions(job: Job, context: JobContext, provider: GenerationProvider, input: PipelineInput) {
  const [request] = input.requests;
  if (request.kind !== 'captions') throw new Error('captions action requires a captions request');
  const [estimate] = input.estimates;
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

/** Dialogue and subtitles for every current shot of the episode: one request, from the approved script and shot list. */
export const CAPTIONS: ActionHandler<'captions'> = {
  resolve: (db, projectId, action, episodeId, requested) => {
    rejectItemIds(action, requested);
    const scopedId = requireEpisodeId(episodeId);
    approvedDocument(db, projectId, 'script', scopedId);
    approvedDocument(db, projectId, 'shot_list', scopedId);
    if (!shots(db, projectId, scopedId).length) throw new Error('current shots are required');
    return undefined;
  },
  requests: ({ db, projectId, episodeId }) => ({ requests: [captionRequest(db, projectId, requireEpisodeId(episodeId))] }),
  run: (job, context, { provider, input }) => runCaptions(job, context, provider, input),
};
