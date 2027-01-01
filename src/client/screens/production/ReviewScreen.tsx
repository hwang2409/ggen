import { handoffUrl } from '../../data/api';
import { clock } from '../../ui/clock';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { clipCheckOutdated, hasReadableCaption, hookLineOffScreen, hookWindow, onScreenCaption, READING_CHARS_PER_SECOND_MAX, type Asset, type EpisodeSummary, type HandoffStatusResponse, type Project, type SubtitleMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { assetUrl, type Production, type ProductionApi, type SpendEntry } from '../../data/production';
import { isActive } from '../../../shared/progress';
import { Link, stagePath, useStagePath } from '../../route';
import { useHoldShortcuts, useShortcuts } from '../../shortcuts';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { AlertIcon, ArrowRightIcon, CheckIcon, ChevronDownIcon, CrossIcon, DownloadIcon, PauseIcon, PlayIcon, RefreshIcon, SpeakerIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { usd } from '../../ui/SpendMeter';
import { projectTitle } from '../../../shared/progress';
import { modelLabel, newest, pad2, seconds, timecode } from './model';
import { shotViews, type ShotView } from '../../../shared/progress';
import { clipHistory, shotTag } from './ShotCard';
import { subtitleMax } from '../workshop/validate';
import { useProduction } from './useProduction';
import { useWrites, type WriteFailure } from './useWrites';

type Props = { project: Project; selection: EpisodeSummary; nextEpisode: ReactNode; api: ProductionApi; spend: SpendSummary | null; onSpend: (spend: SpendSummary) => void };

const assetSubtitleMode = (asset: Asset): SubtitleMode | null => {
  const mode = (asset.metadata as { subtitleMode?: unknown } | null)?.subtitleMode;
  return mode === 'none' || mode === 'required' ? mode : null;
};

/** Episode review: watch the assembled 9:16 cut, see what each shot cost, and jump back to any shot. */
export function ReviewScreen({ project, selection, nextEpisode, api, spend, onSpend }: Props) {
  const href = useStagePath(project.id);
  const { load, reload, retry } = useProduction(api, spend, onSpend);
  const writes = useWrites(reload);
  // the route returns the running assembly when one exists; the owner's key stops a double click before it
  const rebuild = (subtitleMode: SubtitleMode) => {
    void writes.run('assemble', () => api.assemble(subtitleMode), () => 'Rebuild started');
  };
  const rebuilding = writes.isPending('assemble');
  // the server owns the export rule: ask it on every load (a finished rebuild is one), keep the last answer meanwhile
  const [handoff, setHandoff] = useState<HandoffStatusResponse | null>(null);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const loaded = load.status === 'ready' ? load.data : null;
  useEffect(() => {
    if (!loaded) return;
    let live = true;
    api.handoffStatus().then(
      (status) => { if (live) { setHandoff(status); setHandoffFailed(false); } },
      () => { if (live) { setHandoff(null); setHandoffFailed(true); } },
    );
    return () => { live = false; };
  }, [api, loaded]);

  useHoldShortcuts(load.status === 'loading' ? stagePath(project.id, 'review') : null);
  if (load.status === 'loading') return <main className="review-empty"><p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading the episode…</p></main>;
  if (load.status === 'error') {
    return (
      <main className="review-empty">
        <div className="banner err" role="alert">
          <CrossIcon className="i size-[18px] text-red-text" />
          <div className="flex-1 flex flex-col gap-0.5"><span className="what">The episode did not load.</span><span className="text-13 text-fg-2">{load.message}. Nothing was charged.</span></div>
          <Button size="sm" onClick={retry}>Try again</Button>
        </div>
      </main>
    );
  }

  const data = load.data;
  const episode = newest(data.assets, 'episode');
  const assembling = data.jobs.find((j) => j.type === 'assemble' && isActive(j));
  const views = shotViews(data);
  if (!episode) {
    const withClip = views.filter((v) => v.clip).length;
    return (
      <main className="review-empty">
        <EmptyState title={assembling ? 'Assembling the episode' : 'No episode yet'}>
          <p className="text-fg-2 max-w-[520px] -mt-4 num">
            {assembling ? `The approved clips are being cut together on this computer${assembling.subtitleMode === 'none' ? ' without subtitles' : ' and burning in subtitles'}. This takes a few seconds and costs $0.`
              : `Assembly cuts the approved clips into one 9:16 MP4 with subtitles. ${withClip} of ${views.length} shots have a clip.`}
          </p>
          {!assembling && handoff?.available === false && <p role="status" className="text-fg-3">Handoff unavailable: {handoff.reason.replace(/\.$/, '')}.</p>}
          {assembling ? <StatusMarker tone="generating">assembling</StatusMarker>
            : <Link href={href('board')} className="btn primary no-underline">Open production<ArrowRightIcon /></Link>}
        </EmptyState>
      </main>
    );
  }
  return <Review project={project} selection={selection} nextEpisode={nextEpisode} data={data} views={views} episode={episode} assemblyMode={assembling?.subtitleMode} handoff={handoff} handoffFailed={handoffFailed} assembling={Boolean(assembling) || rebuilding} captionReady={hasReadableCaption(views.map((view) => view.shot.content))} onRebuild={rebuild} notice={<>{writes.refreshAlert}{writes.failure && <RebuildFailure failure={writes.failure} views={views} project={project} />}</>} />;
}

type ReviewProps = Pick<Props, 'project' | 'selection' | 'nextEpisode'> & { data: Production; views: ShotView[]; episode: Asset; assemblyMode?: SubtitleMode; handoff: HandoffStatusResponse | null; handoffFailed: boolean; assembling: boolean; captionReady: boolean; onRebuild: (subtitleMode: SubtitleMode) => void; notice: ReactNode };

/** A refused rebuild: 409 names the shots without a clip and opens the first; anything else is shown as is. */
function RebuildFailure({ failure, views, project }: { failure: WriteFailure; views: ShotView[]; project: Project }) {
  const href = useStagePath(project.id);
  const noClip = views.filter((v) => !v.clip);
  const missing = failure.status === 409 && noClip.length > 0;
  return (
    <div className="banner err" role="alert">
      <CrossIcon className="i size-[18px] text-red-text" />
      <div className="flex-1 flex flex-col gap-0.5">
        <span className="what num">{missing ? `Shot ${noClip.map((v) => pad2(v.shot.ordinal)).join(', ')} ${noClip.length === 1 ? 'has' : 'have'} no clip, so the edit was not rebuilt.` : 'The edit was not rebuilt.'}</span>
        <span className="text-13 text-fg-2">{missing ? 'Nothing changed. Give it a clip in production, then rebuild.' : `${failure.message.replace(/\.$/, '')}. Nothing changed.`}</span>
      </div>
      {missing && <Link href={href('board', noClip[0].shot.id)} className="btn sm no-underline">Open shot {pad2(noClip[0].shot.ordinal)}</Link>}
    </div>
  );
}

// below 1280 px the player leads and provenance waits behind its summary (production.css)
const narrowQuery = '(max-width: 1279px)';
const subscribeNarrow = (change: () => void) => {
  const query = window.matchMedia?.(narrowQuery);
  query?.addEventListener('change', change);
  return () => query?.removeEventListener('change', change);
};
const isNarrow = () => window.matchMedia?.(narrowQuery).matches ?? false;

// a ruler label ("0:45", "1:30") is under 32 px wide at 12 px; left-anchored labels need 48 px between starts,
// and the last one 64 px before the right-anchored end label, so the two never touch
const tickSteps = [5, 10, 15, 30, 60];
/** The ruler's interval labels in seconds, spaced to fit `pxPerSecond`; none near enough the end to collide with or repeat its label. */
export function rulerTicks(total: number, pxPerSecond: number): number[] {
  const step = tickSteps.find((s) => s * pxPerSecond >= 48) ?? tickSteps.at(-1)!;
  return Array.from({ length: Math.floor(total / step) + 1 }, (_, i) => i * step).filter((t) => t === 0 || (total - t) * pxPerSecond >= 64);
}

/** One delivery check: `ok` true passes, false warns, null is a plain fact. `shots` are the shots a warning names. */
type Check = { label: string; ok: boolean | null; value: string; why?: string; shots: ShotView[]; /** a note's mark; a hollow dot by default */ icon?: ReactNode };
type CheckInput = { episode: Asset; subtitleMode: SubtitleMode | null; views: ShotView[]; cut: ShotView[]; spend: SpendSummary; handoff: HandoffStatusResponse | null; handoffFailed: boolean; playback: boolean | null; sample: boolean; hookLine: string | null };

type SubtitlePolicy = { state: 'unknown' | 'warning' | 'pass'; value: string; reason?: string; shots: ShotView[] };
type DeliveryState = ReturnType<typeof deliveryState>;

function subtitlePolicy({ subtitleMode, subtitleUnknown, subtitleFailure, long, fast, lines, n, line }: {
  subtitleMode: SubtitleMode | null; subtitleUnknown: boolean; subtitleFailure: string | null;
  long: ShotView[]; fast: ShotView[]; lines: ShotView[]; n: (view: ShotView) => string; line: (view: ShotView | undefined) => string | undefined;
}): SubtitlePolicy {
  if (subtitleMode === 'none') return { state: 'warning', value: 'not burned in', reason: 'This cut has no burned-in subtitles. Write captions, then rebuild.', shots: [] };
  if (subtitleMode === null || subtitleUnknown) return { state: 'unknown', value: 'unknown', shots: [] };
  if (subtitleFailure) return { state: 'warning', value: 'not current', reason: `The handoff check could not pair current episode subtitles: ${subtitleFailure}. Rebuild the edit.`, shots: [] };
  // both limits are read on every line, so a line that is short enough but too fast is named even beside a too-long one
  if (long.length || fast.length) return {
    state: 'warning', value: [long.length && `${long.length} of ${lines.length} lines too long`, fast.length && `${fast.length} of ${lines.length} too fast to read`].filter(Boolean).join(' · '),
    reason: [
      ...long.map((v) => `Shot ${n(v)}’s line is ${line(v)!.length} characters; the limit is ${subtitleMax}, two lines at 720 px.`),
      ...fast.map((v) => `Shot ${n(v)}’s line is ${line(v)!.length} characters in ${seconds(v.shot.durationSeconds)}, ${Math.round(line(v)!.length / v.shot.durationSeconds)} a second; keep it at ${READING_CHARS_PER_SECOND_MAX} or less so it can be read.`),
    ].join(' '), shots: [...new Set([...long, ...fast])],
  };
  if (!lines.length) return { state: 'warning', value: 'no lines', reason: 'No shot has a line to subtitle. Write captions, then rebuild.', shots: [] };
  return { state: 'pass', value: `${lines.length} lines · ≤ ${subtitleMax} chars · ≤ ${READING_CHARS_PER_SECOND_MAX} a second`, shots: [] };
}

/** " 1 redo", " 2 retries", " 1 redo, 1 retry": the board's rule, so a clip redone after its source changed is a redo, not a retry. */
const clipNote = (view: ShotView) => {
  const { retries, redos } = clipHistory(view);
  const parts = [redos > 0 && `${redos} ${redos === 1 ? 'redo' : 'redos'}`, retries > 0 && `${retries} ${retries === 1 ? 'retry' : 'retries'}`].filter(Boolean);
  return parts.length ? ` ${parts.join(', ')}` : '';
};

function deliveryState({ episode, subtitleMode, views, cut, spend, handoff, handoffFailed, hookLine }: CheckInput) {
  const hook = views.find((v) => shotTag(v.index, views.length) === 'hook');
  const last = views.find((v) => shotTag(v.index, views.length) === 'cliffhanger') ?? hook;
  const n = (v: ShotView) => pad2(v.shot.ordinal);
  const line = (v: ShotView | undefined) => onScreenCaption(v?.shot.content);
  const fix = (reasons: (string | false)[]) => reasons.filter(Boolean).join(' ');
  const planned = views.reduce((sum, v) => sum + v.shot.durationSeconds, 0);
  const lines = views.filter((v) => line(v));
  const long = lines.filter((v) => line(v)!.length > subtitleMax);
  // a line already too long is named once, as too long
  const fast = lines.filter((v) => !long.includes(v) && line(v)!.length > v.shot.durationSeconds * READING_CHARS_PER_SECOND_MAX);
  const spent = spend.settledUsdMicros + spend.reservedUsdMicros;
  const subtitleFailure = !handoffFailed && handoff?.available === false && handoff.reason === 'episode subtitles are no longer current' ? handoff.reason : null;
  const { width, height } = episode;
  return {
    n, line, fix, hook, last, planned, spent,
    size: width === null || height === null ? null : `${width}×${height}`,
    vertical: width === null || height === null ? null : width * 16 === height * 9,
    mp4: episode.mime === 'video/mp4',
    exact: episode.durationSeconds !== null && Math.abs(episode.durationSeconds - planned) <= 5,
    hookFails: hook ? [cut[0] !== hook && `Shot ${n(hook)} has no clip in the cut, so the hook is not at 0:00.`, hook.shot.durationSeconds > 3 && `Shot ${n(hook)} runs ${seconds(hook.shot.durationSeconds)}; the hook must land within 3 s.`, !line(hook) && `Shot ${n(hook)} has no line to carry the hook.`, ((gone) => Boolean(gone) && `The script’s hook line “${gone}” is no longer on screen: no shot in the first 3 s says it.`)(hookLineOffScreen(hookLine, hookWindow(views.map((v) => v.shot)).onScreen.map((shot) => shot.content)))] : ['There are no shots.'],
    lastFails: last ? [cut.at(-1) !== last && `Shot ${n(last)} has no clip, so the cut does not end on it.`, !line(last) && `Shot ${n(last)} has no line to carry the cliffhanger.`] : ['There are no shots.'],
    subtitle: subtitlePolicy({ subtitleMode, subtitleUnknown: handoffFailed || handoff === null, subtitleFailure, long, fast, lines, n, line }),
    plannedBreach: spent > spend.plannedCapUsdMicros,
    hardBreach: spent > spend.hardCapUsdMicros,
    missing: views.filter((v) => !v.clip),
    staleShots: views.filter((v) => v.clip && (v.stale || v.clip.staleAt !== null)),
    staleCut: episode.staleAt !== null,
  };
}

function captionCheck(state: DeliveryState): Check {
  const { subtitle } = state;
  return { label: 'Subtitles', ok: subtitle.state === 'unknown' ? null : subtitle.state === 'pass', value: subtitle.value, why: subtitle.reason, shots: subtitle.shots };
}

function handoffCheck(handoff: HandoffStatusResponse | null, failed: boolean, sample: boolean): Check {
  if (sample) return { label: 'Handoff', ok: null, value: 'not offered for the sample', shots: [] };
  if (failed || handoff === null) return { label: 'Handoff', ok: null, value: 'unknown', shots: [] };
  if (handoff.available) return { label: 'Handoff', ok: true, value: 'available', shots: [] };
  return { label: 'Handoff', ok: false, value: 'not available', why: handoff.reason, shots: [] };
}

function spendChecks(state: DeliveryState, spend: SpendSummary): Check[] {
  return [
    { label: 'Spend plan', ok: !state.plannedBreach, value: `${usd(state.spent)} of ${usd(spend.plannedCapUsdMicros, { whole: true })} planned`, why: `Settled and reserved spend is ${usd(state.spent)}, over the planned ${usd(spend.plannedCapUsdMicros, { whole: true })}.`, shots: [] },
    { label: 'Spend hard stop', ok: !state.hardBreach, value: `${usd(state.spent)} of ${usd(spend.hardCapUsdMicros, { whole: true })} hard stop`, why: `Settled and reserved spend is ${usd(state.spent)}, over the hard stop of ${usd(spend.hardCapUsdMicros, { whole: true })}.`, shots: [] },
  ];
}

const shotList = (views: ShotView[], n: (v: ShotView) => string) => `${views.length === 1 ? 'shot' : 'shots'} ${views.map(n).join(', ')}`;

/**
 * The model's checks of the clips in the cut: advice, never a block. Keyframe checks stay on the board, since the cut ships
 * clips and a clip check already names a defect that starts in its keyframe. Unchecked clips make this a plain note.
 */
function clipsMatch(views: ShotView[], n: (v: ShotView) => string): Check {
  const label = 'Clips match shots';
  const current = views.filter((v) => v.clip && v.clipCurrent && v.clip.staleAt === null && !v.stale);
  // a check of an end position the shot no longer has counts as unchecked: its verdict is out of date
  const checked = current.filter((v) => v.clip!.driftCheck?.state === 'done' && !clipCheckOutdated(v.clip!.driftCheck, { shot: v.shot.content, later: v.later, castReferenceIds: v.castReferenceIds }));
  const differs = checked.filter((v) => v.clip!.driftCheck!.verdict === 'differs');
  if (differs.length) return { label, ok: false, value: shotList(differs, n), why: `A model says ${differs.length === 1 ? 'this clip differs' : 'these clips differ'} from the shot list. It can be wrong. Watch the ${differs.length === 1 ? 'shot' : 'shots'}, then keep or redo ${differs.length === 1 ? 'it' : 'them'}.`, shots: differs };
  if (current.length === 0) return { label, ok: null, value: 'no clips', shots: [] };
  if (checked.length < current.length) {
    const free = current.every((v) => v.clip!.driftCheck?.state === 'skipped' || (v.clip!.driftCheck === null && v.clip!.provider === 'mock'));
    return { label, ok: null, value: free ? 'free preview · not checked' : `${checked.length} of ${current.length} checked`, shots: [] };
  }
  const review = checked.filter((v) => v.clip!.driftCheck!.verdict === 'review');
  if (review.length) return { label, ok: null, value: `${shotList(review, n)} · check the action`, shots: [] };
  return { label, ok: true, value: `${current.length} of ${current.length} match`, shots: [] };
}

/**
 * What a microdrama delivery needs, read only from stored facts: a 9:16 MP4 as long as the shot list, a hook shot that
 * opens at 0:00 and lands within 3 s, a last shot that carries a line, subtitles inside the caption limit and slow enough
 * to read, current assets,
 * and spend inside the plan. Checklist warnings do not block the individual downloads.
 */
export function deliveryChecks(input: CheckInput): Check[] {
  const state = deliveryState(input);
  const { episode, views, cut, handoff, handoffFailed, playback, sample } = input;
  const { n, fix, hook, last, planned, exact, size, vertical, mp4, hookFails, lastFails, missing, staleShots, staleCut } = state;
  const format = mp4 ? 'MP4' : episode.mime;
  const assetWhy = fix([staleCut && 'The cut is stale: a source changed after it was assembled. Rebuild the edit.', missing.length > 0 && `No approved clip: ${missing.map((v) => `${n(v)} missing`).join(', ')}.`, staleShots.length > 0 && `Changed since the clip: ${staleShots.map((v) => `${n(v)} stale`).join(', ')}.`]);
  return [
    { label: 'Format', ok: mp4 ? vertical : false, value: size === null ? `${format} · dimensions unknown` : `${size} · ${format}`, why: 'Short-video apps take a 9:16 MP4. Rebuild the edit.', shots: [] },
    { label: 'Duration', ok: exact, value: episode.durationSeconds === null ? 'unknown' : seconds(episode.durationSeconds), why: `The cut runs ${episode.durationSeconds === null ? 'an unknown length' : seconds(episode.durationSeconds)}; the shot list adds to ${seconds(planned)}. Rebuild the edit.`, shots: [] },
    { label: 'Hook', ok: !fix(hookFails), value: !hook ? 'none' : cut[0] !== hook ? `shot ${n(hook)} · not in the cut` : `shot ${n(hook)} · 0:00 to ${seconds(hook.shot.durationSeconds)}`, why: fix(hookFails), shots: hook ? [hook] : [] },
    { label: 'Cliffhanger', ok: !fix(lastFails), value: !last ? 'none' : cut.at(-1) !== last ? `shot ${n(last)} · not in the cut` : state.line(last) ? `shot ${n(last)} ends on a line` : `shot ${n(last)} · no line`, why: fix(lastFails), shots: last ? [last] : [] },
    captionCheck(state),
    { label: 'Assets', ok: !assetWhy, value: `${views.length - missing.length - staleShots.length} of ${views.length} clips current`, why: assetWhy, shots: [...missing, ...staleShots] },
    clipsMatch(views, n),
    { label: 'Audio', ok: null, value: 'silent track', shots: [], icon: <SpeakerIcon /> },
    ...spendChecks(state, input.spend),
    handoffCheck(handoff, handoffFailed, sample),
    { label: 'Playback', ok: playback, value: playback === null ? 'checking' : playback ? 'playable' : 'video failed to load', why: playback === false ? 'The episode video reported a load error.' : undefined, shots: [] },
  ];
}

/**
 * The checklist: warnings first, each a full row that says why and opens every shot it names; passes and notes follow as
 * one compact line, their values kept for screen readers and on hover. A mark and a word per check, never color alone.
 */
function DeliveryChecks({ checks, project }: { checks: Check[]; project: Project }) {
  const href = useStagePath(project.id);
  const warnings = checks.filter((c) => c.ok === false);
  const rest = checks.filter((c) => c.ok !== false);
  return (
    <div className="checks">
      <h2 className="text-14 font-medium">Delivery checks<span className="text-12 font-normal text-fg-3 num">{warnings.length ? `${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}` : `All ${checks.filter((c) => c.ok).length} pass`}</span></h2>
      <ul aria-label="Delivery checks">
        {[...warnings, ...rest].map((c) => (
          <li key={c.label} data-state={c.ok === null ? 'note' : c.ok ? 'pass' : 'warn'} title={c.ok === false ? undefined : c.value}>
            <span className="sr-only">{c.ok === null ? 'Note' : c.ok ? 'Pass' : 'Warning'}: </span>
            <span className="mark" aria-hidden="true">{c.ok === null ? c.icon ?? <span className="dot" /> : c.ok ? <CheckIcon /> : <AlertIcon />}</span>
            <span className="name">{c.label}</span>{' '}
            <span className="value num">{c.value}</span>
            {c.ok === false && (
              <div className="why">
                <p className="text-12 text-fg-2 num">{c.why}</p>
                {c.shots.map((v) => <Link key={v.shot.id} href={href('board', v.shot.id)} className="btn text sm no-underline">Open shot {pad2(v.shot.ordinal)}<ArrowRightIcon /></Link>)}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Review({ project, selection, nextEpisode, data, views, episode, assemblyMode, handoff, handoffFailed, assembling, captionReady, onRebuild, notice }: ReviewProps) {
  const href = useStagePath(project.id);
  // the cut holds the shots that had a clip; their order and durations place every segment
  const cut = views.filter((v) => v.clip);
  const starts = cut.reduce<number[]>((acc, v, i) => [...acc, i === 0 ? 0 : acc[i - 1] + cut[i - 1].shot.durationSeconds], []);
  const total = cut.reduce((sum, v) => sum + v.shot.durationSeconds, 0);
  const storedSubtitleMode = assetSubtitleMode(episode);
  const subtitleMode = storedSubtitleMode ?? 'required';
  const subtitles = newest(data.assets, 'subtitle');
  const stale = episode.staleAt !== null; // the server marks the cut stale when an approved clip changes

  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [playback, setPlayback] = useState<boolean | null>(null);
  useLayoutEffect(() => { setPlayback(null); }, [episode.id]);
  const [time, setTime] = useState(0);
  // provenance follows the breakpoint (open beside the player when wide) until the user opens or folds it
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow);
  const [chosenOpen, setChosenOpen] = useState<boolean | null>(null);
  const provenanceOpen = chosenOpen ?? !narrow;
  const current = Math.max(0, starts.filter((start) => start <= time + 1e-6).length - 1);
  const active = cut[current];
  // the ruler spaces its labels by its drawn width (no ResizeObserver in tests: the track minimum stands in);
  // the track fades each edge while shots continue past it, and paging buttons sit beside it
  const ruler = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [rulerWidth, setRulerWidth] = useState(0);
  const [more, setMore] = useState(false);
  const [less, setLess] = useState(false);
  const measure = useCallback(() => {
    const el = scroller.current;
    if (el) {
      setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
      setLess(el.scrollLeft > 1);
    }
    setRulerWidth(ruler.current?.clientWidth ?? 0);
  }, []);
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const el of [scroller.current, ruler.current]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);
  // playback keeps the active shot in the track's view; a scroll the user makes between shots is left alone
  useEffect(() => {
    const el = scroller.current;
    const segment = el?.querySelector('.segment[aria-current]');
    if (!el || !segment) return;
    const [view, box] = [el.getBoundingClientRect(), segment.getBoundingClientRect()];
    const inset = parseFloat(getComputedStyle(el).paddingLeft) || 0;
    if (box.left < view.left + inset || box.right > view.right - inset) el.scrollLeft += box.left - view.left - inset;
  }, [current]);

  // a page of the track at a time, keeping a shot's width of the last page in view
  const page = (direction: 1 | -1) => {
    const el = scroller.current;
    el?.scrollBy({ left: direction * Math.max(44, el.clientWidth - 88) });
  };

  const seek = useCallback((t: number) => {
    const el = video.current;
    if (!el) return;
    el.currentTime = Math.min(Math.max(0, t), total);
    setTime(el.currentTime);
  }, [total]);
  const toggle = useCallback(() => {
    const el = video.current;
    if (!el) return;
    if (el.paused) void el.play(); else el.pause();
  }, []);

  // Space play/pause, ←/→ previous/next shot, J/L ∓1 s; keys pressed while the episode loaded arrive here too
  useShortcuts((key) => {
    const k = key.toLowerCase();
    if (k === ' ') toggle();
    else if (k === 'arrowleft') seek(starts[Math.max(0, time - starts[current] > 0.5 ? current : current - 1)]);
    else if (k === 'arrowright') seek(starts[Math.min(cut.length - 1, current + 1)]);
    else if (k === 'j') seek(time - 1);
    else if (k === 'l') seek(time + 1);
    else return false;
    return true;
  }, stagePath(project.id, 'review'));

  const clipsBy = (provider: string, name: string) => {
    const n = cut.filter((v) => v.clip?.provider === provider).length;
    return n > 0 ? `${n} ${name}` : null;
  };
  const clipSources = [clipsBy('fal', 'paid AI (fal.ai)'), clipsBy('mock', 'free local preview')].filter(Boolean).join(' · ') || 'none';
  // every cost here is the settled ledger of this episode's jobs, the ledger the spend meter sums, so the total always matches it.
  // A shot's clips cost what their calls settled at; the rest of the ledger is grouped by the operation that spent it.
  const spent = (entries: SpendEntry[]) => entries.reduce((sum, e) => sum + e.usdMicros, 0);
  const entriesFor = (ops: readonly string[]) => data.entries.filter((e) => ops.includes(e.operation));
  // the model column names what actually made each row; '—' when nothing did yet
  const models = (names: (string | null)[]) => [...new Set(names.map(modelLabel))].join(', ') || '—';
  const keyframes = views.flatMap((v) => v.keyframes);
  const endFrames = views.flatMap((v) => v.endKeyframes);
  const references = data.assets.filter((a) => a.kind === 'character_ref');
  const writing = entriesFor(['bible', 'script', 'shotList', 'captions', 'neutralAppearance']);
  // a wardrobe call is ledgered under its clip check, but it is its own call: its kind keeps it out of the drift-check count
  const isWardrobe = (e: SpendEntry) => e.kind === 'wardrobeCheck';
  const checks = entriesFor(['keyframeCheck', 'clipCheck']).filter((e) => !isWardrobe(e));
  const wardrobe = data.entries.filter(isWardrobe);
  const named = [
    { label: `${keyframes.length} keyframes`, model: models(keyframes.map((a) => a.model)), usdMicros: spent(entriesFor(['keyframe'])) },
    ...(endFrames.length > 0 ? [{ label: `${endFrames.length} end frames`, model: models(endFrames.map((a) => a.model)), usdMicros: spent(entriesFor(['end_keyframe'])) }] : []),
    { label: `${references.length} references`, model: models(references.map((a) => a.model)), usdMicros: spent(entriesFor(['characterReference'])) },
    { label: 'series guide, script, shots', model: models(writing.map((e) => e.model)), usdMicros: spent(writing) },
    ...(checks.length > 0 ? [{ label: `${checks.length} drift checks`, model: models(checks.map((e) => e.model)), usdMicros: spent(checks) }] : []),
    ...(wardrobe.length > 0 ? [{ label: `${wardrobe.length} wardrobe check${wardrobe.length === 1 ? '' : 's'}`, model: models(wardrobe.map((e) => e.model)), usdMicros: spent(wardrobe) }] : []),
  ];
  const clipCost = (v: ShotView) => v.clips.reduce((sum, a) => sum + a.costUsdMicros, 0);
  const episodeCost = spent(data.entries);
  // a call that left no version (a failed or refused clip) still spent money, so it is still a row
  const other = episodeCost - views.reduce((sum, v) => sum + clipCost(v), 0) - named.reduce((sum, e) => sum + e.usdMicros, 0);
  const extras = other === 0 ? named : [...named, { label: 'other paid calls', model: '—', usdMicros: other }];
  const assembledAt = clock(episode.createdAt);
  const gap = 3;
  // each shot keeps a 44 px target, and every 5 s keeps its label: 64 px per 5 s clears the right-anchored end label too
  const track = Math.ceil(Math.max(44 / Math.min(...cut.map((v) => v.shot.durationSeconds)), 64 / 5) * total + (cut.length - 1) * gap);
  const ticks = rulerTicks(total, (Math.max(rulerWidth, track) - (cut.length - 1) * gap) / total);
  const label = (t: number) => timecode(t).replace(/\.0$/, '');
  const at = (t: number, index: number) => `calc(${(t / total) * 100}% - ${((t / total) * (cut.length - 1) * gap).toFixed(2)}px + ${index * gap}px)`;
  const rebuildingLabel = assemblyMode === 'none' ? 'Rebuilding without subtitles' : 'Rebuilding edit';
  const readOnly = Boolean(project.isSample);

  return (
    <main className="review">
      <header className="review-head">
        <h1 className="serif text-32 font-normal tracking-[-0.01em]">{data.scriptTitle ?? `Episode ${selection.number}`}</h1>
        {/* the crumb shows the logline when it is still the project's name */}
        {projectTitle(project, data.scriptTitle ?? undefined) !== project.logline && <p className="review-logline text-14 text-fg-2">{project.logline}</p>}
        {stale ? <StatusMarker tone="stale">source changed · rebuild to include new clips</StatusMarker>
          : <StatusMarker tone="complete">{`episode ${selection.number} · assembled ${assembledAt} · edit v${episode.version}`}</StatusMarker>}
      </header>

      {/* the strip stays under the player on every width, so its HOOK and CLIFFHANGER bands are on the first screen */}
      <div className="review-stage">
      <section className="review-center" aria-label="Player">
        <div className="player">
          <video ref={video} src={assetUrl(episode)} muted playsInline disableRemotePlayback preload="auto" poster={cut[0]?.keyframe ? assetUrl(cut[0].keyframe) : undefined} aria-label={`${project.title}, episode ${selection.number}`}
            onLoadedData={() => setPlayback(true)} onError={() => setPlayback(false)}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} onClick={toggle} />
        </div>
        <div className="player-controls">
          <Button className="size-11 shrink-0 !px-0" onClick={toggle} aria-label={playing ? 'Pause (Space)' : 'Play (Space)'}>{playing ? <PauseIcon /> : <PlayIcon className="i fill" />}</Button>
          <span className="num text-13"><span className="text-fg" aria-live="off">{timecode(time)}</span><span className="text-fg-3"> / {timecode(total)}</span></span>
          {/* assembly always lays a silent track under the cut: say it is meant, not missing */}
          <span className="silent text-12 text-fg-3 ml-auto"><SpeakerIcon /><span><span>intentionally silent episode</span>{subtitleMode === 'required' && <><span className="sep"> · </span><span>subtitles burned in</span></>}</span></span>
        </div>
      </section>

      <section className="strip" aria-label="Shot strip" style={{ '--track': `${track}px` } as CSSProperties}>
        {active && (
          <div className="strip-head">
            <span className="text-13 num"><span className="text-fg">Shot {pad2(active.shot.ordinal)}</span><span className="text-fg-3"> · {current + 1} of {cut.length}<span className="times"> · {label(starts[current])} to {label(starts[current] + active.shot.durationSeconds)}</span></span></span>
            {!readOnly && <Link href={href('board', active.shot.id)} className="btn text sm no-underline">Open shot {pad2(active.shot.ordinal)} in production<ArrowRightIcon /></Link>}
          </div>
        )}
        <div className="strip-view" data-paged={more || less || undefined}>
          {/* touch and pointer paging beside the track, never over a shot; keyboard users reach every shot by Tab or ← →, which scrolls it into view */}
          {(more || less) && <button type="button" className="strip-page prev" tabIndex={-1} aria-label="Earlier shots" disabled={!less} onClick={() => page(-1)}><ChevronDownIcon /></button>}
          <div ref={scroller} className="strip-track" data-more={more || undefined} data-less={less || undefined} onScroll={measure}>
            <div ref={ruler} className="ruler num" aria-hidden="true">{ticks.map((t) => <span key={t} style={{ left: at(t, 0) }}>{label(t)}</span>)}<span className="end">{label(total)}</span></div>
            <div className="segments">
              {cut.map((v, i) => (
                <button key={v.shot.id} type="button" className="segment" style={{ flexGrow: v.shot.durationSeconds, backgroundImage: v.keyframe ? `url("${assetUrl(v.keyframe)}")` : undefined }}
                  aria-current={i === current || undefined}
                  onClick={() => seek(starts[i])}
                  aria-label={`Shot ${pad2(v.shot.ordinal)}, ${timecode(starts[i])} to ${timecode(starts[i] + v.shot.durationSeconds)}. Seek to this shot`}>
                  <span className="mk">{pad2(v.shot.ordinal)}</span>
                </button>
              ))}
              <span className="playhead" style={{ left: at(time, current) }} aria-hidden="true" />
            </div>
            <div className="progress" aria-hidden="true"><span style={{ width: at(time, current) }} /></div>
            <div className="strip-foot">
              {cut[0] && shotTag(cut[0].index, views.length) === 'hook' && <span className="tag hook" style={{ width: `calc(${(cut[0].shot.durationSeconds / total) * 100}% - 2px)` }}>HOOK</span>}
              <span className="hint text-12 text-fg-3 mx-auto">Click the strip to seek. ← → step shots, Space plays, J / L skip a second.</span>
              {cut.at(-1) && shotTag(cut.at(-1)!.index, views.length) === 'cliffhanger' && <span className="tag cliff" style={{ width: `calc(${(cut.at(-1)!.shot.durationSeconds / total) * 100}% - 2px)` }}>CLIFFHANGER</span>}
            </div>
          </div>
          {(more || less) && <button type="button" className="strip-page next" tabIndex={-1} aria-label="Later shots" disabled={!more} onClick={() => page(1)}><ChevronDownIcon /></button>}
        </div>
      </section>
      </div>

      <section className="review-left" aria-label="Episode">
        <dl className="review-facts num">
          <div><dt>Length</dt><dd>{seconds(total)}</dd></div>
          <div><dt>Shots</dt><dd>{cut.length}{cut.length < views.length && ` of ${views.length}`}</dd></div>
          <div><dt>Video</dt><dd>{readOnly ? '360×640' : '720×1280'} · MP4</dd></div>
          <div><dt>Subtitles</dt><dd>{subtitleMode === 'none' ? 'none' : 'burned in + .srt'}</dd></div>
          <div><dt>Clips</dt><dd>{clipSources}</dd></div>
        </dl>
        <div className="review-downloads">
          <a className="btn text" href={`${assetUrl(episode)}?download=1`} download><DownloadIcon />MP4</a>
          {subtitleMode === 'required' && subtitles && <a className="btn text" href={`${assetUrl(subtitles)}?download=1`} download><DownloadIcon />Subtitles .srt</a>}
        </div>
        {/* a plain link: the browser streams the ZIP to disk; it is offered only when the server says it would build it now */}
        {readOnly ? <div className="review-handoff items-start">
          <p className="text-12 text-fg-3">The sample is a read-only preview, so it has no handoff package. Start your own episode to export one.</p>
          <Link href="/" className="btn text sm no-underline -ml-2">Start an episode<ArrowRightIcon /></Link>
        </div> : <div className="review-handoff">
          <div className="flex items-start flex-wrap gap-2">
            {!handoffFailed && handoff?.available ? <a className="btn secondary" href={handoffUrl(project.id, selection.number)} download aria-describedby="handoff-note"><DownloadIcon />Download handoff package</a>
              : <Button disabled aria-describedby="handoff-note"><DownloadIcon />Download handoff package</Button>}
            {nextEpisode}
          </div>
          <p id="handoff-note" className="text-12 text-fg-3">{handoffFailed ? 'The export check did not answer. Reload the page to try again.' : !handoff ? 'Checking the package…' : handoff.available ? `ZIP · episode.mp4${subtitleMode === 'required' ? ', subtitles.srt' : ''}, a poster image, metadata.json · $0`
            : `Not ready: ${handoff.reason.replace(/\.$/, '')}. Rebuild the edit, then download.`}</p>
        </div>}
        {!readOnly && <>
          {notice}
          {captionReady ? (
            <Button estimate="$0" busy={assembling} onClick={() => onRebuild('required')}>{!assembling && <RefreshIcon />}{assembling ? rebuildingLabel : 'Rebuild edit'}</Button>
          ) : (
            <>
              <Link href={href('board')} className="btn primary no-underline">Write captions</Link>
              <Button busy={assembling} onClick={() => onRebuild('none')}>{!assembling && <RefreshIcon />}{assembling ? rebuildingLabel : 'Rebuild without subtitles · $0'}</Button>
            </>
          )}
          <p className="text-12 text-fg-3">Rebuild re-cuts the approved clips on this computer. It never calls a paid model.</p>
        </>}
      </section>

      <section className="review-right" aria-labelledby="provenance-h">
        <details open={provenanceOpen}>
          {/* the summary records the user's choice itself: a toggle event arrives late and cannot tell a click from a resize */}
          <summary onClick={(event) => { event.preventDefault(); setChosenOpen(!provenanceOpen); }}>
            <ChevronDownIcon className="i chev" />
            <h2 id="provenance-h" className="text-14 font-medium">Provenance</h2>
            <span className="text-12 text-fg-3 num">this episode {usd(episodeCost)}</span>
          </summary>
          <table className="ptable prov">
            <thead><tr><th>Shot</th><th>Clip</th><th>Model</th><th className="r">Cost</th></tr></thead>
            <tbody>
              {views.map((v) => (
                <tr key={v.shot.id} aria-current={cut[current]?.shot.id === v.shot.id || undefined}>
                  <td className="m">{pad2(v.shot.ordinal)}</td>
                  <td>{v.clip ? <>v{v.clip.version}<span className="text-fg-3">{clipNote(v)}</span></> : <span className="text-fg-3">no clip</span>}</td>
                  <td>{v.clip ? modelLabel(v.clip.model) : '—'}</td>
                  <td className="r">{usd(clipCost(v))}</td>
                </tr>
              ))}
              {extras.map((e) => <tr key={e.label}><td className="m">—</td><td>{e.label}</td><td>{e.model}</td><td className="r">{usd(e.usdMicros)}</td></tr>)}
              <tr className="total"><td /><td className="m">Total</td><td /><td className="r m">{usd(episodeCost)}</td></tr>
            </tbody>
          </table>
        </details>
        {/* beside provenance: wide, the column has room under the table, so the strip stays near the fold */}
        <DeliveryChecks project={project} checks={deliveryChecks({ episode, subtitleMode: storedSubtitleMode, views, cut, spend: data.spend, handoff, handoffFailed, playback, sample: readOnly, hookLine: data.hookLine })} />
      </section>

    </main>
  );
}
