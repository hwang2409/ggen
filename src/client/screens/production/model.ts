import type { Asset, BibleInput, ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { isActive, type BoardShot, type Job, type JobItem, type Production } from '../../data/production';
import { spendLevel, usd } from '../../ui/SpendMeter';

/** One shot with everything the card and inspector read, newest versions first. */
export type ShotView = {
  shot: BoardShot;
  keyframes: Asset[];
  clips: Asset[];
  /** The approved keyframe, else the newest one awaiting review. */
  keyframe: Asset | null;
  keyframeApproved: boolean;
  clip: Asset | null;
  /** The shot's item in a running job. `position` counts within that job. */
  active: { job: Job; item: JobItem; position: number } | null;
  /** The newest job that touched this shot failed on it, and nothing has run since. */
  failure: { job: Job; item: JobItem } | null;
  stale: boolean;
};

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);

export function shotViews(production: Production): ShotView[] {
  const jobs = production.jobs.filter((job) => job.type !== 'assemble').sort(newestFirst);
  return production.shots.map((shot) => {
    const versions = (kind: Asset['kind']) => production.assets.filter((a) => a.shotId === shot.id && a.kind === kind).sort((a, b) => b.version - a.version);
    const keyframes = versions('keyframe');
    const clips = versions('clip');
    const latest = jobs.find((job) => job.items.some((item) => item.shotId === shot.id));
    const index = latest?.items.findIndex((item) => item.shotId === shot.id) ?? -1;
    const item = latest?.items[index];
    return {
      shot,
      keyframes,
      clips,
      keyframe: keyframes.find((a) => a.id === shot.approvedKeyframeAssetId) ?? keyframes[0] ?? null,
      keyframeApproved: shot.approvedKeyframeAssetId !== null,
      clip: clips.find((a) => a.id === shot.approvedClipAssetId) ?? null,
      active: latest && item && isActive(latest) && item.status !== 'complete' && item.status !== 'failed' ? { job: latest, item, position: index + 1 } : null,
      failure: latest && item?.status === 'failed' ? { job: latest, item } : null,
      stale: shot.staleAt !== null,
    };
  });
}

/** Why a paid action is off, or null when it may run. Mock work never locks; there is no bypass. */
export function paidLock(spend: SpendSummary, provider: ProviderMode, estimateUsd: number): string | null {
  if (provider === 'mock' || estimateUsd === 0) return null;
  if (spendLevel(spend) === 'stop') return `Planned spend reached: ${usd(spend.settledUsdMicros + spend.reservedUsdMicros)} of ${usd(spend.plannedCapUsdMicros, { whole: true })}. Paid generation is off.`;
  const left = spend.plannedCapUsdMicros - spend.settledUsdMicros - spend.reservedUsdMicros;
  if (estimateUsd > left) return `Needs up to ${usd(estimateUsd)}; ${usd(left)} is left before the planned ${usd(spend.plannedCapUsdMicros, { whole: true })}.`;
  return null;
}

/** Estimate label inside an action: `$0.40`, batches `up to $0.90`, mock `$0 · mock`. */
export function estimateLabel(usdMicros: number, provider: ProviderMode, batch = false): string {
  if (provider === 'mock') return '$0 · mock';
  return `${batch ? 'up to ' : ''}${usd(usdMicros)}`;
}

export type BatchPlan = { type: 'keyframes' | 'clips'; shots: BoardShot[]; usdMicros: number };

/** The bulk actions the board offers: stale keyframes to redo, and clips missing behind an approved keyframe. */
export function batchPlans(views: ShotView[], provider: ProviderMode): { staleKeyframes: BatchPlan; missingClips: BatchPlan } {
  const idle = views.filter((v) => !v.active && !v.failure);
  const plan = (type: BatchPlan['type'], shots: BoardShot[]): BatchPlan => ({ type, shots, usdMicros: 0 });
  void provider; // shortcut: every plan is the $0 stand-in until the estimate route (slice 3b) prices it
  return {
    staleKeyframes: plan('keyframes', idle.filter((v) => v.stale).map((v) => v.shot)),
    missingClips: plan('clips', idle.filter((v) => !v.stale && v.keyframeApproved && !v.clip).map((v) => v.shot)),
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
