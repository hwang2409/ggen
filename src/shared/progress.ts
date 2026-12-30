import type { Asset, Document, DocumentKind, Project, ProjectSummary, Shot } from './schema';
import type { WorkshopData } from '../client/data/workshop';
import type { BoardShot, Job, JobItem, Production } from '../client/data/production';

const newest = (documents: Document[]) => documents.reduce<Document | undefined>((top, d) => (!top || d.version > top.version ? d : top), undefined);
/** Latest version of one kind: the one the screens edit and approve. */
export const latest = (documents: Document[], kind: DocumentKind) => newest(documents.filter((d) => d.kind === kind));
/** Newest approved version of one kind: what downstream work is built from, even when a newer draft exists. */
export const approvedOf = <K extends DocumentKind>(documents: Document[], kind: K) =>
  newest(documents.filter((d) => d.kind === kind && d.status === 'approved')) as Extract<Document, { kind: K }> | undefined;

/** A new project's title: its logline, cut at a word boundary to fit 200 characters. */
export function loglineTitle(logline: string): string {
  if (logline.length <= 200) return logline;
  const prefix = logline.slice(0, 199);
  const boundary = prefix.lastIndexOf(' ');
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trim()}…`;
}

/** The script's title: the approved version's, else the newest version's. */
export const scriptTitleOf = (documents: Document[]): string | undefined => {
  const title = ((approvedOf(documents, 'script') ?? latest(documents, 'script'))?.content as { title?: unknown } | undefined)?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : undefined;
};

const MINOR_WORD = /^(?:a|an|the|of|in|on|at|to|for|and|or|but|as|by|from|with|into|over)$/i;
/**
 * A title read from a logline: the lead's role ("The Subway Violinist"), else its subject before the first verb ("A broke
 * pastry chef signs…": "The Broke Pastry Chef"), else its first clause ("In a Small Town"), cut at a whole word to 120 characters.
 */
export function loglineEpisodeTitle(logline: string, who: string | null = null): string {
  const subject = /^(?:an?|the)\s+((?:[a-z][\w'’-]*\s+){0,3}?[a-z][\w'’-]*)\s+(?:[a-z]+[^\Ws]s|is|has|was|must|will|can)\b/i.exec(logline.trim())?.[1];
  const role = who ?? subject;
  const words = role ? ['the', ...role.split(/\s+/)] : logline.replace(/[,.!?;:].*$/, '').split(/\s+/);
  const title = words.map((w, index) => index > 0 && MINOR_WORD.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  // a long title ends at a whole word (and not on a dash), never inside one
  return (title.length <= 120 ? title : title.slice(0, 121).replace(/\s+\S*$/, '').replace(/[\s—–-]+$/, '')) || 'Episode 1';
}

/** A script title that only repeats the start of the logline: the free preview's placeholder, not a title. */
const loglinePrefix = (title: string, logline: string) => logline.toLowerCase().startsWith(title.toLowerCase());

/** The name a project shows: a title the user gave it, else its script's title, else its logline. */
export const projectTitle = (project: Pick<Project, 'title' | 'logline'>, scriptTitle: string | undefined) =>
  project.title !== loglineTitle(project.logline) || !scriptTitle ? project.title
    : loglinePrefix(scriptTitle, project.logline) ? loglineEpisodeTitle(project.logline) : scriptTitle;

/**
 * The current episode's poster (the keyframe its first clip was made from), else the first approved keyframe in shot order,
 * never a stale asset or one of a shot that is no longer listed (`shots` holds listed shots only). When a story change left no
 * current still at all, the newest episode's poster: the project did make an episode, and a blank thumbnail says it did not.
 */
export function thumbnailOf(shots: Shot[], assets: Asset[]): string | undefined {
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const listedShots = new Set(shots.map((shot) => shot.id));
  const meta = (asset: Asset | undefined) => (asset?.metadata ?? {}) as { sourceClipAssetIds?: unknown; sourceAssetId?: unknown };
  const keyframe = (id: unknown) => {
    const asset = typeof id === 'string' ? byId.get(id) : undefined;
    return asset?.kind === 'keyframe' && asset.staleAt === null && asset.shotId !== null && listedShots.has(asset.shotId) ? asset : undefined;
  };
  const episode = assets.filter((asset) => asset.kind === 'episode').sort((a, b) => b.version - a.version)[0];
  const clips = meta(episode).sourceClipAssetIds;
  const posterId = meta(Array.isArray(clips) ? byId.get(clips[0] as string) : undefined).sourceAssetId;
  const poster = episode?.staleAt === null ? keyframe(posterId) : undefined;
  const current = poster ?? [...shots].sort((a, b) => a.ordinal - b.ordinal).map((shot) => keyframe(shot.approvedKeyframeAssetId)).find(Boolean);
  const stalePoster = typeof posterId === 'string' && byId.get(posterId)?.kind === 'keyframe' ? posterId : undefined;
  return current?.id ?? stalePoster;
}

/** Per character: its versions, oldest first, and the one shown: the user's pick, else the approved one, else the newest. */
export const castCards = (data: WorkshopData, selected: Record<string, string>) => data.characters.map((character) => {
  const versions = data.references.filter((a) => a.characterId === character.id).sort((a, b) => a.version - b.version);
  const shown = versions.find((v) => v.id === selected[character.id]) ?? versions.find((v) => v.id === character.approvedAssetId) ?? versions.at(-1);
  return { character, versions, shown, awaiting: Boolean(shown && shown.id !== character.approvedAssetId) };
});

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';

/** One shot with everything the card and inspector read, newest versions first. */
export type ShotView = {
  /** current timeline position; ordinal is display data and may be renumbered */
  index: number;
  shot: BoardShot;
  keyframes: Asset[];
  clips: Asset[];
  /** A keyframe made since the shot's last approval and not approved yet, else the approved one. */
  keyframe: Asset | null;
  keyframeApproved: boolean;
  /** The approved clip, current or not. */
  clip: Asset | null;
  /** The approved clip is what assembly cuts now, as the server says (`ListedShot.clipCurrent`); the board's clip steps and assembly count read it. */
  clipCurrent: boolean;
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
  return production.shots.map((shot, index) => {
    const versions = (kind: Asset['kind']) => production.assets.filter((a) => a.shotId === shot.id && a.kind === kind).sort((a, b) => b.version - a.version);
    const keyframes = versions('keyframe');
    const clips = versions('clip');
    const approvedKeyframe = keyframes.find((a) => a.id === shot.approvedKeyframeAssetId);
    const approvedClip = clips.find((a) => a.id === shot.approvedClipAssetId);
    const keyframe = pending(keyframes, approvedKeyframe, shot) ?? approvedKeyframe ?? null;
    const latest = jobs.find((job) => job.items.some((item) => item.shotId === shot.id));
    const itemIndex = latest?.items.findIndex((item) => item.shotId === shot.id) ?? -1;
    const item = latest?.items[itemIndex];
    // an item settles a moment before its asset is stored, and the assets load beside the jobs: until this job's asset shows, the shot is still being made
    const landed = item?.status === 'complete' && (latest!.type === 'clip' ? clips : keyframes).some((a) => a.createdAt >= latest!.createdAt);
    const done = item && (landed || item.status === 'failed' || item.status === 'cancelled');
    return {
      index,
      shot,
      keyframes,
      clips,
      keyframe,
      keyframeApproved: keyframe !== null && keyframe === approvedKeyframe,
      clip: approvedClip ?? null,
      clipCurrent: shot.clipCurrent,
      pendingClip: pending(clips, approvedClip, shot),
      active: latest && item && isActive(latest) && !done ? { job: latest, item, position: itemIndex + 1 } : null,
      failure: latest && item?.status === 'failed' ? { job: latest, item } : null,
      stale: shot.staleAt !== null,
    };
  });
}

export type BatchPlan = { type: 'keyframe' | 'clip'; why: 'stale' | 'missing' | 'all'; shots: BoardShot[] };

/**
 * The bulk actions the board offers: keyframes never drawn, stale keyframes to redo, and clips behind a current approved keyframe:
 * never made, or approved but no longer current (`clipCurrent`). Each plan starts as one job for its shots.
 */
export function batchPlans(views: ShotView[]): { keyframes: BatchPlan; clips: BatchPlan } {
  const idle = views.filter((v) => !v.active && !v.failure);
  const animatable = idle.filter((v) => !v.stale && v.keyframeApproved && !v.clipCurrent && !v.pendingClip);
  const combine = (type: BatchPlan['type'], missing: BoardShot[], stale: BoardShot[]): BatchPlan => ({
    type, why: missing.length > 0 && stale.length > 0 ? 'all' : missing.length > 0 ? 'missing' : 'stale', shots: [...missing, ...stale],
  });
  return {
    keyframes: combine('keyframe', idle.filter((v) => !v.keyframe).map((v) => v.shot), idle.filter((v) => v.stale && v.keyframeApproved).map((v) => v.shot)),
    clips: combine('clip', animatable.filter((v) => !v.clip).map((v) => v.shot), animatable.filter((v) => v.clip).map((v) => v.shot)),
  };
}

export type StageCounts = Pick<ProjectSummary, 'episodeReady' | 'shots' | 'clipsApproved' | 'keyframesApproved'> & { bibleApproved: boolean; scriptApproved: boolean; shotListApproved: boolean; characters: number; charactersApproved: number; documents: number };

/** `reached`: the furthest stage that is open (cast opens with an approved series guide). `stage`: where the work is now, so story until its last document is approved. */
export function stageFromCounts(row: StageCounts): Pick<ProjectSummary, 'stage' | 'stageLabel' | 'reached'> {
  const storyReady = row.bibleApproved && row.scriptApproved && row.shotListApproved;
  const castReady = storyReady && row.characters === row.charactersApproved;
  let reached: ProjectSummary['stage'] = 'story';
  if (row.episodeReady || (row.shots > 0 && row.clipsApproved === row.shots)) reached = 'review';
  else if (row.shots > 0 || castReady) reached = 'board';
  else if (row.bibleApproved) reached = 'cast';
  const stage = reached === 'cast' && !storyReady ? 'story' : reached;
  let stageLabel = 'no draft yet';
  if (row.episodeReady) stageLabel = 'episode assembled';
  else if (row.clipsApproved > 0) stageLabel = `${row.clipsApproved}/${row.shots} clips`;
  else if (row.shots > 0) stageLabel = `${row.keyframesApproved}/${row.shots} keyframes`;
  else if (row.shotListApproved) stageLabel = 'shot list approved';
  else if (row.scriptApproved) stageLabel = 'script approved';
  else if (row.bibleApproved) stageLabel = 'series guide approved';
  else if (row.documents > 0) stageLabel = 'series guide draft';
  return { stage, stageLabel, reached };
}
