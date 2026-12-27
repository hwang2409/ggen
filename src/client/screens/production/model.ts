import type { Asset, BibleInput, Character, ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { isActive, type BoardShot, type Job, type JobItem, type Production } from '../../data/production';
import { spendLevel, usd } from '../../ui/SpendMeter';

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

/** Why a paid action is off, or null when it may run. Mock work never locks; there is no bypass. `null`: not priced yet. */
export function paidLock(spend: SpendSummary, provider: ProviderMode, estimateUsd: number | null): string | null {
  if (provider === 'mock' || estimateUsd === 0) return null;
  if (spendLevel(spend) === 'stop') return `Planned spend reached: ${usd(spend.settledUsdMicros + spend.reservedUsdMicros)} of ${usd(spend.plannedCapUsdMicros, { whole: true })}. Paid generation is off.`;
  if (estimateUsd === null) return null;
  const left = spend.plannedCapUsdMicros - spend.settledUsdMicros - spend.reservedUsdMicros;
  if (estimateUsd > left) return `Needs up to ${usd(estimateUsd)}; ${usd(left)} is left before the planned ${usd(spend.plannedCapUsdMicros, { whole: true })}.`;
  return null;
}

/** Estimate label inside an action: `$0.40`, batches `up to $0.90`, mock `$0 · mock`; nothing until the estimate answers. */
export function estimateLabel(usdMicros: number | null, provider: ProviderMode, batch = false): string | undefined {
  if (provider === 'mock') return '$0 · mock';
  return usdMicros === null ? undefined : `${batch ? 'up to ' : ''}${usd(usdMicros)}`;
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

export const pad2 = (n: number) => String(n).padStart(2, '0');
export const seconds = (s: number) => `${s.toFixed(1)} s`;
/** m:ss for elapsed job time. */
export const clock = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
};
/** `0:14.2` for player timecodes. */
export const timecode = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

// chips need a color; the bible stores wardrobe as words, so cast members take the look palette's swatches in bible order
const chipColors = ['#7a2e2a', '#34383e', '#c8b48a', '#4f5d4a', '#5b4a6b'];

export type CastChip = { slug: string; name: string; initials: string; color: string };
export const castChips = (bible: BibleInput): CastChip[] => bible.characters.map((c, index) => ({
  slug: c.slug, name: c.name, color: chipColors[index % chipColors.length],
  initials: c.name.split(/\s+/).map((word) => word[0]).join('').slice(0, 2).toUpperCase(),
}));
/** `L3 study, night`: locations are numbered in bible order. */
export const locationLabel = (bible: BibleInput, slug: string) => {
  const index = bible.locations.findIndex((l) => l.slug === slug);
  return index < 0 ? null : `L${index + 1} ${bible.locations[index].name}`;
};

export const modelLabel = (model: string | null) => model === null ? '—' : ({
  'fal-ai/wan/v2.7/image-to-video': 'wan 2.7 i2v',
  'blackforestlabs/flux-3/klein/edit-image': 'flux-3 klein',
  'blackforestlabs/flux-3/klein/text-to-image': 'flux-3 klein',
  'openai/gpt-oss-20b': 'gpt-oss-20b',
  'mock/ffmpeg-push': 'mock push-in',
  'mock/keyframe': 'mock card',
  ffmpeg: 'ffmpeg',
}[model] ?? model);

/** One cast member of a shot beside the reference the keyframe must match. `issue` names why the compare is not clean. */
export type CastReference = { slug: string; name: string; reference: Asset | null; issue: string | null };

/**
 * The shot's cast in shot order, each with its approved reference. A missing or stale reference, or a keyframe drawn from
 * another reference version (its `metadata.referenceAssetIds`, recorded in cast order), is named rather than hidden.
 */
export function castReferences(castSlugs: string[], keyframe: Asset | null, characters: Character[], assets: Asset[], bible: BibleInput): CastReference[] {
  const used = (keyframe?.metadata as { referenceAssetIds?: unknown } | null)?.referenceAssetIds;
  return castSlugs.map((slug, index) => {
    const character = characters.find((c) => c.slug === slug);
    const name = character?.name ?? bible.characters.find((c) => c.slug === slug)?.name ?? slug;
    const reference = assets.find((a) => a.id === character?.approvedAssetId) ?? null;
    const drawnFrom = Array.isArray(used) ? assets.find((a) => a.id === used[index]) : undefined;
    const issue = !reference ? 'No approved reference'
      : character!.staleAt !== null || reference.staleAt !== null ? `Reference v${reference.version} is stale`
      : Array.isArray(used) && used[index] !== reference.id ? `Keyframe drew from ${drawnFrom ? `v${drawnFrom.version}` : 'another version'}`
      : null;
    return { slug, name, reference, issue };
  });
}
