import { CAST_REFERENCES_MAX, laterActions, startKeyframeShowsAction } from './schema';
import { frameReferenceSlugs } from './prop-frame';
import type { Asset, Character, Document, DocumentKind, Project, ProjectSummary, Shot } from './schema';
import type { BoardShot, Job, JobItem } from './board';

/** What the shot views read: the episode's shots, the project's assets and cast rows, and the board's jobs. */
export type ProgressData = { shots: BoardShot[]; assets: Asset[]; characters: Character[]; jobs: Job[] };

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

/**
 * A script title that is the logline cut short (older free-preview scripts cut it mid-word: "…on the Wedding N") ends at its last
 * whole word with an ellipsis; a title that ends where the logline's clause ends ("In a Small Town") is whole and kept.
 */
function wholeTitle(title: string, logline: string) {
  const rest = logline.slice(title.length);
  if (!rest || logline.slice(0, title.length).toLowerCase() !== title.toLowerCase() || /^\s*[,.!?;:]/.test(rest)) return title;
  const words = /^\s/.test(rest) ? title : title.replace(/\S*$/, '');
  return `${words.replace(/[\s—–-]+$/, '')}…`;
}

/** The name a project shows: a title the user gave it, else its script's title, else its logline. */
export const projectTitle = (project: Pick<Project, 'title' | 'logline'>, scriptTitle: string | undefined) =>
  project.title === loglineTitle(project.logline) ? (scriptTitle ? wholeTitle(scriptTitle, project.logline) : project.title) : project.title;

/**
 * The current episode's poster (the keyframe its first clip was made from), else the first approved keyframe in shot order.
 * Never a stale asset or one of a shot that is no longer listed (`shots` holds listed shots only).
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
  const clips = episode?.staleAt === null ? meta(episode).sourceClipAssetIds : undefined;
  const poster = keyframe(meta(Array.isArray(clips) ? byId.get(clips[0] as string) : undefined).sourceAssetId);
  return (poster ?? [...shots].sort((a, b) => a.ordinal - b.ordinal).map((shot) => keyframe(shot.approvedKeyframeAssetId)).find(Boolean))?.id;
}

/** Per character: its versions, oldest first, and the one shown: the user's pick, else the approved one, else the newest. */
export const castCards = (data: { characters: Character[]; references: Asset[] }, selected: Record<string, string>) => data.characters.map((character) => {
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
  /** End keyframes (`end_keyframe`): the shot's last moment, drawn from the approved start keyframe and `endState`. */
  endKeyframes: Asset[];
  /** An end keyframe made since the shot's last approval and not approved yet, else the approved one. */
  endKeyframe: Asset | null;
  endKeyframeApproved: boolean;
  /** `endKeyframe` is the version the user chose not to use: it no longer waits for review, and the clip runs without it. */
  endKeyframeDismissed: boolean;
  /**
   * The approved end frame of a shot with an end position, once it is stale (a new start keyframe or end position): the server refuses
   * every clip of the shot until a current end frame is approved (`validateClipGate`), so no clip is offered until then.
   */
  endFrameStale: Asset | null;
  /** The shot's item in a running job. `position` counts within that job. */
  active: { job: Job; item: JobItem; position: number } | null;
  /** The newest job that touched this shot failed on it, and nothing has run since. */
  failure: { job: Job; item: JobItem } | null;
  stale: boolean;
  /** The actions of the shots after this one (`laterActions`): a clip check that read other ones is out of date. */
  later: string[];
  /** The approved current reference of each cast member, in cast order (at most `CAST_REFERENCES_MAX`): a clip check that compared others is out of date. */
  castReferenceIds: string[];
};

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);
const shotJob = (job: Job) => job.type === 'keyframe' || job.type === 'end_keyframe' || job.type === 'clip';

/** The newest version when it was made after the shot's last write (its approval) and is not the approved one. */
const pending = (versions: Asset[], approved: Asset | undefined, shot: BoardShot) => {
  const latest = versions[0];
  return latest && latest !== approved && (!approved || latest.createdAt > shot.updatedAt) ? latest : null;
};

function currentFailure(job: Job, item: JobItem, shot: BoardShot, characters: ProgressData['characters']): boolean {
  if (item.status !== 'failed') return false;
  const source = item.rejectedSource;
  if (!item.error?.contentRejected || !source?.shot) return true;
  // a rejected edit is no failure of the shot's keyframe: a redraw is another request, and the fix itself shows the
  // server's refusal of the same instruction
  if (source.fix) return false;
  // the same rule as the start keyframe prompt: an action it leaves out is no new request
  const action = (content: BoardShot['content']) => job.type !== 'keyframe' || startKeyframeShowsAction(content) ? content.action : null;
  const visual = (content: BoardShot['content']) => [action(content), content.castSlugs, content.propSlugs ?? [], content.propStates ?? [],
    ...(job.type === 'clip' ? [content.motionPrompt, content.durationSeconds] : [content.imagePrompt, content.framing, content.locationSlug, content.continuityNotes]),
    ...(job.type === 'end_keyframe' ? [content.endState] : [])];
  if (JSON.stringify(visual(source.shot)) !== JSON.stringify(visual(shot.content))) return false;
  if (job.type === 'clip') {
    // a clip request carries the approved end frame only for a shot with an end position; a newly approved end frame is a new request
    const end = source.end && 'assetId' in source.end ? source.end.assetId : null;
    return source.keyframe?.assetId === shot.approvedKeyframeAssetId && end === (shot.content.endState ? shot.approvedEndKeyframeAssetId : null);
  }
  // an end frame is drawn from the approved start keyframe: a different one makes a new request
  if (job.type === 'end_keyframe' && (source.end && 'start' in source.end ? source.end.start.assetId : null) !== shot.approvedKeyframeAssetId) return false;
  // the same images the server draws this still from: a prop its state keeps out of frame sends none
  const props = (characters ?? []).filter(({ kind }) => kind === 'prop');
  return !source.referenceAssets || JSON.stringify(source.referenceAssets.map(({ assetId }) => assetId)) === JSON.stringify(
    frameReferenceSlugs(shot.content, props, job.type === 'end_keyframe' ? 'closing' : 'opening').map((slug) => characters.find((character) => character.slug === slug)?.approvedAssetId));
}

/** As the server picks them for the wardrobe call: each cast member's approved reference while it is not stale. */
function castReferenceIds(shot: BoardShot, production: ProgressData): string[] {
  // the summary route and older fixtures pass unvalidated shot content and may leave the cast list out
  return (shot.content.castSlugs ?? []).flatMap((slug) => {
    const character = (production.characters ?? []).find((item) => item.slug === slug && item.kind === 'character');
    const reference = production.assets.find((asset) => asset.id === character?.approvedAssetId);
    return reference && reference.staleAt === null ? [reference.id] : [];
  }).slice(0, CAST_REFERENCES_MAX);
}

export function shotViews(production: ProgressData): ShotView[] {
  const jobs = production.jobs.filter(shotJob).sort(newestFirst);
  const actions = production.shots.map((shot) => ({ ordinal: shot.ordinal, action: shot.content.action }));
  return production.shots.map((shot, index) => {
    const versions = (kind: Asset['kind']) => production.assets.filter((a) => a.shotId === shot.id && a.kind === kind).sort((a, b) => b.version - a.version);
    const keyframes = versions('keyframe');
    const clips = versions('clip');
    const approvedKeyframe = keyframes.find((a) => a.id === shot.approvedKeyframeAssetId);
    const approvedClip = clips.find((a) => a.id === shot.approvedClipAssetId);
    const keyframe = pending(keyframes, approvedKeyframe, shot) ?? approvedKeyframe ?? null;
    const endKeyframes = versions('end_keyframe');
    const approvedEnd = endKeyframes.find((a) => a.id === shot.approvedEndKeyframeAssetId);
    // a dismissed version waits for nothing: the approved end frame stays the shown one, else the dismissed one shows as not used
    const newestEnd = pending(endKeyframes, approvedEnd, shot);
    const endDismissed = newestEnd !== null && newestEnd.id === shot.dismissedEndKeyframeAssetId;
    const endKeyframe = (endDismissed ? approvedEnd ?? newestEnd : newestEnd ?? approvedEnd) ?? null;
    const latest = jobs.find((job) => job.items.some((item) => item.shotId === shot.id));
    const itemIndex = latest?.items.findIndex((item) => item.shotId === shot.id) ?? -1;
    const item = latest?.items[itemIndex];
    const done = item && (item.status === 'complete' || item.status === 'failed' || item.status === 'cancelled');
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
      endKeyframes,
      endKeyframe,
      endKeyframeApproved: endKeyframe !== null && endKeyframe === approvedEnd,
      endKeyframeDismissed: endKeyframe !== null && endKeyframe !== approvedEnd && endDismissed,
      endFrameStale: approvedEnd && approvedEnd.staleAt !== null && shot.content.endState ? approvedEnd : null,
      active: latest && item && isActive(latest) && !done ? { job: latest, item, position: itemIndex + 1 } : null,
      failure: latest && item && currentFailure(latest, item, shot, production.characters) ? { job: latest, item } : null,
      stale: shot.staleAt !== null,
      later: laterActions(shot.ordinal, actions),
      castReferenceIds: castReferenceIds(shot, production),
    };
  });
}

export type BatchPlan = { type: 'keyframe' | 'clip'; why: 'stale' | 'missing' | 'all'; shots: BoardShot[] };

/**
 * The bulk actions the board offers: keyframes never drawn, stale keyframes to redo, and clips behind a current approved keyframe:
 * never made, or approved but no longer current (`clipCurrent`). Each plan starts as one job for its shots.
 */
export function batchPlans(views: ShotView[]): { keyframes: BatchPlan; clips: BatchPlan } {
  // a failed end frame holds only the end frame: its start keyframe and clip still take part in the batch
  const idle = views.filter((v) => !v.active && (!v.failure || v.failure.job.type === 'end_keyframe'));
  // a shot whose approved end frame is stale waits for a current one: the server refuses its clip
  const animatable = idle.filter((v) => !v.stale && v.keyframeApproved && !v.clipCurrent && !v.pendingClip && !v.endFrameStale);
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
