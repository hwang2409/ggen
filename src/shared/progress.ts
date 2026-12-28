import type { Asset, Document, DocumentKind, ProjectSummary } from './schema';
import type { WorkshopData } from '../client/data/workshop';
import type { BoardShot, Job, JobItem, Production } from '../client/data/production';

const newest = (documents: Document[]) => documents.reduce<Document | undefined>((top, d) => (!top || d.version > top.version ? d : top), undefined);
/** Latest version of one kind: the one the screens edit and approve. */
export const latest = (documents: Document[], kind: DocumentKind) => newest(documents.filter((d) => d.kind === kind));
/** Newest approved version of one kind: what downstream work is built from, even when a newer draft exists. */
export const approvedOf = <K extends DocumentKind>(documents: Document[], kind: K) =>
  newest(documents.filter((d) => d.kind === kind && d.status === 'approved')) as Extract<Document, { kind: K }> | undefined;

/** Per character: its versions, oldest first, and the one shown: the user's pick, else the approved one, else the newest. */
export const castCards = (data: WorkshopData, selected: Record<string, string>) => data.characters.map((character) => {
  const versions = data.references.filter((a) => a.characterId === character.id).sort((a, b) => a.version - b.version);
  const shown = versions.find((v) => v.id === selected[character.id]) ?? versions.find((v) => v.id === character.approvedAssetId) ?? versions.at(-1);
  return { character, versions, shown, awaiting: Boolean(shown && shown.id !== character.approvedAssetId) };
});

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';

/** One shot with everything the card and inspector read, newest versions first. */
export type ShotView = {
  shot: BoardShot;
  keyframes: Asset[];
  clips: Asset[];
  /** A keyframe made since the shot's last approval and not approved yet, else the approved one. */
  keyframe: Asset | null;
  keyframeApproved: boolean;
  /** The approved clip: what assembly cuts. */
  clip: Asset | null;
  /** A clip made since the shot's last approval and not approved yet. */
  pendingClip: Asset | null;
  /** The shot's item in a running job. `position` counts within that job. */
  active: { job: Job; item: JobItem; position: number } | null;
  /** The newest job that touched this shot failed on it, and nothing has run since. */
  failure: { job: Job; item: JobItem } | null;
  stale: boolean;
};

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);
const shotJob = (job: Job) => job.type === 'keyframe' || job.type === 'clip';

/** The newest version when it was made after the shot's last write (its approval) and is not the approved one. */
const pending = (versions: Asset[], approved: Asset | undefined, shot: BoardShot) => {
  const latest = versions[0];
  return latest && latest !== approved && (!approved || latest.createdAt > shot.updatedAt) ? latest : null;
};

export function shotViews(production: Production): ShotView[] {
  const jobs = production.jobs.filter(shotJob).sort(newestFirst);
  return production.shots.map((shot) => {
    const versions = (kind: Asset['kind']) => production.assets.filter((a) => a.shotId === shot.id && a.kind === kind).sort((a, b) => b.version - a.version);
    const keyframes = versions('keyframe');
    const clips = versions('clip');
    const approvedKeyframe = keyframes.find((a) => a.id === shot.approvedKeyframeAssetId);
    const approvedClip = clips.find((a) => a.id === shot.approvedClipAssetId);
    const keyframe = pending(keyframes, approvedKeyframe, shot) ?? approvedKeyframe ?? null;
    const latest = jobs.find((job) => job.items.some((item) => item.shotId === shot.id));
    const index = latest?.items.findIndex((item) => item.shotId === shot.id) ?? -1;
    const item = latest?.items[index];
    const done = item && (item.status === 'complete' || item.status === 'failed' || item.status === 'cancelled');
    return {
      shot,
      keyframes,
      clips,
      keyframe,
      keyframeApproved: keyframe !== null && keyframe === approvedKeyframe,
      clip: approvedClip ?? null,
      pendingClip: pending(clips, approvedClip, shot),
      active: latest && item && isActive(latest) && !done ? { job: latest, item, position: index + 1 } : null,
      failure: latest && item?.status === 'failed' ? { job: latest, item } : null,
      stale: shot.staleAt !== null,
    };
  });
}

export type BatchPlan = { type: 'keyframe' | 'clip'; why: 'stale' | 'missing'; shots: BoardShot[] };

/** The bulk actions the board offers: keyframes never drawn, stale keyframes to redo, and clips missing behind an approved keyframe. */
export function batchPlans(views: ShotView[]): { missingKeyframes: BatchPlan; staleKeyframes: BatchPlan; missingClips: BatchPlan } {
  const idle = views.filter((v) => !v.active && !v.failure);
  return {
    missingKeyframes: { type: 'keyframe', why: 'missing', shots: idle.filter((v) => !v.keyframe).map((v) => v.shot) },
    staleKeyframes: { type: 'keyframe', why: 'stale', shots: idle.filter((v) => v.stale && v.keyframeApproved).map((v) => v.shot) },
    missingClips: { type: 'clip', why: 'missing', shots: idle.filter((v) => !v.stale && v.keyframeApproved && !v.clip && !v.pendingClip).map((v) => v.shot) },
  };
}

export type StageCounts = Pick<ProjectSummary, 'episodeReady' | 'shots' | 'clipsApproved' | 'keyframesApproved'> & { bibleApproved: boolean; scriptApproved: boolean; shotListApproved: boolean; characters: number; charactersApproved: number; documents: number };

export function stageFromCounts(row: StageCounts): Pick<ProjectSummary, 'stage' | 'stageLabel'> {
  const storyReady = row.bibleApproved && row.scriptApproved && row.shotListApproved;
  const castReady = storyReady && row.characters === row.charactersApproved;
  let stage: ProjectSummary['stage'] = 'story';
  if (row.episodeReady || (row.shots > 0 && row.clipsApproved === row.shots)) stage = 'review';
  else if (row.shots > 0 || castReady) stage = 'board';
  else if (row.bibleApproved) stage = 'cast';
  let stageLabel = 'no draft yet';
  if (row.episodeReady) stageLabel = 'episode assembled';
  else if (row.clipsApproved > 0) stageLabel = `${row.clipsApproved}/${row.shots} clips`;
  else if (row.shots > 0) stageLabel = `${row.keyframesApproved}/${row.shots} keyframes`;
  else if (row.shotListApproved) stageLabel = 'shot list approved';
  else if (row.scriptApproved) stageLabel = 'script approved';
  else if (row.bibleApproved) stageLabel = 'series bible approved';
  else if (row.documents > 0) stageLabel = 'series bible draft';
  return { stage, stageLabel };
}
