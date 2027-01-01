import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type ToggleEvent } from 'react';
import { flushSync } from 'react-dom';
import { hasReadableCaption, shotAssetImpactFingerprint, StalenessImpact, type Asset, type EstimateResponse, type Project, type ProviderMode, type SubtitleMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { ApiError, type Production, type ProductionApi, type ShotAssetKind, type ShotGenerateRequest } from '../../data/production';
import type { Job } from '../../../shared/board';
import { isActive } from '../../../shared/progress';
import { closeLayer, Link, openLayer, replaceUrl, stagePath, useSearchParam, useStagePath } from '../../route';
import { useHoldShortcuts, useShortcuts } from '../../shortcuts';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { ArrowRightIcon, CheckIcon, CrossIcon, LockIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { ledgerPopoverId, paidStop, usd } from '../../ui/SpendMeter';
import { hasImpact, ImpactSheet } from '../workshop/impact';
import { Inspector, type FixKind, type InspectorKind } from './Inspector';
import { JobRow } from './JobRow';
import { assetNoun, castChips, castReferences, continuityLabel, estimateLabel, jobLock, modelLabel, newest, nextStep, pad2, paidLock, seconds, sharedNote, type Step } from './model';
import { batchPlans, shotViews, type BatchPlan, type ShotView } from '../../../shared/progress';
import { ShotCard, ShotPick } from './ShotCard';
import { useNow, useProduction } from './useProduction';
import { approveLabel, ApprovedBanner, BATCH, plural, useWrites, type Approval } from './useWrites';

type Props = { project: Project; api: ProductionApi; spend: SpendSummary | null; onSpend: (spend: SpendSummary) => void };

export function BoardScreen({ project, api, spend, onSpend }: Props) {
  const { load, reload, retry } = useProduction(api, spend, onSpend);
  // the open shot is the URL's `?shot=`: opening one adds a history entry, so back closes it; stepping shots replaces it
  const selected = useSearchParam('shot');
  const select = useCallback((id: string) => {
    if (selected === null) openLayer(shotUrl(id));
    else if (id !== selected) replaceUrl(shotUrl(id));
  }, [selected]);
  const close = useCallback(() => closeLayer(shotUrl(null)), []);
  const writes = useBoardWrites(api, reload);

  // focus returns to the shot's card once the inspector is gone, by close or by back (no frame callback to outlive the screen)
  const shown = useRef(selected);
  useEffect(() => {
    if (selected === null && shown.current) document.querySelector<HTMLElement>(`[data-shot="${shown.current}"]`)?.focus();
    shown.current = selected;
  }, [selected]);

  useHoldShortcuts(load.status === 'loading' ? stagePath(project.id, 'board') : null);
  if (load.status !== 'ready') {
    return (
      <main className="board">
        <BoardHeader summary={load.status === 'loading' ? 'loading…' : 'not loaded'} />
        <div className="board-body">
          {load.status === 'loading'
            ? <p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading shots…</p>
            : (
              <div className="banner err" role="alert">
                <CrossIcon className="i size-[18px] text-red-text" />
                <div className="flex-1 flex flex-col gap-0.5">
                  <span className="what">Production did not load.</span>
                  <span className="text-13 text-fg-2">{load.message}. Running jobs keep going on the server, and nothing was charged by this page.</span>
                </div>
                <Button size="sm" onClick={retry}>Try again</Button>
              </div>
            )}
        </div>
      </main>
    );
  }
  return <Board project={project} data={load.data} api={api} selected={selected} onSelect={select} onClose={close} writes={writes} />;
}

/** This board's URL with `?shot=` set to `id`, or without it; the episode and any other query stay. */
function shotUrl(id: string | null): string {
  const url = new URL(window.location.href);
  if (id === null) url.searchParams.delete('shot');
  else url.searchParams.set('shot', id);
  return url.pathname + url.search;
}

/** Every board write goes through the one owner; keys make a double click a no-op. */
function useBoardWrites(api: ProductionApi, reload: () => Promise<Production>) {
  const { run, busy, isPending, latest, failure, setFailure, refreshAlert } = useWrites(reload);
  const [previewingShot, setPreviewingShot] = useState<string | null>(null);
  return {
    busy, batching: isPending(BATCH), latest, failure, refreshAlert, previewingShot,
    // estimate first, as the generate route expects; one request per kind, each one job for its shots.
    // A failure after some requests started is reported with what did start; nothing is retried behind the user's back.
    generate: async (requests: ShotGenerateRequest[]) => {
      const outcome = await run('generate', async () => {
        let started = 0;
        for (const request of requests) {
          try {
            const estimate = await api.estimate(request);
            if (estimate.blockedReason) throw new Error(`${estimate.blockedReason} Nothing was reserved.`);
            await api.generate(request);
            started += 1;
          } catch (error) {
            if (started === 0) throw error;
            return { started, error: error instanceof Error ? error.message : String(error) };
          }
        }
        return { started, error: null };
      }, ({ started }) => `Started ${started} ${started === 1 ? 'job' : 'jobs'}`);
      if (outcome.status === 'written' && outcome.result.error) {
        setFailure({ message: `Started ${outcome.result.started} of ${requests.length}. The rest did not start: ${outcome.result.error}` });
      } else if (outcome.status === 'failed' && requests.length > 0) {
        const kind = requests[0].kind;
        setFailure({ ...outcome.failure, ...((kind === 'keyframe' || kind === 'clip') ? { kind } : kind === 'end_keyframe' ? { kind: 'end frame' as const } : {}) });
      }
    },
    // a 409 means the board's read is behind the server (a clip went missing meanwhile): reload, so the board names the shots
    assemble: async (subtitleMode: SubtitleMode) => {
      const outcome = await run('assemble', () => api.assemble(subtitleMode), () => 'Assembly started');
      if (outcome.status === 'failed' && outcome.failure.status === 409) await reload().catch(() => undefined);
    },
    useVersion: ({ shotId, asset, expectedApprovedId }: VersionChoice, previewed?: StalenessImpact) => {
      const kind: ShotAssetKind = asset.kind === 'clip' || asset.kind === 'end_keyframe' ? asset.kind : 'keyframe';
      const checkImpact = async () => {
        setPreviewingShot(shotId);
        try { return await api.shotAssetImpact(shotId, asset.id); }
        finally { setPreviewingShot(null); }
      };
      return run(versionKey(shotId, kind), (signal) => confirmPlan(signal, checkImpact, previewed,
        (expectedImpact) => api.useVersion(shotId, kind, asset.id, expectedApprovedId, expectedImpact), checkImpact,
      ), (result) => result === null ? `Now using ${assetNoun(kind)} v${asset.version}` : null);
    },
    // shares the end frame approval's key: choosing and dismissing the same end frame never race
    dismissEndKeyframe: (shotId: string, asset: Asset) => run(versionKey(shotId, 'end_keyframe'), () => api.dismissEndKeyframe(shotId, asset.id), () => `End frame v${asset.version} not used`),
    cancelQueued: (jobId: string) => run(`cancel:${jobId}`, () => api.cancelQueued(jobId), () => 'Queued items cancelled'),
    // fast review: one combined plan for every picked version, one write for all of them or none; the server checks each
    // shot still approves what the board read, so a choice made elsewhere meanwhile refuses the whole batch
    approveShots: ({ noun, items }: BatchChoice, previewed?: StalenessImpact) => {
      const shots = items.map(({ id, assetId, expectedApprovedId }) => ({ shotId: id, assetId, expectedApprovedId }));
      return run(BATCH, (signal) => confirmPlan(signal, () => api.shotAssetsImpact(shots.map(({ shotId, assetId }) => ({ shotId, assetId }))), previewed,
        (expectedImpact) => api.approveShots({ kind: noun, shots, expectedImpact }).catch((error: unknown) => {
          if (error instanceof ApiError && error.code === 'approval changed') throw new ApiError(409, 'a shot in it was changed elsewhere meanwhile', error.code);
          throw error;
        }),
        // the refusal carries the new combined plan
        async (error) => StalenessImpact.parse((error.body as { impact?: unknown } | undefined)?.impact),
      ), (result) => result === null ? `Approved ${plural(items.length, noun)}` : null);
    },
  };

  /**
   * The one approval flow of the board: plan, ask only when something goes stale, then write exactly the plan shown. A plan that moved
   * meanwhile comes back for a fresh confirm and is never written on its own, even when it now has no impact. `undefined`: the screen closed.
   */
  async function confirmPlan(signal: AbortSignal, plan: () => Promise<StalenessImpact>, previewed: StalenessImpact | undefined,
    write: (expectedImpact: string) => Promise<void>, replan: (refusal: ApiError) => Promise<StalenessImpact>): Promise<PlanPreview | null | undefined> {
    try {
      const impact = previewed ?? await plan();
      if (signal.aborted) return;
      if (!previewed && hasImpact(impact)) return { impact, changed: false };
      try {
        await write(shotAssetImpactFingerprint(impact));
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409 && error.code === 'impact changed') || signal.aborted) throw error;
        return { impact: await replan(error), changed: true };
      }
      return null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && !signal.aborted) await reload().catch(() => undefined);
      throw error;
    }
  }
}
type PlanPreview = { impact: StalenessImpact; changed: boolean };
type VersionChoice = { shotId: string; asset: Asset; expectedApprovedId: string | null; subject: string };
/** A fast-review batch: the picked versions of one kind, approved together or not at all. */
type BatchChoice = { noun: Noun; items: ShotApproval[]; subject: string };
/** One ready version on the contact sheet, with the approved version it was offered against (`expectedApprovedId`). */
type ShotApproval = Omit<Approval, 'approve'> & { expectedApprovedId: string | null };
const versionKey = (shotId: string, kind: string) => `version:${shotId}:${kind}`;
type BoardWrites = ReturnType<typeof useBoardWrites>;
/**
 * Mock fast review: per kind, the shots whose newest version is newer than the approved one (none approved, or a redo after a story change).
 * Each approval expects the approved version read here, so one the user changed since is never overwritten (the server answers 409).
 */
function readyApprovals(views: ShotView[], provider: ProviderMode): Record<Noun, ShotApproval[]> {
  const of = (kind: Noun): ShotApproval[] => provider !== 'mock' ? [] : views.flatMap((v) => {
    const asset = kind === 'keyframe' ? (v.keyframeApproved ? null : v.keyframe) : v.pendingClip;
    const expectedApprovedId = kind === 'keyframe' ? v.shot.approvedKeyframeAssetId : v.shot.approvedClipAssetId;
    return asset && !v.active ? [{ id: v.shot.id, label: `Shot ${pad2(v.shot.ordinal)}`, assetId: asset.id, expectedApprovedId }] : [];
  });
  return { keyframe: of('keyframe'), clip: of('clip') };
}

type Noun = 'keyframe' | 'clip';
/**
 * The mock reviews offered now (`nextStep`), keyframes first; with `primary`, the first one offered is the board's next step.
 * Each stays in place while its review is open (pressed; a second press leaves review), so the header never reflows the sheet.
 */
function ReviewActions({ ready, offered, primary, reviewing, disabled, onToggle }: {
  ready: Record<Noun, ShotApproval[]>; offered: Noun[]; primary: boolean; reviewing: Noun | null; disabled: boolean; onToggle: (noun: Noun) => void;
}) {
  return offered.map((noun, i) => (
    <Button key={noun} data-review={noun} variant={primary && i === 0 ? 'primary' : 'secondary'} aria-pressed={reviewing === noun} disabled={disabled} onClick={() => onToggle(noun)}>
      Review {plural(ready[noun].length, noun)}
    </Button>
  ));
}

/**
 * Focuses `button` now, or once it turns enabled (a new batch action waits on its estimate), unless focus went elsewhere meanwhile.
 * The watch ends after 5 s; on a detached button it never fires.
 */
function focusOnceEnabled(button: HTMLElement) {
  if (!button.matches(':disabled')) return button.focus();
  const watch = new MutationObserver(() => {
    if (button.matches(':disabled')) return;
    stop();
    if (document.activeElement === document.body) button.focus();
  });
  const timer = setTimeout(() => stop(), 5000);
  const stop = () => { watch.disconnect(); clearTimeout(timer); };
  watch.observe(button, { attributes: true, attributeFilter: ['disabled'] });
}

/** A version's identity on the contact sheet: a pick holds only while the shot still offers that exact version. */
const pickKey = (item: ShotApproval) => `${item.id}:${item.assetId}`;

/**
 * The contact sheet's review mode: how many ready versions are picked, one select all/none toggle (the same button, so focus stays), and the one confirmation, which names the
 * count and its $0. `approving`: the batch runs; every control here waits, like every other write on the board.
 */
function ReviewBar({ noun, total, picked, primary, busy, approving, onPick, onCancel, onApprove }: {
  noun: Noun; total: number; picked: number; primary: boolean; busy: boolean; approving: boolean;
  onPick: (all: boolean) => void; onCancel: () => void; onApprove: () => void;
}) {
  return (
    <section className="banner review-bar" aria-label={`Review ${noun}s`}>
      <div className="flex-1 min-w-0 flex flex-col gap-0.5">
        <span className="what num" aria-live="polite">{picked} of {plural(total, noun)} selected</span>
        <span className="text-13 text-fg-2 max-[699px]:hidden">Selected versions become current. The rest stay in needs review. Earlier versions are kept.</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <Button variant="text" disabled={busy} onClick={() => onPick(picked < total)}>{picked < total ? 'Select all' : 'Select none'}</Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button variant={primary ? 'primary' : 'secondary'} estimate="$0" busy={approving} disabled={busy || picked === 0} onClick={onApprove}>
          {approving ? 'Approving' : approveLabel(picked, noun)}
        </Button>
      </div>
    </section>
  );
}

const shotJob = (job: Job) => job.type === 'keyframe' || job.type === 'clip';
/** A check job of `type` has an item for this shot that is queued or running. */
const checkRunning = (running: Job[], type: 'clip_check' | 'end_keyframe_check', shotId: string) => running.some((job) => job.type === type
  && job.items.some((item) => item.shotId === shotId && item.status !== 'complete' && item.status !== 'failed' && item.status !== 'cancelled'));

function BoardHeader({ summary, children }: { summary: string; children?: ReactNode }) {
  return (
    <div className="board-h">
      <div className="flex flex-col gap-0.5">
        <h1 className="text-20 font-semibold">Production</h1>
        <p className="text-13 text-fg-3 num whitespace-nowrap">{summary}</p>
      </div>
      {/* one row beside the title while it fits; else the whole toolbar wraps under the title (production.css) */}
      {children && <div className="board-tools">{children}</div>}
    </div>
  );
}

type BoardProps = {
  project: Project; data: Production; api: ProductionApi; selected: string | null; onSelect: (id: string) => void; onClose: () => void;
  writes: BoardWrites;
};

// below 1280 px the inspector covers the board (production.css); the covered board leaves the tab order
const overlayQuery = '(max-width: 1279px)';
const subscribeOverlay = (change: () => void) => {
  const query = window.matchMedia?.(overlayQuery);
  query?.addEventListener('change', change);
  return () => query?.removeEventListener('change', change);
};
const isOverlaid = () => window.matchMedia?.(overlayQuery).matches ?? false;

function Board({ project, data, api, selected, onSelect, onClose, writes }: BoardProps) {
  const href = useStagePath(project.id);
  const overlaid = useSyncExternalStore(subscribeOverlay, isOverlaid);
  // why the server refuses the missing-keyframes batch (no approved cast reference): the board says it and points at cast
  const [keyframesBlocked, setKeyframesBlocked] = useState<string | null>(null);
  // the contact sheet's review mode: the kind under review and the versions picked (`pickKey`); only what is still ready counts
  const [sheet, setSheet] = useState<{ noun: Noun; picked: ReadonlySet<string> } | null>(null);
  const { busy, failure } = writes;
  const [impactPreview, setImpactPreview] = useState<{ choice: VersionChoice | BatchChoice } & PlanPreview | null>(null);
  // the last batch that committed; it stays on screen until the next write begins
  const [approvedBatch, setApprovedBatch] = useState<{ noun: Noun; count: number } | null>(null);
  const provider = project.providerMode;
  const start = writes.generate;
  const views = shotViews(data);
  const running = data.jobs.filter(isActive);
  const now = useNow(running.length > 0);
  const index = views.findIndex((v) => v.shot.id === selected);
  const open = index >= 0 ? views[index] : null;
  // a `?shot=` with no such shot (a removed shot, an old link) leaves the URL, so the URL never names a shot that is not open
  const unknownShot = selected !== null && !open;
  useEffect(() => { if (unknownShot) replaceUrl(shotUrl(null)); }, [unknownShot]);

  const approvalFailed = failure?.key?.startsWith('version:') || failure?.key === BATCH;
  const approvalError = open && (['keyframe', 'end_keyframe', 'clip'] as const).some((kind) => versionKey(open.shot.id, kind) === failure?.key)
    ? failure?.message : undefined;

  // Esc closes the inspector; ←/→ step shots while it is open, except while typing
  useShortcuts(open && !impactPreview ? (key) => {
    if (key === 'Escape') { onClose(); return true; }
    const next = key === 'ArrowRight' || key === 'ArrowLeft' ? views[index + (key === 'ArrowRight' ? 1 : -1)] : undefined;
    if (next) onSelect(next.shot.id);
    return Boolean(next);
  } : null, stagePath(project.id, 'board'));

  if (data.shotList?.status !== 'approved' || views.length === 0) {
    const list = data.shotList;
    return (
      <main className="board">
        <BoardHeader summary={`no shots · shot list ${list ? 'not approved' : 'not written'}`} />
        <div className="board-body">
          <EmptyState title="No shots yet">
            <p className="text-fg-2 max-w-[520px] -mt-4">
              An approved shot list creates one card per shot here.
              {list && ` Your shot list is ${list.status === 'draft' ? 'drafted' : list.status} (${list.content.shots.length} shots, ${seconds(list.content.shots.reduce((sum, s) => sum + s.durationSeconds, 0))}) but not approved yet.`}
            </p>
            <div className="flex items-center gap-4">
              <Link href={href('story')} className="btn primary no-underline">Review shot list<ArrowRightIcon /></Link>
              <StatusMarker tone={list?.status === 'stale' ? 'stale' : 'draft'}>{list ? `shot list v${list.version} ${list.status}` : 'shot list not written'}</StatusMarker>
            </div>
          </EmptyState>
        </div>
      </main>
    );
  }

  const { keyframes, clips } = batchPlans(views);
  const shotJobs = running.filter(shotJob);
  const batch = shotJobs[0];
  // what every running shot job still makes, by kind: one shot's request is its own job
  // the whole job's count, as its job row names it ("Generate 10 clips · done 2 of 10"): one number for one job
  const making = (type: Job['type']) => shotJobs.filter((j) => j.type === type).reduce((sum, j) => sum + j.progressTotal, 0);
  const assembling = running.find((j) => j.type === 'assemble');
  const withClip = views.filter((v) => v.clipCurrent).length;
  const failed = views.filter((v) => v.failure);
  // end frames are drawn per shot, never in a batch: the batch banner and its retry cover only keyframe and clip failures
  const batchFailed = failed.filter((v) => v.failure!.job.type !== 'end_keyframe');
  const retryable = batchFailed.filter((v) => !v.failure?.item.error?.contentRejected);
  const partial = batchFailed.length > 0 ? batchFailed[0].failure!.job : null;
  const partialBatch = partial && partial.items.length > 1 ? partial : null;
  // the retry asks the estimate route before it starts; until then only the planned stop locks it
  const retryLock = paidLock(data.spend, provider, null);
  const retryNoun = partialBatch?.type === 'keyframe' ? 'keyframe' : 'clip';
  const stopped = provider === 'fal' ? paidStop(data.spend) : null;
  // assembly cuts each shot of the approved shot list from its approved clip, and only while it is current (approving a new keyframe or
  // a source edit stales it); a shot row whose ordinal left the list is not cut, so it never waits on a clip
  const listed = new Set(data.shotList.content.shots.map((s) => s.shotKey ?? `ordinal:${s.ordinal}`));
  const noClip = views.filter((v) => {
    const content = v.shot.content as { shotKey?: string };
    return listed.has(content.shotKey ?? `ordinal:${v.shot.ordinal}`) && !v.clipCurrent;
  });
  const missing = noClip.length;
  const captionReady = hasReadableCaption(views.map((view) => view.shot.content));
  const captioning = running.find((job) => job.type === 'captions');
  const ready = readyApprovals(views, provider);
  const episode = newest(data.assets, 'episode');
  const note = sharedNote(views.map((v) => v.shot));

  // one filled primary per view: the inspector's when open, else the board's next step
  const stepInput = {
    reviewing: sheet !== null, retry: Boolean(partialBatch && retryable.length && !retryLock), castBlocked: Boolean(keyframesBlocked),
    toDraw: keyframes.shots.length, toAnimate: clips.shots.length, paidLocked: Boolean(paidLock(data.spend, provider, null)),
    generating: { keyframe: shotJobs.some((j) => j.type === 'keyframe'), clip: shotJobs.some((j) => j.type === 'clip') },
    ready: { keyframe: ready.keyframe.length, clip: ready.clip.length }, uncut: missing, captionReady,
    episode: episode && { version: episode.version, current: episode.staleAt === null },
  };
  const { primary, review, assembleWait } = nextStep({ ...stepInput, inspecting: Boolean(open) });
  // the way to the finished episode stays in the header while a shot is inspected, as a secondary beside the inspector's primary
  const watchable = nextStep({ ...stepInput, inspecting: false }).primary === 'watch';
  // once an edit exists, assembling again replaces it: the action says so, and says why it waits
  const assembleVerb = episode ? 'Rebuild' : 'Assemble';
  const assembleTitle = missing > 0 ? `Assembly needs an approved clip for every shot: ${assembleWait}.`
    : assembleWait && episode ? `Nothing changed since edit v${episode.version} was cut. Approving a new keyframe or clip, or editing a shot, opens the rebuild again.` : undefined;
  // review mode ends once its kind is no longer offered (a batch started, or nothing is left to review)
  if (sheet && !review.includes(sheet.noun)) setSheet(null);
  const reviewing = sheet && review.includes(sheet.noun) ? sheet : null;
  const reviewItems = reviewing ? ready[reviewing.noun] : [];
  const picked = reviewItems.filter((item) => reviewing!.picked.has(pickKey(item)));
  // entering review picks every ready version, so the common case is one more click; focus moves onto the sheet's first pick
  const startReview = (noun: Noun) => {
    flushSync(() => setSheet({ noun, picked: new Set(ready[noun].map(pickKey)) }));
    document.querySelector<HTMLInputElement>('.shot-pick input')?.focus();
  };
  const endReview = () => {
    const noun = reviewing?.noun;
    flushSync(() => setSheet(null));
    document.querySelector<HTMLElement>(`[data-review="${noun}"]`)?.focus();
  };
  const togglePick = (item: ShotApproval) => setSheet((s) => {
    if (!s) return s;
    const next = new Set(s.picked);
    if (!next.delete(pickKey(item))) next.add(pickKey(item));
    return { ...s, picked: next };
  });
  // one write for the whole batch, after one combined preview when anything goes stale; the server's compare-and-set stays the judge,
  // so an item changed elsewhere meanwhile refuses the whole batch and nothing is approved
  const approveBatch = async (choice: BatchChoice, previewed?: StalenessImpact) => {
    const outcome = await writes.approveShots(choice, previewed);
    if (outcome.status === 'busy') return;
    if (outcome.status === 'written' && outcome.result) return setImpactPreview({ choice, ...outcome.result });
    setImpactPreview(null);
    if (outcome.status === 'written' && outcome.result === null) setApprovedBatch({ noun: choice.noun, count: choice.items.length });
    // the focused Approve leaves with the bar: focus goes to what is left to review, else to the next step
    flushSync(() => setSheet(null));
    const target = document.querySelector<HTMLElement>(`[data-review="${choice.noun}"]`) ?? document.querySelector<HTMLElement>('.board-h .btn.primary');
    if (target) focusOnceEnabled(target);
  };
  const approvePicked = () => reviewing && approveBatch({ noun: reviewing.noun, items: picked, subject: `Approving ${plural(picked.length, reviewing.noun)}` });

  // $0 and allowed at the stop; the route still refuses (409) if a clip went missing since this read, and the board names which
  const assemble = (subtitleMode: SubtitleMode) => void writes.assemble(subtitleMode);

  const summary = [
    `${views.length} shots`,
    seconds(views.reduce((sum, v) => sum + v.shot.durationSeconds, 0)),
    `clips ${withClip} of ${views.length}`,
    shotJobs.length > 0 && `${shotJobs.length} ${shotJobs.length === 1 ? 'job' : 'jobs'} running`,
    failed.length > 0 && `${failed.length} failed`,
  ].filter(Boolean).join(' · ');

  const actions = (view: ShotView) => ({
    generate: (kind: InspectorKind) => void start([{ kind, target: { scope: 'shot', shotId: view.shot.id } }]),
    estimate: (kind: InspectorKind) => api.estimate({ kind, target: { scope: 'shot', shotId: view.shot.id } }),
    fix: (kind: FixKind, assetId: string, instruction: string) => void start([{ kind, target: { scope: 'shot', shotId: view.shot.id }, fix: { assetId, instruction } }]),
    estimateFix: (kind: FixKind, assetId: string, instruction: string) => api.estimate({ kind, target: { scope: 'shot', shotId: view.shot.id }, fix: { assetId, instruction } }),
    useVersion: async (asset: Asset) => {
      const { shot } = view;
      const choice = {
        shotId: shot.id, asset,
        expectedApprovedId: asset.kind === 'clip' ? shot.approvedClipAssetId : asset.kind === 'end_keyframe' ? shot.approvedEndKeyframeAssetId : shot.approvedKeyframeAssetId,
        subject: `Approving shot ${pad2(shot.ordinal)} ${assetNoun(asset.kind)} v${asset.version}`,
      };
      const outcome = await writes.useVersion(choice);
      if (outcome.status === 'written' && outcome.result) setImpactPreview({ choice, ...outcome.result });
    },
    dismissEndKeyframe: (asset: Asset) => void writes.dismissEndKeyframe(view.shot.id, asset),
  });
  const bulk = (plan: BatchPlan, step: Step, onBlocked?: (reason: string | null) => void) => plan.shots.length > 0 && (
    <BulkAction plan={plan} provider={provider} spend={data.spend} variant={primary === step ? 'primary' : 'secondary'} busy={busy} api={api} onStart={start} onBlocked={onBlocked} />
  );

  return (
    <div className="board-layout" data-inspector={open ? true : undefined}>
      <main className="board" inert={Boolean(open) && overlaid}>
        <BoardHeader summary={summary}>
          {batch ? (
            <Button busy>{making('clip') > 0 ? `Generating ${making('clip')} ${making('clip') === 1 ? 'clip' : 'clips'}` : `Drawing ${making('keyframe')} ${making('keyframe') === 1 ? 'keyframe' : 'keyframes'}`}</Button>
          ) : (
            <>
              {bulk(keyframes, 'keyframes', setKeyframesBlocked)}
              {bulk(clips, 'clips')}
            </>
          )}
          <ReviewActions ready={ready} offered={review} primary={primary === 'review'} reviewing={reviewing?.noun ?? null} disabled={busy}
            onToggle={(noun) => (reviewing?.noun === noun ? endReview() : startReview(noun))} />
          {watchable && <Link href={href('review')} className={`btn ${primary === 'watch' ? 'primary' : 'secondary'} no-underline`}>Watch episode<ArrowRightIcon /></Link>}
          {missing === 0 && !captionReady ? (
            <>
              <CaptionAction variant={primary === 'captions' ? 'primary' : 'secondary'} provider={provider} spend={data.spend} busy={busy || Boolean(batch) || Boolean(captioning)} api={api} onStart={start} />
              <Button variant="secondary" estimate={assembleWait ?? '$0'} disabled={busy || Boolean(batch) || Boolean(captioning) || Boolean(assembleWait)} title={assembleTitle} busy={Boolean(assembling)} onClick={() => assemble('none')}>
                {assembling ? 'Assembling' : `${assembleVerb} without subtitles`}
              </Button>
            </>
          ) : (
            // while clips are missing, the count takes the price's place: it is why the button waits
            <Button variant={primary === 'assemble' ? 'primary' : 'secondary'} estimate={assembleWait ?? '$0'} disabled={busy || Boolean(batch) || Boolean(assembleWait)}
              title={assembleTitle} busy={Boolean(assembling)} onClick={() => assemble('required')}>
              {assembling ? 'Assembling' : assembleVerb}
            </Button>
          )}
        </BoardHeader>

        <div className="board-body">
          {writes.refreshAlert}
          {keyframesBlocked && (
            <div className="banner" role="status">
              <LockIcon className="i size-[18px] text-fg-3" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what">Keyframes wait on the cast.</span>
                <span className="text-13 text-fg-2">{keyframesBlocked}. No keyframes in this batch were started.</span>
              </div>
              <Link href={href('cast')} className={`btn ${primary === 'cast' ? 'primary' : 'secondary'} no-underline`}>Open cast & look<ArrowRightIcon /></Link>
            </div>
          )}
          {writes.latest === BATCH && approvedBatch && <ApprovedBanner noun={approvedBatch.noun} count={approvedBatch.count} />}
          {failure?.key === 'assemble' && failure.status === 409 && noClip.length > 0 ? (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">Assembly needs a clip for every shot. {noClip.length === 1 ? 'Shot' : 'Shots'} {noClip.map((v) => pad2(v.shot.ordinal)).join(', ')} {noClip.length === 1 ? 'has' : 'have'} none.</span>
                <span className="text-13 text-fg-2">Nothing was started or charged. Give {noClip.length === 1 ? 'it a clip' : 'each a clip'}, then assemble again.</span>
              </div>
              <Button size="sm" onClick={() => onSelect(noClip[0].shot.id)}>Open shot {pad2(noClip[0].shot.ordinal)}</Button>
            </div>
          ) : failure?.code === 'job_running' ? (
            // the server runs one job per kind: a refused start is a wait, not an error
            <div className="banner" role="status">
              <LockIcon className="i size-[18px] text-fg-3" />
              <div className="flex-1 flex flex-col gap-0.5">
                {(() => {
                  const waitKind = failure.kind ?? batch?.type;
                  return <>
                    <span className="what">{waitKind ? `Waiting for the running ${waitKind} job.` : 'The other job has finished.'}</span>
                    <span className="text-13 text-fg-2">{waitKind ? 'One job of each kind runs at a time, so this one did not start. It opens again when that job is done. Nothing was reserved.' : 'Start it again now. Nothing was reserved.'}</span>
                  </>;
                })()}
              </div>
            </div>
          ) : failure && !approvalError && (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5"><span className="what">{failure.key === BATCH ? 'Nothing in that batch was approved.' : approvalFailed ? 'That approval was not applied.' : 'That did not start.'}</span><span className="text-13 text-fg-2">{failure.message}</span></div>
              {!approvalFailed && <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>}
            </div>
          )}
          {episode && episode.staleAt === null && missing === 0 && (
            <div className="banner" role="status">
              <CheckIcon className="i size-[18px] text-fg-3" />
              <p className="flex-1 text-13 text-fg-2">
                <span className="what num">Episode ready: edit v{episode.version}{episode.durationSeconds !== null && `, ${seconds(episode.durationSeconds)}`}.</span>{' '}
                It is cut from every approved clip, and nothing has changed since.
              </p>
            </div>
          )}
          {running.map((job) => <JobRow key={job.id} job={job} views={views} now={now} locked={writes.batching} onCancelQueued={() => void writes.cancelQueued(job.id)} />)}
          {partialBatch && (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">
                  {partialBatch.progressCurrent} of {partialBatch.items.length} {retryNoun}s finished.{' '}
                  {batchFailed.length === 1 ? `Shot ${pad2(batchFailed[0].shot.ordinal)} failed.` : `${batchFailed.length} shots failed.`}
                </span>
                <span className="text-13 text-fg-2">
                  {batchFailed[0].failure!.item.error?.contentRejected ? 'Rejected by the provider’s content check. Open the shot and edit it before regenerating.' : batchFailed[0].failure!.item.error?.cause}{' '}
                  {batchFailed[0].failure!.item.error?.contentRejected ? 'The call settled at the reserved amount.' : batchFailed[0].failure!.item.error?.mayHaveBeenCharged
                    ? 'It may have been charged: its reservation stays held until the call is reconciled.'
                    : 'It was not charged; its reservation was released.'}{' '}
                  The {partialBatch.progressCurrent} finished {partialBatch.progressCurrent === 1 ? `${retryNoun} is` : `${retryNoun}s are`} kept.
                </span>
                {retryLock && !stopped && <span className="lock-reason"><LockIcon className="i size-3.5" />{retryLock}</span>}
              </div>
              <Button variant="text" onClick={() => onSelect(batchFailed[0].shot.id)}>Details</Button>
              {retryable.length > 0 && <Button variant={primary === 'retry' ? 'primary' : 'secondary'} estimate={estimateLabel(null, provider)} disabled={busy || Boolean(retryLock)}
                onClick={() => start((['keyframe', 'clip'] as const).flatMap((kind) => {
                  const shotIds = retryable.filter((v) => v.failure!.job.type === kind).map((v) => v.shot.id);
                  return shotIds.length > 0 ? [{ kind, target: { scope: 'shots', shotIds } }] : [];
                }))}>
                {retryLock && <LockIcon />}Retry {retryable.length} failed {retryNoun}{retryable.length === 1 ? '' : 's'}
              </Button>}
            </div>
          )}
          {stopped && (
            <div className="banner err" role="status">
              <LockIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">{stopped}</span>
                <span className="text-13 text-fg-2">Assembly spends nothing, so the stop does not block it. {data.spend.paidDisabled
                  ? 'The pause stays on, even after a restart, until you resume it in the ledger.'
                  : `The ${usd(data.spend.hardCapUsdMicros - data.spend.plannedCapUsdMicros, { whole: true })} above the planned cap, up to the ${usd(data.spend.hardCapUsdMicros, { whole: true })} hard cap, only covers calls that cost more than their estimate.`}</span>
              </div>
              <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>
            </div>
          )}

          {note && <p className="text-12 text-fg-3 max-w-[720px]"><span className="text-fg-2">{continuityLabel(views.map((v) => v.shot), note)}</span> {note}</p>}
          <ol className="shot-grid" aria-label="Shots in timeline order">
            {views.map((view) => {
              const item = reviewItems.find((i) => i.id === view.shot.id);
              const on = item ? reviewing!.picked.has(pickKey(item)) : false;
              return (
                <li key={view.shot.id} data-unpicked={item && !on ? true : undefined}>
                  <ShotCard view={view} total={views.length} cast={castChips(data.bible!)} provider={provider} spend={data.spend} now={now} selected={view.shot.id === selected} sharedNote={note} candidate={Boolean(item)} onOpen={() => onSelect(view.shot.id)} />
                  {item && <ShotPick label={`Select ${item.label.toLowerCase()}, ${reviewing!.noun} v${data.assets.find((a) => a.id === item.assetId)?.version}`} checked={on} disabled={busy} onChange={() => togglePick(item)} />}
                </li>
              );
            })}
          </ol>
          {/* after the sheet, so entering review moves no card; it floats at the bottom while the sheet scrolls */}
          {reviewing && (
            <ReviewBar noun={reviewing.noun} total={reviewItems.length} picked={picked.length} primary={!open} busy={busy} approving={writes.batching}
              onPick={(all) => setSheet({ ...reviewing, picked: new Set(all ? reviewItems.map(pickKey) : []) })} onCancel={endReview} onApprove={() => void approvePicked()} />
          )}
        </div>
      </main>

      {open && (
        <>
          <button type="button" className="scrim" data-backdrop aria-label="Close inspector" tabIndex={-1} onClick={onClose} />
          <Inspector view={open} index={index} total={views.length} provider={provider} spend={data.spend} bible={data.bible!} references={castReferences(open.shot.content, open.keyframe, data.characters, data.assets, data.bible!)} waits={{ keyframe: jobLock(views, open.shot, 'keyframe', castChips(data.bible!)), end_keyframe: jobLock(views, open.shot, 'end_keyframe', castChips(data.bible!)), clip: jobLock(views, open.shot, 'clip', castChips(data.bible!)) }} busy={busy} checking={{ clip: checkRunning(running, 'clip_check', open.shot.id), end_keyframe: checkRunning(running, 'end_keyframe_check', open.shot.id) }} approvalError={approvalError} previewingApproval={writes.previewingShot === open.shot.id && !impactPreview} storyHref={href('story', open.shot.id)} onClose={onClose} actions={actions(open)} />
        </>
      )}
      <ImpactSheet impact={impactPreview?.impact ?? null} subject={impactPreview?.choice.subject ?? ''} writing={busy}
        notice={impactPreview?.changed ? 'Approval impact changed. Review the updated plan before confirming.' : undefined}
        onCancel={() => setImpactPreview(null)} onConfirm={async () => {
          if (!impactPreview) return;
          const { choice, impact } = impactPreview;
          if ('items' in choice) return approveBatch(choice, impact);
          const result = await writes.useVersion(choice, impact);
          if (result.status === 'written' && result.result) setImpactPreview({ choice, ...result.result });
          else if (result.status !== 'busy') setImpactPreview(null);
        }} />
    </div>
  );
}

function CaptionAction({ variant, provider, spend, busy, api, onStart }: {
  variant: 'primary' | 'secondary'; provider: ProviderMode; spend: SpendSummary; busy: boolean; api: ProductionApi; onStart: (requests: ShotGenerateRequest[]) => void;
}) {
  const request = { kind: 'captions', target: { scope: 'project' } } as const;
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const estimateCaptions = useCallback(() => {
    setEstimate(null);
    setEstimateError(null);
    api.estimate(request).then(setEstimate, (error: unknown) => setEstimateError(error instanceof Error ? error.message : String(error)));
  }, [api]);
  useEffect(estimateCaptions, [estimateCaptions]);
  const id = 'confirm-write-captions';
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const onToggle = (event: ToggleEvent<HTMLDivElement>) => {
    const next = event.newState === 'open';
    flushSync(() => setOpen(next));
    if (next) cancel.current?.focus();
    else if (document.activeElement === document.body || event.currentTarget.contains(document.activeElement)) trigger.current?.focus();
  };
  const lock = estimate?.blockedReason ?? paidLock(spend, provider, estimate?.maxReservationUsdMicros ?? null);
  return (
    <>
      <Button ref={trigger} variant={open ? 'secondary' : variant} estimate={estimateLabel(estimate, provider)} disabled={open || busy || Boolean(lock)} title={lock ?? undefined} popoverTarget={id} aria-expanded={open}>
        {lock && <LockIcon />}Write captions
      </Button>
      <div id={id} popover="auto" className="popover confirm" role="dialog" aria-labelledby={`${id}-h`} onToggle={onToggle}>
        <h2 id={`${id}-h`} className="text-14 font-semibold">Write captions</h2>
        <p className="text-12 text-fg-3">1 call · {estimate ? `${modelLabel(estimate.model)}${provider === 'mock' ? ' · $0' : ''}` : 'loading model…'}</p>
        <p className="text-13 text-fg-2">Writes concise dialogue and subtitles from the approved script. Existing shots and visual assets stay unchanged.</p>
        {lock && <p className="lock-reason" role="alert"><LockIcon className="i size-3.5" />{lock}</p>}
        {estimateError && <p className="lock-reason" role="alert">The estimate did not load: {estimateError}. <Button size="sm" variant="text" onClick={estimateCaptions}>Try again</Button></p>}
        <div className="flex justify-end gap-2">
          <Button ref={cancel} variant="text" popoverTarget={id} popoverTargetAction="hide">Cancel</Button>
          <Button variant="primary" popoverTarget={id} popoverTargetAction="hide" estimate={provider === 'mock' ? estimateLabel(estimate, provider) : undefined}
            disabled={busy || !estimate || Boolean(lock)} onClick={() => onStart([request])}>
            {provider === 'mock' ? 'Start captions' : `Reserve up to ${usd(estimate?.maxReservationUsdMicros ?? 0)} and start`}
          </Button>
        </div>
      </div>
    </>
  );
}

type BulkProps = {
  plan: BatchPlan; provider: ProviderMode; spend: SpendSummary; variant: 'primary' | 'secondary'; busy: boolean; api: ProductionApi;
  onStart: (requests: ShotGenerateRequest[]) => void;
  /** Hears the server's blocked reason (null once it is gone or this action leaves the board). */
  onBlocked?: (reason: string | null) => void;
};

/** A paid bulk action never starts on one click: its popover lists the spend module's estimate (calls, per-call prices, the most it can reserve). Free work starts at once. */
function BulkAction({ plan, provider, spend, variant, busy, api, onStart, onBlocked }: BulkProps) {
  const n = plan.shots.length;
  // one job for the plan's shots, so the server never meets a second job of this kind (it runs one per kind per project)
  const requests: ShotGenerateRequest[] = [{ kind: plan.type, target: { scope: 'shots', shotIds: plan.shots.map((s) => s.id) } }];
  const key = JSON.stringify(requests);
  // one estimate per request, summed; per-call prices follow shot order
  // each answer is kept with the requests it priced, so a changed batch reads as unpriced in the same render, never with the old answer;
  // a failed estimate says so and can be asked again (`attempt`), instead of leaving the action off with no reason
  const [answer, setAnswer] = useState<{ key: string; attempt: number; estimates?: EstimateResponse[]; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.all((JSON.parse(key) as ShotGenerateRequest[]).map((request) => api.estimate(request))).then(
      (estimates) => { if (live) setAnswer({ key, attempt, estimates }); },
      (error: unknown) => { if (live) setAnswer({ key, attempt, error: error instanceof Error ? error.message : String(error) }); });
    return () => { live = false; };
  }, [api, key, attempt]);
  const current = answer?.key === key && answer.attempt === attempt ? answer : null;
  const estimates = current?.estimates ?? null;
  const estimateError = current?.error ?? null;
  const perCall = estimates?.flatMap((e) => e.perCallUsdMicros) ?? null;
  const maxReservation = estimates?.reduce((sum, e) => sum + e.maxReservationUsdMicros, 0) ?? null;
  const blocked = estimates?.find((e) => e.blockedReason)?.blockedReason ?? null;
  useEffect(() => {
    onBlocked?.(blocked);
    return () => onBlocked?.(null);
  }, [blocked, onBlocked]);
  const id = `confirm-${plan.why}-${plan.type}`;
  const noun = n === 1 ? plan.type : `${plan.type}s`;
  const label = plan.why === 'missing' ? `Generate ${n} missing ${noun}` : plan.why === 'stale' ? `Redo ${n} stale ${noun}` : `Generate ${n} ${noun}`;
  const lock = blocked ?? paidLock(spend, provider, maxReservation);
  const model = plan.type === 'clip' ? 'wan 2.7 image-to-video · 720p' : 'flux-3 klein · 1K';
  const anchor = { anchorName: `--${id}` } as CSSProperties;
  // while the confirm is open it is the only decision: the trigger goes quiet, focus moves to Cancel, and returns on close
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const onToggle = (event: ToggleEvent<HTMLDivElement>) => {
    const next = event.newState === 'open';
    flushSync(() => setOpen(next)); // the trigger must be enabled again before it can take focus back
    if (next) cancel.current?.focus();
    else if (document.activeElement === document.body || event.currentTarget.contains(document.activeElement)) trigger.current?.focus();
  };
  // free work has nothing to confirm: one click starts it, once the estimate has answered (it carries the server's blocked reason);
  // if the estimate failed, the click is still free and the generate route refuses a block itself
  if (provider === 'mock') {
    return (
      <Button variant={lock ? 'secondary' : variant} estimate={estimateLabel(estimates, provider)} disabled={busy || (estimates === null && estimateError === null) || Boolean(lock)} title={lock ?? undefined} onClick={() => onStart(requests)}>
        {lock && <LockIcon />}{label}
      </Button>
    );
  }
  return (
    <>
      <Button ref={trigger} variant={lock || open ? 'secondary' : variant} estimate={estimateLabel(estimates, provider, n > 1)} disabled={open || busy || Boolean(lock)} title={lock ?? undefined}
        popoverTarget={id} aria-expanded={open} style={anchor}>
        {lock && <LockIcon />}{label}
      </Button>
      <div id={id} popover="auto" className="popover confirm" role="dialog" aria-labelledby={`${id}-h`} style={{ positionAnchor: `--${id}` } as CSSProperties} onToggle={onToggle}>
        <h2 id={`${id}-h`} className="text-14 font-semibold">{label}</h2>
        <p className="text-12 text-fg-3">{n} {n === 1 ? 'call' : 'calls'} · {model}</p>
        <table className="ptable">
          <thead><tr><th>Shot</th><th>Length</th><th className="r">Max</th></tr></thead>
          <tbody>{plan.shots.map((shot, index) => (
            <tr key={shot.id}><td className="m num">{pad2(shot.ordinal)}</td><td className="num">{seconds(shot.durationSeconds)}</td><td className="r">{perCall?.[index] !== undefined ? usd(perCall[index]) : '…'}</td></tr>
          ))}</tbody>
        </table>
        {lock && <p className="lock-reason" role="alert"><LockIcon className="i size-3.5" />{lock}</p>}
        {estimateError && <p className="lock-reason" role="alert">The estimate did not load: {estimateError}. <Button size="sm" variant="text" onClick={() => setAttempt((n) => n + 1)}>Try again</Button></p>}
        <p className="text-12 text-fg-3">
          {`Each call reserves its price before it is sent; whatever a call does not use is released. ${modelLabel(plan.type === 'clip' ? 'fal-ai/wan/v2.7/image-to-video' : 'blackforestlabs/flux-3/klein/edit-image')} runs one call at a time.`}
        </p>
        <div className="flex justify-end gap-2">
          <Button ref={cancel} variant="text" popoverTarget={id} popoverTargetAction="hide">Cancel</Button>
          <Button variant="primary" popoverTarget={id} popoverTargetAction="hide"
            onClick={() => onStart(requests)} disabled={busy || maxReservation === null || Boolean(lock)}>
            {maxReservation === null ? 'Reserve and start' : `Reserve up to ${usd(maxReservation)} and start`}
          </Button>
        </div>
      </div>
    </>
  );
}
