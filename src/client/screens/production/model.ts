import { clipCheckOutdated, frameReferenceSlugs, keyframeFixInstruction, referenceSlugs, startKeyframeShowsAction, type Asset, type BibleInput, type Character, type DriftCheck, type EstimateResponse, type ProviderMode, type ShotFrameKind } from '../../../shared';
import { CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors';
import type { SpendSummary } from '../../data/fixtures';
import { paidStop, usd } from '../../ui/SpendMeter';

import type { ShotView } from '../../../shared/progress';

/** Why a paid action is off, or null when it may run. Mock work never locks; there is no bypass. `null`: not priced yet. */
export function paidLock(spend: SpendSummary, provider: ProviderMode, estimateUsd: number | null): string | null {
  if (provider === 'mock' || estimateUsd === 0) return null;
  const stop = paidStop(spend);
  if (stop) return stop;
  if (estimateUsd === null) return null;
  const left = spend.plannedCapUsdMicros - spend.settledUsdMicros - spend.reservedUsdMicros;
  if (estimateUsd > left) return `Needs up to ${usd(estimateUsd)}; ${usd(left)} is left before the planned ${usd(spend.plannedCapUsdMicros, { whole: true })}.`;
  return null;
}

/**
 * Estimate label inside an action, from the server's estimates (a batch passes one per request): `$0.40`, batches `up to $0.90`,
 * the free local preview `$0 · free`; nothing until the estimates answer. A blocked estimate priced no call, so a paid action
 * it holds shows no price (its lock says why): its zero reserve is not a price, and `$0.00` would read as free.
 */
export function estimateLabel(estimates: EstimateResponse | readonly EstimateResponse[] | null | undefined, provider: ProviderMode, batch = false): string | undefined {
  if (provider === 'mock') return '$0 · free';
  if (!estimates) return undefined;
  const all = [estimates].flat();
  if (all.some((e) => e.blockedReason)) return undefined;
  return `${batch ? 'up to ' : ''}${usd(all.reduce((sum, e) => sum + e.maxReservationUsdMicros, 0))}`;
}

/** The newest version of one asset kind in the project (the episode, its subtitles), or null. */
export const newest = (assets: Asset[], kind: Asset['kind']) => assets.filter((a) => a.kind === kind).sort((a, b) => b.version - a.version)[0] ?? null;

/** A shot asset kind in the words the board uses: `end_keyframe` is the shot's end frame. */
export const assetNoun = (kind: Asset['kind']) => (kind === 'end_keyframe' ? 'end frame' : kind);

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

export type CastChip = { slug: string; name: string; initials: string; color?: string };
export const castChips = (bible: BibleInput): CastChip[] => [...bible.characters, ...(bible.props ?? [])].map((c, index) => ({
  slug: c.slug, name: c.name, color: index < bible.characters.length ? chipColors[index % chipColors.length] : undefined,
  initials: c.name.split(/\s+/).map((word) => word[0]).join('').slice(0, 2).toUpperCase(),
}));
/** The continuity note most shots repeat word for word (more than half of them): the board says it once, not on every card. */
export function sharedNote(shots: { content: { continuityNotes: string } }[]): string | null {
  const counts = new Map<string, number>();
  for (const { content } of shots) counts.set(content.continuityNotes, (counts.get(content.continuityNotes) ?? 0) + 1);
  const [note, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  return note && count * 2 > shots.length ? note : null;
}

/** "Every shot:", or "Every shot but 06:" naming the shots whose continuity differs from the shared note. */
export function continuityLabel(shots: { ordinal: number; content: { continuityNotes: string } }[], note: string): string {
  const others = shots.filter(({ content }) => content.continuityNotes !== note).map(({ ordinal }) => pad2(ordinal));
  return others.length === 0 ? 'Every shot:' : `Every shot but ${others.length > 1 ? `${others.slice(0, -1).join(', ')} and ${others.at(-1)}` : others[0]}:`;
}

/** `L3 study, night`: locations are numbered in bible order. */
export const locationLabel = (bible: BibleInput, slug: string) => {
  const index = bible.locations.findIndex((l) => l.slug === slug);
  return index < 0 ? null : `L${index + 1} ${bible.locations[index].name}`;
};

export const modelLabel = (model: string | null) => model === null ? '—' : ({
  'fal-ai/wan/v2.7/image-to-video': 'wan 2.7 i2v',
  'minimax/h3-max-turbo/image-to-video': 'h3 max turbo i2v',
  'fal-ai/bytedance/seedream/v4.5/edit': 'seedream 4.5 edit',
  'fal-ai/bytedance/seedream/v4.5/text-to-image': 'seedream 4.5',
  'blackforestlabs/flux-3/klein/edit-image': 'flux-3 klein',
  'blackforestlabs/flux-3/klein/text-to-image': 'flux-3 klein',
  'google/gemini-3.8-flash': 'gemini 3.8 flash',
  // the free local preview and the local edit: plain words, no tool names
  mock: 'free preview',
  'mock/ffmpeg-push': 'free preview',
  'mock/keyframe': 'free preview',
  ffmpeg: 'local cut',
}[model] ?? model);

/** One reference subject of a shot beside the reference the keyframe must match. `issue` names why the compare is not clean. */
export type CastReference = { slug: string; name: string; reference: Asset | null; issue: string | null };

/**
 * The shot's cast, then the props in frame, each with its approved reference. A missing or stale reference, or a keyframe drawn from
 * another reference version (its `metadata.referenceAssetIds`, recorded in that order), is named rather than hidden.
 */
export function castReferences(shot: Parameters<typeof frameReferenceSlugs>[0], keyframe: Asset | null, characters: Character[], assets: Asset[], bible: BibleInput): CastReference[] {
  const used = (keyframe?.metadata as { referenceAssetIds?: unknown } | null)?.referenceAssetIds;
  // the references the keyframe is drawn from: a prop its state keeps out of frame has none
  return frameReferenceSlugs(shot, bible.props ?? [], 'opening').map((slug, index) => {
    const character = characters.find((c) => c.slug === slug);
    const name = character?.name ?? bible.characters.find((c) => c.slug === slug)?.name ?? bible.props?.find((p) => p.slug === slug)?.name ?? slug;
    const reference = assets.find((a) => a.id === character?.approvedAssetId) ?? null;
    const drawnFrom = Array.isArray(used) ? assets.find((a) => a.id === used[index]) : undefined;
    const issue = !reference ? 'No approved reference'
      : character!.staleAt !== null || reference.staleAt !== null ? `Reference v${reference.version} is stale`
      : Array.isArray(used) && used[index] !== reference.id ? `Keyframe drew from ${drawnFrom ? `v${drawnFrom.version}` : 'another version'}`
      : null;
    return { slug, name, reference, issue };
  });
}

/** The board header's next step: at most one filled primary. */
export type Step = 'retry' | 'cast' | 'keyframes' | 'clips' | 'review' | 'captions' | 'assemble' | 'watch';
type Noun = 'keyframe' | 'clip';
export type StepInput = {
  inspecting: boolean;
  /** The mock contact sheet is in review mode: its bar's Approve is the one primary. */
  reviewing: boolean;
  retry: boolean;
  castBlocked: boolean;
  /** Shots each bulk generate would start (`batchPlans`); `paidLocked`: the spend stop holds paid starts. */
  toDraw: number;
  toAnimate: number;
  paidLocked: boolean;
  /** Per kind: a shot job of that kind is still queued or running. */
  generating: Record<Noun, boolean>;
  /** Per kind: mock versions ready for review on the contact sheet. */
  ready: Record<Noun, number>;
  /** Shots without a current approved clip: the ones the assemble route refuses (409). */
  uncut: number;
  captionReady: boolean;
  /** The newest assembled edit: its version, and whether nothing changed since it was cut (the server stales it on any change). */
  episode: { version: number; current: boolean } | null;
};

/**
 * What the board offers now, from current data only. `review`: the kinds the contact sheet may review now; a kind waits until
 * no job of that kind runs, so a half-finished batch is never offered as done; assembly waits until every shot has a current approved clip.
 * A current edit is watched, not cut again: its rebuild waits until something changes.
 */
export function nextStep(s: StepInput): { primary: Step | null; review: Noun[]; assembleWait: string | null } {
  const review = (['keyframe', 'clip'] as const).filter((noun) => s.ready[noun] > 0 && !s.generating[noun]);
  const idle = !s.generating.keyframe && !s.generating.clip;
  const primary = s.inspecting || s.reviewing ? null
    : s.retry ? 'retry'
    : s.castBlocked ? 'cast'
    : s.toDraw > 0 && !s.paidLocked && idle ? 'keyframes'
    : s.toAnimate > 0 && !s.paidLocked && idle ? 'clips'
    : s.uncut > 0 ? (review.length > 0 ? 'review' : null)
    : s.episode?.current ? 'watch'
    : s.captionReady ? 'assemble' : 'captions';
  const assembleWait = s.uncut > 0 ? `${s.uncut} ${s.uncut === 1 ? 'clip' : 'clips'} to go`
    : s.episode?.current ? 'up to date' : null;
  return { primary, review, assembleWait };
}

/**
 * Why `shot` may not start a new `kind` now: the server runs one job per kind per project (src/server/pipeline/orchestrator.ts), so while a
 * keyframe (or clip) job is queued or running, the next one waits for it. The reason names the shots in that job and, for keyframes, the
 * cast or prop reference they share. From current data only, so a refresh keeps the lock while the job runs; the server still refuses (409).
 */
export function jobLock(views: ShotView[], shot: ShotView['shot'], kind: 'keyframe' | 'end_keyframe' | 'clip', cast: { slug: string; name: string }[]): string | null {
  const busy = views.filter((v) => v.active?.job.type === kind);
  if (busy.length === 0) return null;
  const names = busy.map((v) => pad2(v.shot.ordinal));
  const who = names.length === 1 ? `shot ${names[0]} is`
    : names.length <= 3 ? `shots ${names.slice(0, -1).join(', ')} and ${names.at(-1)} are`
    : `the ${names.length} ${assetNoun(kind)}s in progress are`;
  const mine = new Set(referenceSlugs(shot.content));
  const shared = kind === 'keyframe' ? [...new Set(busy.filter((v) => v.shot.id !== shot.id).flatMap((v) => referenceSlugs(v.shot.content)))].filter((slug) => mine.has(slug)) : [];
  const owners = shared.map((slug) => `${cast.find((c) => c.slug === slug)?.name ?? slug}'s`);
  const why = owners.length === 0 ? `one ${assetNoun(kind)} job runs at a time`
    : `they share ${owners.length === 1 ? `${owners[0]} reference` : `${owners.slice(0, -1).join(', ')} and ${owners.at(-1)} references`}`;
  return `New ${assetNoun(kind)} opens again when ${who} done (${why}).`;
}

/**
 * The asset of `kind` the shot shows now, and its check; null when there is none or it is stale. `outdated`: a clip check
 * judged against an end position, later shots, or cast references the shot no longer has, whose verdict is not shown as current.
 */
export function currentCheck(view: ShotView, kind: ShotFrameKind): ShownCheck | null {
  if (view.stale) return null;
  // the clip shown is the one under review, else the approved one, as the inspector's player picks; an end frame shows only
  // while the shot has an end position
  const asset = kind === 'keyframe' ? view.keyframe : kind === 'end_keyframe' ? (view.shot.content.endState ? view.endKeyframe : null) : view.pendingClip ?? view.clip;
  if (!asset || asset.staleAt !== null) return null;
  if (asset === view.clip && !view.pendingClip && !view.clipCurrent) return null;
  return { asset, check: asset.driftCheck, outdated: kind === 'clip' && clipCheckOutdated(asset.driftCheck, { shot: view.shot.content, later: view.later, castReferenceIds: view.castReferenceIds }) };
}
export type ShownCheck = { asset: Asset; check: DriftCheck | null; outdated: boolean };

/** Keep stale versions in history without offering them for approval. A clip or end frame is offered only while it was made from the approved start keyframe. */
export function canUseVersion(asset: Asset, view: ShotView) {
  if (asset.staleAt !== null) return false;
  if (asset.kind === 'keyframe') return true;
  const source = (asset.metadata as { sourceAssetId?: unknown } | null)?.sourceAssetId;
  return source === undefined || view.keyframes.some((keyframe) => keyframe.id === source && keyframe.id === view.shot.approvedKeyframeAssetId && keyframe.staleAt === null);
}

/**
 * Why the clip waits while the approved end frame is stale, and the step that frees it. The server refuses such a clip (`validateClipGate`)
 * rather than silently animating a plain one; clearing the end position also frees it.
 */
function endFrameWait(view: ShotView): string | null {
  const stale = view.endFrameStale;
  if (!stale) return null;
  const review = view.endKeyframe && !view.endKeyframeApproved && canUseVersion(view.endKeyframe, view) ? view.endKeyframe : null;
  // a redraw is the shot's next end frame version
  const step = review ? `approve end frame v${review.version}` : `redraw the end frame, then approve end frame v${(view.endKeyframes[0]?.version ?? 0) + 1}`;
  return `The clip waits for a current end frame: end frame v${stale.version} is stale. To animate, ${step}.`;
}

/** The server's refusal of a priced action, else the spend lock of its price. */
const estimateLock = (estimate: EstimateResponse | null, spend: SpendSummary, provider: ProviderMode) =>
  estimate?.blockedReason ?? paidLock(spend, provider, estimate?.maxReservationUsdMicros ?? null);

/** Per frame kind, why a new one waits on the running job of that kind (`jobLock`). */
export type FrameWaits = Record<ShotFrameKind, string | null>;
/** Per frame kind, the open shot's priced generate as the estimate route answered it; null until it answers. */
export type FrameEstimates = Record<ShotFrameKind, EstimateResponse | null>;

/** One frame kind of the open shot: what its next generate costs and what holds it, and the steps its check panel offers. */
export type FrameStep = {
  /** The priced generate; null until the estimate answers, or while the kind cannot run yet (a clip or end frame before the start keyframe is approved). */
  estimate: EstimateResponse | null;
  /** Why the generate may not run: the server's refusal, else the spend lock; null when it may. */
  lock: string | null;
  /** The check panel's own generate ("Redraw keyframe", "New clip", "Redraw end frame"), at the same price and under the same locks; null when it cannot run here. */
  redraw: { label: string; estimate: string | undefined; disabled: boolean } | null;
  /** The shown asset of this kind and its check (`currentCheck`). */
  check: ShownCheck | null;
  /** "Fix with edit" of the checked keyframe or end frame, with the instruction written from the findings; null on a clip or before a finished check. */
  fix: { assetId: string; prefill: string; disabled: boolean } | null;
  /** The one asset the server checks on demand: the approved one, else the newest current one. A keyframe is checked only when it is made. */
  checkable: Asset | null;
  /** The on-demand check may run now on the shown asset: unchecked, failed, or (a clip) outdated, and no check job of it runs. */
  recheckable: boolean;
};

export type FrameInput = {
  view: ShotView;
  estimates: FrameEstimates;
  spend: SpendSummary;
  provider: ProviderMode;
  waits: FrameWaits;
  /** A check job item of the clip or the end frame of this shot is queued or running. */
  checking: { clip: boolean; end_keyframe: boolean };
  /** The cast and prop names the fix instruction uses. */
  bible: BibleInput;
};

const REDRAW_LABEL: Record<ShotFrameKind, string> = { keyframe: 'Redraw keyframe', clip: 'New clip', end_keyframe: 'Redraw end frame' };

/**
 * The inspector's steps per frame kind, from current data only. Each generate runs one job per shot at a time: a shot in a
 * running job, or a kind whose job of another shot runs (`waits`), holds it. A clip also waits on a stale approved end frame.
 */
export function frameSteps({ view, estimates, spend, provider, waits, checking, bible }: FrameInput): Record<ShotFrameKind, FrameStep> {
  const { shot, active } = view;
  const animatable = view.keyframeApproved;
  // the end frame is priced on its own: it needs an end position and an approved start keyframe
  const priced: FrameEstimates = {
    keyframe: estimates.keyframe,
    clip: animatable ? estimates.clip : null,
    end_keyframe: shot.content.endState && animatable ? estimates.end_keyframe : null,
  };
  const endWait = animatable && !active ? endFrameWait(view) : null;
  const held = (kind: ShotFrameKind) => Boolean(active) || Boolean(waits[kind]);
  const step = (kind: ShotFrameKind, checkable: Asset | null): FrameStep => {
    const estimate = priced[kind];
    const lock = estimateLock(estimate, spend, provider);
    const check = currentCheck(view, kind);
    const done = kind !== 'clip' && check?.check?.state === 'done' ? check : null;
    // a keyframe redraw and (once the start keyframe is approved) a new clip show while their estimate answers; an end frame redraw only once priced
    const offered = kind === 'keyframe' || (kind === 'clip' ? animatable : estimate !== null);
    const redraw = offered ? {
      label: REDRAW_LABEL[kind], estimate: estimateLabel(estimate, provider),
      disabled: held(kind) || !estimate || Boolean(lock) || (kind === 'clip' && Boolean(endWait)),
    } : null;
    return {
      estimate, lock, redraw, check, checkable,
      fix: done && {
        assetId: done.asset.id, disabled: held(kind),
        prefill: keyframeFixInstruction(done.check!.findings ?? [], shot.content, bible.characters, bible.props ?? [], kind === 'end_keyframe' ? 'closing' : 'opening'),
      },
      // an end frame drawn before end frames were checked has none: it is checked on demand
      recheckable: kind !== 'keyframe' && !active && !checking[kind] && check !== null && check.asset === checkable
        && (check.check === null || check.check.state === 'failed' || check.outdated),
    };
  };
  const current = (assets: Asset[], approved: Asset | null | undefined) => (approved && approved.staleAt === null ? approved : assets.find((a) => a.staleAt === null) ?? null);
  return {
    keyframe: step('keyframe', null),
    clip: step('clip', current(view.clips, view.clip)),
    end_keyframe: step('end_keyframe', current(view.endKeyframes, view.endKeyframes.find((a) => a.id === shot.approvedEndKeyframeAssetId))),
  };
}

/** The inspector footer: the shot's next paid step, what holds it, and the lock lines that say why. */
export type PrimaryStep = {
  /** The priced next generate, the clip once the start keyframe is approved, else the keyframe. */
  estimate: EstimateResponse | null;
  /** What holds it beside the end frame wait: the server's refusal or a spend lock (a spend lock only, while the end frame holds the clip). */
  lock: string | null;
  /** The one reason the primary action names: the end frame wait, else its lock, else the running job it waits on. */
  reason: string | null;
  /** The footer's lock lines, in order. */
  lines: string[];
  /** The clip waits for a current end frame (the approved one is stale), and the step that frees it. */
  endWait: string | null;
  /** The shown failure is of the end frame: it holds only the end frame, so the start keyframe and clip steps stay as they are. */
  endFailed: boolean;
  /** The provider's content check rejected the shot's current request (the failure, or the server's refusal of the next one). */
  rejected: 'clip' | 'keyframe' | 'image' | 'end_keyframe' | null;
  /** The next step is to edit the shot: regenerating it unchanged is refused. */
  editFirst: boolean;
  /** The footer opens the ledger instead of offering a new keyframe: a failed call or a lock holds the next paid step. */
  ledger: boolean;
};

export function primaryStep(view: ShotView, steps: Record<ShotFrameKind, FrameStep>, spend: SpendSummary, provider: ProviderMode, waits: FrameWaits): PrimaryStep {
  const { active, failure } = view;
  const animatable = view.keyframeApproved;
  const estimate = animatable ? steps.clip.estimate : steps.keyframe.estimate;
  // a stale approved end frame holds the clip; the server's refusal says the same, so only a spend stop is a lock beside it
  const endWait = animatable && !active ? endFrameWait(view) : null;
  const maxUsdMicros = estimate?.maxReservationUsdMicros ?? null;
  const lock = endWait ? paidLock(spend, provider, maxUsdMicros) : estimateLock(estimate, spend, provider);
  const error = failure?.item.error ?? null;
  const failedType = failure?.job.type;
  const endFailed = failedType === 'end_keyframe';
  const rejectedNow = Boolean(lock?.startsWith(CONTENT_REJECTION_TITLE));
  const contentRejected = rejectedNow || (!endFailed && Boolean(error?.contentRejected));
  // the footer's next step is the clip once the start keyframe is approved; a rejected request of the other kind does not hold it
  const otherKind = animatable ? 'keyframe' : 'clip';
  const lines = active ? [endWait] : [waits.keyframe, animatable ? waits.clip : null, endWait];
  return {
    estimate, lock, endFailed, endWait,
    rejected: rejectionKind(view, rejectedNow),
    reason: endWait ?? lock ?? (animatable ? waits.clip : waits.keyframe),
    lines: [contentRejected ? null : lock, ...lines].filter((text): text is string => Boolean(text)),
    editFirst: contentRejected && failedType !== otherKind,
    ledger: Boolean(lock) || (Boolean(error) && !endFailed),
  };
}

/** Which request the provider's content check rejected: the shown failure's, else the refused next step's (`rejectedNow`); null when neither was. */
function rejectionKind({ shot, failure, keyframeApproved }: ShotView, rejectedNow: boolean): PrimaryStep['rejected'] {
  if (!rejectedNow && !failure?.item.error?.contentRejected) return null;
  const failedType = failure?.job.type;
  if (failedType === 'end_keyframe') return 'end_keyframe';
  if (failedType === 'clip' || (!failure && keyframeApproved)) return 'clip';
  return startKeyframeShowsAction(shot.content) ? 'keyframe' : 'image';
}
