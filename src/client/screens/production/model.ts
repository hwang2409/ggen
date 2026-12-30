import { referenceSlugs, type Asset, type BibleInput, type Character, type ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { paidStop, usd } from '../../ui/SpendMeter';

export { batchPlans, shotViews } from '../../../shared/progress';
export type { BatchPlan, ShotView } from '../../../shared/progress';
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

/** Estimate label inside an action: `$0.40`, batches `up to $0.90`, the free local preview `$0 · free`; nothing until the estimate answers. */
export function estimateLabel(usdMicros: number | null, provider: ProviderMode, batch = false): string | undefined {
  if (provider === 'mock') return '$0 · free';
  return usdMicros === null ? undefined : `${batch ? 'up to ' : ''}${usd(usdMicros)}`;
}

/** The newest version of one asset kind in the project (the episode, its subtitles), or null. */
export const newest = (assets: Asset[], kind: Asset['kind']) => assets.filter((a) => a.kind === kind).sort((a, b) => b.version - a.version)[0] ?? null;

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
 * The shot's cast, then props, each with its approved reference. A missing or stale reference, or a keyframe drawn from
 * another reference version (its `metadata.referenceAssetIds`, recorded in that order), is named rather than hidden.
 */
export function castReferences(shot: Parameters<typeof referenceSlugs>[0], keyframe: Asset | null, characters: Character[], assets: Asset[], bible: BibleInput): CastReference[] {
  const used = (keyframe?.metadata as { referenceAssetIds?: unknown } | null)?.referenceAssetIds;
  return referenceSlugs(shot).map((slug, index) => {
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
export type Step = 'retry' | 'cast' | 'keyframes' | 'clips' | 'review' | 'captions' | 'assemble' | 'watch' | 'story';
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
  /** `shotListState`: a waiting draft or a stale list holds the edit until the story page settles it; a stale list also holds new frames. */
  shotList: 'current' | 'draft' | 'stale';
};

/**
 * What the board offers now, from current data only. `review`: the kinds the contact sheet may review now; a kind waits until
 * no job of that kind runs, so a half-finished batch is never offered as done; assembly waits until every shot has a current approved clip.
 * A current edit is watched, not cut again: its rebuild waits until something changes.
 */
export function nextStep(s: StepInput): { primary: Step | null; review: Noun[]; assembleWait: string | null } {
  const review = (['keyframe', 'clip'] as const).filter((noun) => s.ready[noun] > 0 && !s.generating[noun]);
  const idle = !s.generating.keyframe && !s.generating.clip;
  // nothing is made or approved from a stale list (the server refuses): settling it on the story page is the one step
  if (s.shotList === 'stale') return { primary: s.inspecting || s.reviewing ? null : 'story', review: [], assembleWait: 'shot list changed' };
  const step = s.inspecting || s.reviewing ? null
    : s.retry ? 'retry'
    : s.castBlocked ? 'cast'
    : s.toDraw > 0 && !s.paidLocked && idle ? 'keyframes'
    : s.toAnimate > 0 && !s.paidLocked && idle ? 'clips'
    : s.uncut > 0 ? (review.length > 0 ? 'review' : null)
    : s.episode?.current ? 'watch'
    : s.captionReady ? 'assemble' : 'captions';
  // a waiting draft is the next thing to settle once nothing else is left to make
  const primary = s.shotList === 'draft' && (step === 'watch' || step === 'assemble' || step === 'captions') ? 'story' : step;
  const assembleWait = s.uncut > 0 ? `${s.uncut} ${s.uncut === 1 ? 'clip' : 'clips'} to go`
    : s.shotList === 'draft' ? 'draft waiting'
    : s.episode?.current ? 'up to date' : null;
  return { primary, review, assembleWait };
}

/**
 * Why `shot` may not start a new `kind` now: the server runs one job per kind per project (src/server/pipeline/orchestrator.ts), so while a
 * keyframe (or clip) job is queued or running, the next one waits for it. The reason names the shots in that job and, for keyframes, the
 * cast or prop reference they share. From current data only, so a refresh keeps the lock while the job runs; the server still refuses (409).
 */
export function jobLock(views: ShotView[], shot: ShotView['shot'], kind: 'keyframe' | 'clip', cast: { slug: string; name: string }[]): string | null {
  const busy = views.filter((v) => v.active?.job.type === kind);
  if (busy.length === 0) return null;
  const names = busy.map((v) => pad2(v.shot.ordinal));
  const who = names.length === 1 ? `shot ${names[0]} is`
    : names.length <= 3 ? `shots ${names.slice(0, -1).join(', ')} and ${names.at(-1)} are`
    : `the ${names.length} ${kind}s in progress are`;
  const mine = new Set(referenceSlugs(shot.content));
  const shared = kind === 'keyframe' ? [...new Set(busy.filter((v) => v.shot.id !== shot.id).flatMap((v) => referenceSlugs(v.shot.content)))].filter((slug) => mine.has(slug)) : [];
  const owners = shared.map((slug) => `${cast.find((c) => c.slug === slug)?.name ?? slug}'s`);
  const why = owners.length === 0 ? `one ${kind} job runs at a time`
    : `they share ${owners.length === 1 ? `${owners[0]} reference` : `${owners.slice(0, -1).join(', ')} and ${owners.at(-1)} references`}`;
  return `New ${kind} opens again when ${who} done (${why}).`;
}

/**
 * A refused assembly in plain words, never a status code: shots without a current clip by their padded numbers (the route's 409),
 * another rebuild running, no line to burn in, or video tools missing. `shots` are the ones a missing-clip refusal names.
 */
export function assemblyFailure(failure: { message: string; status?: number; code?: string }, views: ShotView[]): { title: string; detail: string; shots: ShotView[] } {
  const code = failure.code ?? '';
  if (failure.status === 409 && code.startsWith('missing approved clips')) {
    const shots = views.filter((v) => !v.clipCurrent);
    const names = shots.map((v) => pad2(v.shot.ordinal));
    const list = names.length > 4 ? `${names.length} shots` : `${names.length === 1 ? 'Shot' : 'Shots'} ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}`;
    return shots.length === 0
      ? { title: 'The edit was not rebuilt: a clip changed meanwhile.', detail: 'Nothing changed. Reload the page to see which shot needs a clip.', shots }
      : { title: `${list} ${shots.length === 1 ? 'has' : 'have'} no current clip, so the edit was not rebuilt.`, detail: 'Nothing changed. Give each a clip in production, then rebuild.', shots };
  }
  if (failure.status === 409 && code.startsWith('another assembly')) return { title: 'Another rebuild is still running.', detail: 'Nothing changed. Wait for it to finish, then rebuild.', shots: [] };
  if (failure.status === 409 && code.startsWith('assembly requires')) return { title: 'No shot has a line to burn in.', detail: 'Nothing changed. Write captions, or rebuild without subtitles.', shots: [] };
  if (failure.status === 503) return { title: 'This computer cannot cut video right now.', detail: 'Nothing changed. The video tools (ffmpeg) did not start; restart the app, then rebuild.', shots: [] };
  return { title: 'The edit was not rebuilt.', detail: failure.status === undefined ? `${failure.message.replace(/\.$/, '')}. Nothing changed.` : 'The local server refused it. Nothing changed; reload the page and try again.', shots: [] };
}
