import { CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { keyframeFixInstruction, onScreenCaption, startKeyframeShowsAction, type Asset, type BibleInput, type DriftCheck, type EstimateResponse, type ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { assetUrl } from '../../data/production';
import { Link } from '../../route';
import { Button } from '../../ui/Button';
import { AlertIcon, CrossIcon, LockIcon, PauseIcon, PlayIcon, RefreshIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { ledgerPopoverId, usd } from '../../ui/SpendMeter';
import { assetNoun, estimateLabel, locationLabel, modelLabel, pad2, paidLock, seconds, timecode, type CastReference, type ShotView } from './model';
import { ContentRejectedPanel } from './ContentRejectedPanel';
import { currentCheck, DriftPanel, skippedNote, type DriftAction, type FixAction } from './DriftCheck';
import { EndFrame, ShotFrame, showsEndFrame } from './ShotCard';

export type InspectorKind = 'keyframe' | 'end_keyframe' | 'clip' | 'clip_check' | 'end_keyframe_check';
/** The frames "Fix with edit" makes a new version of. */
export type FixKind = 'keyframe' | 'end_keyframe';
export type InspectorActions = {
  generate: (kind: InspectorKind) => void;
  estimate: (kind: InspectorKind) => Promise<EstimateResponse>;
  /** "Fix with edit": a new keyframe or end frame version edited from `assetId` by `instruction`, and its price. */
  fix: (kind: FixKind, assetId: string, instruction: string) => void;
  estimateFix: (kind: FixKind, assetId: string, instruction: string) => Promise<EstimateResponse>;
  useVersion: (asset: Asset) => void;
  /** The user does not use this end frame: it stops waiting for review and the clip runs without it. Nothing is deleted. */
  dismissEndKeyframe: (asset: Asset) => void;
};

type Props = {
  view: ShotView;
  index: number;
  total: number;
  provider: ProviderMode;
  spend: SpendSummary;
  bible: BibleInput;
  /** The shot's cast and props beside their approved references, from `castReferences`. */
  references: CastReference[];
  /** Per kind, why a new one waits on the running job of that kind (`jobLock`); approvals stay open. */
  waits: Record<'keyframe' | 'end_keyframe' | 'clip', string | null>;
  busy: boolean;
  /** A `clip-checks` or `end-keyframe-checks` job item for this shot is queued or running; such jobs do not mark the shot `active`. */
  checking: { clip: boolean; end_keyframe: boolean };
  approvalError?: string;
  previewingApproval: boolean;
  /** The story workshop, where the shot list (and so a shot's prompts and subtitle) is edited; the link opens it at this shot. */
  storyHref: string;
  onClose: () => void;
  actions: InspectorActions;
};

/** micro-dollar costs under a cent keep three places: a keyframe is $0.009, not $0.01 */
const cost = (micros: number) => (micros % 10_000 === 0 ? usd(micros) : `$${(micros / 1_000_000).toFixed(3)}`);

/** Keep stale versions in history without offering them for approval. A clip or end frame is offered only while it was made from the approved start keyframe. */
function canUseVersion(asset: Asset, view: ShotView) {
  if (asset.staleAt !== null) return false;
  if (asset.kind === 'keyframe') return true;
  const source = (asset.metadata as { sourceAssetId?: unknown } | null)?.sourceAssetId;
  return source === undefined || view.keyframes.some((keyframe) => keyframe.id === source && keyframe.id === view.shot.approvedKeyframeAssetId && keyframe.staleAt === null);
}

/** Shot inspector: the one place to read a shot's state, pick its versions, and run its next paid call. */
export function Inspector({ view, index, total, provider, spend, bible, references, waits, busy, checking, approvalError, previewingApproval, storyHref, onClose, actions }: Props) {
  const { shot, keyframe, clip, failure, active } = view;
  const heading = useRef<HTMLHeadingElement>(null);
  // a layout effect, so focus is on the heading in the same commit the inspector shows
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, [shot.id]);

  const location = locationLabel(bible, shot.content.locationSlug);
  // the estimate route prices both actions and says why one may not run; nothing is reserved by asking
  const [estimates, setEstimates] = useState<{ shotId: string; keyframe: EstimateResponse; clip: EstimateResponse | null } | null>(null);
  const { estimate } = actions;
  const animatable = view.keyframeApproved;
  useEffect(() => {
    let live = true;
    void Promise.all([estimate('keyframe'), animatable ? estimate('clip') : null])
      .then(([k, c]) => { if (live) setEstimates({ shotId: shot.id, keyframe: k, clip: c }); }, () => undefined);
    return () => { live = false; };
  }, [estimate, animatable, shot.id, spend.settledUsdMicros, spend.reservedUsdMicros]);
  const current = estimates?.shotId === shot.id ? estimates : null;
  // the end frame is priced on its own: it needs an end position and an approved start keyframe, and the route says which is missing
  const endState = showsEndFrame(view) ? shot.content.endState ?? null : null;
  const [endEstimate, setEndEstimate] = useState<{ shotId: string; estimate: EstimateResponse } | null>(null);
  useEffect(() => {
    if (!endState || !animatable) return;
    let live = true;
    void estimate('end_keyframe').then((e) => { if (live) setEndEstimate({ shotId: shot.id, estimate: e }); }, () => undefined);
    return () => { live = false; };
  }, [estimate, animatable, endState, shot.id, shot.approvedKeyframeAssetId, spend.settledUsdMicros, spend.reservedUsdMicros]);
  const endPrice = endState && animatable && endEstimate?.shotId === shot.id ? endEstimate.estimate : null;
  const lockOf = (e: EstimateResponse | null | undefined) => e?.blockedReason ?? paidLock(spend, provider, e?.maxReservationUsdMicros ?? null);
  const keyframeEstimate = current?.keyframe ?? null;
  const next = animatable ? current?.clip ?? null : keyframeEstimate;
  // a stale approved end frame holds the clip; the server's refusal says the same, so only a spend stop is a lock beside it
  const endWait = animatable && !active ? endFrameWait(view) : null;
  const lock = endWait ? paidLock(spend, provider, next?.maxReservationUsdMicros ?? null) : lockOf(next);
  const error = failure?.item.error ?? null;
  // a failed end frame holds only the end frame: the start keyframe and clip steps below stay as they are
  const endFailed = failure?.job.type === 'end_keyframe';
  const rejectedNow = Boolean(lock?.startsWith(CONTENT_REJECTION_TITLE));
  const contentRejected = (!endFailed && error?.contentRejected) || rejectedNow;

  // the check's own fixes are the inspector's keyframe and clip generates, at the same price and under the same locks
  const redraw: DriftAction = { label: 'Redraw keyframe', estimate: estimateLabel(keyframeEstimate, provider), onClick: () => actions.generate('keyframe'),
    disabled: Boolean(active) || !keyframeEstimate || Boolean(lockOf(keyframeEstimate)) || Boolean(waits.keyframe) };
  const clipEstimate = animatable ? current?.clip ?? null : null;
  const reclip: DriftAction | null = animatable ? { label: 'New clip', estimate: estimateLabel(clipEstimate, provider), onClick: () => actions.generate('clip'),
    disabled: Boolean(active) || !clipEstimate || Boolean(lockOf(clipEstimate)) || Boolean(waits.clip) || Boolean(endWait) } : null;
  const clipCheck = currentCheck(view, 'clip');
  const keyframeCheck = currentCheck(view, 'keyframe');
  const endCheck = currentCheck(view, 'end_keyframe');
  const estimateCheck = useCallback(() => estimate('clip_check'), [estimate]);
  const estimateEndCheck = useCallback(() => estimate('end_keyframe_check'), [estimate]);
  // the edit runs under the frame's own locks: one keyframe (or end frame) job per shot at a time
  const fixOf = (kind: FixKind, current: typeof keyframeCheck): FixAction | null => current && current.check?.state === 'done' ? {
    prefill: keyframeFixInstruction(current.check.findings ?? [], shot.content, bible.characters, bible.props ?? [], kind === 'end_keyframe' ? 'closing' : 'opening'),
    estimate: (instruction) => actions.estimateFix(kind, current.asset.id, instruction),
    run: (instruction) => actions.fix(kind, current.asset.id, instruction),
    disabled: Boolean(active) || Boolean(waits[kind]),
  } : null;
  const fix = fixOf('keyframe', keyframeCheck);
  const endFix = fixOf('end_keyframe', endCheck);
  // the end frame panel's redraw is the end frame's own generate, at its price and under its locks
  const endRedraw: DriftAction | null = endPrice ? { label: 'Redraw end frame', estimate: estimateLabel(endPrice, provider), onClick: () => actions.generate('end_keyframe'),
    disabled: Boolean(active) || Boolean(lockOf(endPrice)) || Boolean(waits.end_keyframe) } : null;
  // the server checks the approved clip (or end frame), else the newest current one; a check is offered only on that one
  const checkable = clip && clip.staleAt === null ? clip : view.clips.find((c) => c.staleAt === null) ?? null;
  const approvedEnd = view.endKeyframes.find((a) => a.id === shot.approvedEndKeyframeAssetId && a.staleAt === null);
  const checkableEnd = approvedEnd ?? view.endKeyframes.find((a) => a.staleAt === null) ?? null;
  // one note per shot: free preview media skips every check with the same words
  const skipped = [...new Set([clipCheck, keyframeCheck, endCheck].map((c) => c && skippedNote(c.asset, c.check)).filter((note) => note !== null))];
  const primaryLock = endWait ?? lock ?? (animatable ? waits.clip : waits.keyframe);
  // the lock lines in the footer; the primary names its lock line only when that line renders
  const lockLines = [lock && !contentRejected ? lock : null, active ? null : waits.keyframe, !active && animatable ? waits.clip : null, endWait]
    .filter((text): text is string => Boolean(text));
  const lockId = primaryLock && lockLines.includes(primaryLock) ? `${shot.id}-lock` : undefined;
  const recheckable = !active && !checking.clip && clipCheck !== null && clipCheck.asset === checkable && (clipCheck.check === null || clipCheck.check.state === 'failed' || clipCheck.outdated);
  // an end frame drawn before end frames were checked has none: it is checked on demand
  const endRecheckable = !active && !checking.end_keyframe && endCheck !== null && endCheck.asset === checkableEnd && (endCheck.check === null || endCheck.check.state === 'failed');

  return (
    <aside className="inspector" aria-labelledby={`${shot.id}-h`}>
      <div className="inspector-h">
        <div className="flex flex-col gap-1 min-w-0">
          <h2 id={`${shot.id}-h`} ref={heading} tabIndex={-1} className="serif text-22 font-normal focus-visible:shadow-none">Shot {pad2(shot.ordinal)}</h2>
          <span className="inspector-context text-12 text-fg-3 num">{seconds(shot.durationSeconds)} · {shot.content.framing}{location && ` · ${location}`}</span>
        </div>
        <span className="text-12 text-fg-3 num ml-auto">{index + 1} of {total}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close inspector (Esc)"><CrossIcon /></button>
      </div>

      <div className="inspector-b">
        <p aria-live="polite" role={previewingApproval ? 'status' : undefined} className={previewingApproval ? 'text-13 text-fg-2' : 'sr-only'}>
          {previewingApproval && 'Checking approval impact…'}
        </p>
        {approvalError && <div className="err-block" role="alert">
          <p className="flex items-center gap-2 font-semibold text-fg"><AlertIcon className="i text-red-text" />That approval was not applied.</p>
          <p className="text-13 text-fg-2">{approvalError}</p>
        </div>}
        {error?.contentRejected || rejectedNow ? (
          <ContentRejectedPanel kind={endFailed ? 'end_keyframe' : failure?.job.type === 'clip' || (!failure && animatable) ? 'clip'
            : startKeyframeShowsAction(shot.content) ? 'keyframe' : 'image'} storyHref={storyHref} />
        ) : error && (
          <div className="err-block" role="alert">
            <p className="flex items-center gap-2 font-semibold text-fg"><AlertIcon className="i text-red-text" />{endFailed ? `End frame: ${error.title.charAt(0).toLowerCase()}${error.title.slice(1)}` : error.title}</p>
            <p className="text-13 text-fg-2">
              {error.cause}{error.requestId && <> Request <span className="font-mono text-12">{error.requestId}</span>.</>}{' '}
              {error.mayHaveBeenCharged
                ? <><strong className="text-fg">It may have been charged.</strong> Its reservation stays held until the call is reconciled, then it settles or is released.</>
                : <>It was not charged; its reservation was released.</>}
            </p>
            <p className="text-12 text-fg-3">{keyframe ? `Keyframe v${keyframe.version} and your prompts are unchanged.` : 'Your prompts are unchanged.'}</p>
          </div>
        )}

        <div className={endState ? 'flex flex-col gap-4' : 'flex gap-4 items-start'}>
          <ShotMedia view={view} total={total} end={endState !== null} />
          {endState && <EndFrameActions view={view} provider={provider} spend={spend} estimate={endPrice} wait={waits.end_keyframe} busy={busy} actions={actions} check={endCheck?.check ?? null} />}
          <dl className="inspector-facts">
            <div><dt>Keyframe</dt><dd>{keyframe
              ? <StatusMarker tone={view.keyframeApproved ? 'approved' : 'draft'}>{`v${keyframe.version} ${view.keyframeApproved ? 'approved' : 'needs review'}`}</StatusMarker>
              : <StatusMarker tone="draft">none yet</StatusMarker>}</dd></div>
            <div><dt>Clip</dt><dd>{active && active.job.type !== 'end_keyframe' ? <StatusMarker tone={active.item.status === 'queued' ? 'queued' : active.item.status === 'downloading' ? 'downloading' : 'generating'}>{active.item.status}</StatusMarker>
              : error && !endFailed ? <StatusMarker tone="failed">{`${error.contentRejected ? 'content rejected' : error.mayHaveBeenCharged ? 'timed out' : 'rejected'} · attempt ${failure!.job.attempt}`}</StatusMarker>
              // the newest clip first, as the Keyframe and End frame rows do: one waiting for review says so, and is stale only when it is
              : view.pendingClip ? view.pendingClip.staleAt !== null ? <StatusMarker tone="stale">{`v${view.pendingClip.version} stale`}</StatusMarker>
                : <StatusMarker tone="draft">{`v${view.pendingClip.version} needs review`}</StatusMarker>
              : clip ? <StatusMarker tone={view.clipCurrent ? 'complete' : 'stale'}>{`v${clip.version} ${view.clipCurrent ? 'in use' : 'stale'}`}</StatusMarker>
              : <StatusMarker tone="draft">not generated</StatusMarker>}</dd></div>
            {endState && <div><dt>End frame</dt><dd>{active?.job.type === 'end_keyframe' ? <StatusMarker tone={active.item.status === 'queued' ? 'queued' : active.item.status === 'downloading' ? 'downloading' : 'generating'}>{active.item.status}</StatusMarker>
              : error && endFailed ? <StatusMarker tone="failed">{`${error.contentRejected ? 'content rejected' : error.mayHaveBeenCharged ? 'timed out' : 'rejected'} · attempt ${failure!.job.attempt}`}</StatusMarker>
              : view.endKeyframe
              ? view.endKeyframe.staleAt !== null ? <StatusMarker tone="stale">{`v${view.endKeyframe.version} stale`}</StatusMarker>
                : <StatusMarker tone={view.endKeyframeApproved ? 'approved' : 'draft'}>{`v${view.endKeyframe.version} ${view.endKeyframeApproved ? 'approved' : view.endKeyframeDismissed ? 'not used' : 'needs review'}`}</StatusMarker>
              : <StatusMarker tone="draft">none yet</StatusMarker>}</dd></div>}
            <div><dt>{references.length === 0 ? 'Keyframe source' : shot.content.propSlugs?.length ? 'Cast and prop references' : 'Cast references'}</dt><dd className="flex flex-col gap-2">
              {references.length === 0 && <span className="text-12 text-fg-3">Shot prompt only. No cast or props in this shot.</span>}
              {references.length > 0 && <ul className="cast-refs">{references.map((r) => <CastReferenceRow key={r.slug} {...r} />)}</ul>}
              {location && <span className="ref"><span className="swatch bg-ink-3" aria-hidden="true" />{location}</span>}
            </dd></div>
            {endState && view.endKeyframes.length > 0 ? <div><dt>Versions</dt><dd className="flex flex-col gap-3">
              <Versions label="Start" assets={view.keyframes} current={keyframe} />
              <Versions label="End" assets={view.endKeyframes} current={view.endKeyframe} />
            </dd></div> : view.keyframes.length > 1 && <div><dt>Versions</dt><dd className="flex gap-2">
              {[...view.keyframes].reverse().map((asset) => (
                <img key={asset.id} src={assetUrl(asset)} alt={`keyframe v${asset.version}`} className="version" data-current={asset.id === keyframe?.id || undefined} />
              ))}
            </dd></div>}
          </dl>
        </div>

        {clipCheck && <DriftPanel subject="clip" asset={clipCheck.asset} check={clipCheck.check} redraw={redraw} reclip={reclip} provider={provider} spend={spend} busy={busy} checking={checking.clip}
          recheck={recheckable ? { estimate: estimateCheck, run: () => actions.generate('clip_check') } : null} endPositionHref={shot.content.endState ? null : storyHref} outdated={clipCheck.outdated} />}
        {keyframeCheck && <DriftPanel subject="keyframe" asset={keyframeCheck.asset} check={keyframeCheck.check} redraw={redraw} reclip={reclip} fix={fix} recheck={null} provider={provider} spend={spend} busy={busy} checking={false} />}
        {endCheck && <DriftPanel subject="end_keyframe" asset={endCheck.asset} check={endCheck.check} redraw={endRedraw} reclip={null} fix={endFix} provider={provider} spend={spend} busy={busy} checking={checking.end_keyframe}
          recheck={endRecheckable ? { estimate: estimateEndCheck, run: () => actions.generate('end_keyframe_check') } : null} />}
        {skipped.map((note) => <p key={note} className="drift-note">{note}</p>)}

        <section aria-labelledby={`${shot.id}-text`} className="flex flex-col gap-3">
          <div className="flex items-center justify-between pb-2 border-b border-line">
            <h3 id={`${shot.id}-text`} className="text-12 text-fg-3 font-normal">Subtitle and prompts</h3>
            <Link href={storyHref} className="btn text sm -mr-2 no-underline">Edit in shot list</Link>
          </div>
          <dl className="inspector-facts inspector-text">
            <div><dt>Line on screen</dt><dd className="serif text-16">{onScreenCaption(shot.content) ?? <span className="text-fg-3">none</span>}</dd></div>
            <div><dt>Image prompt</dt><dd className="font-mono text-12">{shot.content.imagePrompt}</dd></div>
            <div><dt>Motion prompt</dt><dd className="font-mono text-12">{shot.content.motionPrompt}</dd></div>
            {endState && <div><dt>End position</dt><dd className="text-13">{endState}</dd></div>}
          </dl>
        </section>

        <section aria-label="History" className="flex flex-col">
          <h3 className="text-12 text-fg-3 font-normal pb-2 border-b border-line">History</h3>
          {[...view.clips, ...view.endKeyframes, ...view.keyframes].map((asset) => {
            const editOf = (asset.metadata as { editOf?: { version?: unknown } } | null)?.editOf?.version;
            const inUse = asset.id === shot.approvedClipAssetId || asset.id === shot.approvedKeyframeAssetId || asset.id === shot.approvedEndKeyframeAssetId;
            return (
              <div key={asset.id} className="history-row num">
                <span className="text-fg">{assetNoun(asset.kind)} v{asset.version}</span>
                <span className="text-fg-3 ellip">{modelLabel(asset.model)}{typeof editOf === 'number' && ` · edit of v${editOf}`}{asset.seed !== null && ` · seed ${asset.seed}`}</span>
                <span className="text-fg-3">{cost(asset.costUsdMicros)}</span>
                {inUse ? <StatusMarker tone="approved">in use</StatusMarker>
                  : canUseVersion(asset, view)
                    ? <Button variant="text" size="sm" className="-mr-2" disabled={busy} onClick={() => actions.useVersion(asset)} aria-label={`Use ${assetNoun(asset.kind)} v${asset.version}`}>Use this version</Button>
                    : <StatusMarker tone="stale">source changed</StatusMarker>}
              </div>
            );
          })}
        </section>
      </div>

      <div className="inspector-f">
        {/* a shot inside the running job already says so on its primary ("In queue", "Drawing") */}
        {lockLines.map((text, index) => <LockReason key={index} text={text} primary={primaryLock} id={lockId} />)}
        {endState && animatable && !active && !endWait && <EndFrameNote view={view} />}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {(error && !endFailed) || lock ? (
            <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>
          ) : (
            <Button variant="text" estimate={estimateLabel(keyframeEstimate, provider)} onClick={() => actions.generate('keyframe')}
              disabled={busy || !keyframeEstimate || Boolean(lockOf(keyframeEstimate)) || Boolean(waits.keyframe)}>New keyframe</Button>
          )}
          {contentRejected && ((animatable && failure?.job.type !== 'keyframe') || (!animatable && failure?.job.type !== 'clip'))
            ? <Link href={storyHref} className="btn primary no-underline">Edit shot before regenerating</Link>
            : <PrimaryAction view={view} provider={provider} estimate={next} lock={primaryLock} lockId={lockId} busy={busy} actions={actions} />}
        </div>
      </div>
    </aside>
  );
}

/** One lock line in the footer; the line that holds the primary action carries the id the action points at. */
function LockReason({ text, primary, id }: { text: string; primary: string | null; id: string | undefined }) {
  return <p className="lock-reason" id={text === primary ? id : undefined}><LockIcon className="i size-3.5" />{text}</p>;
}

function PrimaryAction({ view, provider, estimate, lock, lockId, busy, actions }: { view: ShotView; provider: ProviderMode; estimate: EstimateResponse | null; lock: string | null; lockId: string | undefined; busy: boolean; actions: InspectorActions }) {
  const { keyframe, clip, pendingClip, failure, active, shot } = view;
  if (active) return <Button variant="primary" busy>{active.item.status === 'queued' ? 'In queue' : active.job.type === 'clip' ? 'Animating' : active.job.type === 'end_keyframe' ? 'Drawing end frame' : 'Drawing'}</Button>;
  if (keyframe && !view.keyframeApproved && canUseVersion(keyframe, view)) {
    return <Button variant="primary" estimate="$0" disabled={busy} onClick={() => actions.useVersion(keyframe)}>Approve {frameNoun(shot)} v{keyframe.version}</Button>;
  }
  if (pendingClip && canUseVersion(pendingClip, view)) return <Button variant="primary" estimate="$0" disabled={busy} onClick={() => actions.useVersion(pendingClip)}>Approve clip v{pendingClip.version}</Button>;
  // a click before the estimate answers would start an unpriced call, so the action waits for it
  const price = estimateLabel(estimate, provider);
  // a locked action stays focusable and names its lock line, so a screen reader hears why; a click does nothing
  const locked = lock ? { 'aria-disabled': true, 'aria-describedby': lockId } as const : null;
  const off = busy || !estimate;
  const run = (kind: InspectorKind) => () => { if (!lock) actions.generate(kind); };
  if (!view.keyframeApproved) return <Button variant="primary" estimate={price} disabled={off} {...locked} onClick={run('keyframe')}>{lock && <LockIcon />}Draw keyframe</Button>;
  const retry = failure?.job.type === 'clip';
  const label = retry ? 'Retry clip' : clip ? `New clip ${seconds(shot.durationSeconds)}` : `Animate ${seconds(shot.durationSeconds)}`;
  // a done shot whose clip is in the cut has no next step: another clip is an option, not the thing to do (and in paid mode it spends)
  const done = !retry && clip !== null && view.clipCurrent;
  return (
    <Button variant={done ? 'secondary' : 'primary'} estimate={price} disabled={off} {...locked} onClick={run('clip')}>
      {lock ? <LockIcon /> : retry && <RefreshIcon />}{label}
    </Button>
  );
}

/** One reference subject: the approved reference thumbnail, the name, where the reference came from, and what is off. */
function CastReferenceRow({ name, reference, issue }: CastReference) {
  return (
    <li className="cast-ref">
      {reference
        ? <img src={assetUrl(reference)} alt={`${name} reference v${reference.version}`} className="ref-img" />
        : <span className="ref-img empty" aria-hidden="true" />}
      <span className="flex flex-col min-w-0">
        <span className="text-13 text-fg ellip" title={name}>{name}</span>
        {reference && <span className="text-12 text-fg-3 num">v{reference.version} · {reference.provider === 'mock' ? 'free' : 'paid'}</span>}
        {issue && <StatusMarker tone={reference ? 'stale' : 'draft'}>{issue}</StatusMarker>}
      </span>
    </li>
  );
}

const mediaWidth = 160;

/** One kind's versions as thumbnails, oldest first, the shown one outlined; labeled when the shot keeps both start and end frames. */
function Versions({ label, assets, current }: { label: string; assets: Asset[]; current: Asset | null }) {
  return (
    <span className="flex items-center gap-2">
      <span className="w-8 flex-none text-12 text-fg-3">{label}</span>
      {assets.length === 0 ? <span className="text-12 text-fg-3">none yet</span> : [...assets].reverse().map((asset) => (
        <img key={asset.id} src={assetUrl(asset)} alt={`${assetNoun(asset.kind)} v${asset.version}`} className="version" data-current={asset.id === current?.id || undefined} />
      ))}
    </span>
  );
}

/**
 * The end frame's own steps, per shot only (no board batch): draw it once the start keyframe is approved, approve the one under review
 * through the same impact preview as every approval, or redraw it. Priced by the estimate route like every paid action.
 */
function EndFrameActions({ view, provider, spend, estimate, wait, busy, actions, check }: {
  view: ShotView; provider: ProviderMode; spend: SpendSummary; estimate: EstimateResponse | null; wait: string | null; busy: boolean; actions: InspectorActions;
  /** The check of the shown end frame, whose verdict the near-miss line reads. */
  check: DriftCheck | null;
}) {
  const { endKeyframe, active } = view;
  if (!view.keyframeApproved) {
    // a new start frame waits while an end frame is in use: approving it makes that end frame stale, so say so before the approval
    const inUse = view.endKeyframes.find((asset) => asset.id === view.shot.approvedEndKeyframeAssetId && asset.staleAt === null);
    const waiting = view.keyframe && view.shot.approvedKeyframeAssetId ? view.keyframe : null;
    return <p className="text-12 text-fg-3">{inUse && waiting
      ? `Approving start frame v${waiting.version} makes end frame v${inUse.version} stale. Redraw the end frame after.`
      : 'Approve the start frame, then draw the end frame from it.'}</p>;
  }
  const lock = estimate?.blockedReason ?? paidLock(spend, provider, estimate?.maxReservationUsdMicros ?? null) ?? (active ? null : wait);
  const off = busy || Boolean(active) || !estimate || Boolean(lock);
  const review = endKeyframe && !view.endKeyframeApproved && canUseVersion(endKeyframe, view) ? endKeyframe : null;
  // not using it is a choice too: the version under review, or a stale approved one the clip waits on, stops holding the shot.
  // An end frame in use stays; only the newer one is let go. A dismissed one can still be approved later.
  const dismissible = view.endKeyframeDismissed ? null : !view.endKeyframeApproved ? endKeyframe : view.endFrameStale;
  const inUse = view.endKeyframes.find((asset) => asset.id === view.shot.approvedEndKeyframeAssetId && asset.staleAt === null && asset !== dismissible);
  return (
    <div className="flex flex-col gap-2">
      {lock && <p className="lock-reason"><LockIcon className="i size-3.5" />{lock}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {review && <Button size="sm" variant={view.endKeyframeDismissed ? 'text' : undefined} estimate="$0" disabled={busy} onClick={() => actions.useVersion(review)}>Approve end frame v{review.version}</Button>}
        {dismissible && <Button size="sm" variant="text" estimate="$0" disabled={busy || Boolean(active)} onClick={() => actions.dismissEndKeyframe(dismissible)}>{inUse ? `Keep end frame v${inUse.version}` : 'Don\u2019t use an end frame'}</Button>}
        <Button size="sm" variant={review || dismissible ? 'text' : 'secondary'} estimate={estimateLabel(estimate, provider)} disabled={off} onClick={() => actions.generate('end_keyframe')}>
          {lock && <LockIcon />}{endKeyframe ? 'Redraw end frame' : 'Draw end frame'}
        </Button>
      </div>
      {/* a clip pulled toward an end frame that misses the end position moves worse than a plain clip */}
      {review && !view.endKeyframeDismissed && <p className="text-12 text-fg-3">{nearMissNote(check)}</p>}
    </div>
  );
}

/** Beside "Approve end frame": the check's verdict when there is one, since a near miss makes worse motion than no end frame. */
function nearMissNote(check: DriftCheck | null): string {
  const verdict = check?.state === 'done' ? check.verdict : undefined;
  if (verdict === 'differs') return 'The check found this end frame differs from the shot. A near miss makes worse motion than no end frame: fix or redraw it, or do not use it.';
  if (verdict === 'matches') return 'The check found it shows the end position. Approve only if it does.';
  if (verdict === 'review') return 'The check could not tell if it shows the end position. Approve only if it does. A near miss makes worse motion than no end frame.';
  return 'Approve only if it shows the end position. A near miss makes worse motion than no end frame.';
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

/** Above the clip action: whether the next clip ends on the end frame. Only an approved, current end frame is sent with the clip. */
function EndFrameNote({ view }: { view: ShotView }) {
  const end = view.endKeyframe;
  // end frames stay optional: the clip may run without one, but the user should know it then ignores the end position
  if (!end) return <p className="text-12 text-fg-3">This shot has an end position. If the clip should end on it, draw and approve the end frame first.</p>;
  if (view.endKeyframeDismissed) return <p className="text-12 text-fg-3">End frame v{end.version} is not used. The clip runs without an end frame.</p>;
  if (end.staleAt !== null) return null;
  const approved = view.shot.approvedEndKeyframeAssetId;
  const inUse = view.endKeyframes.find((asset) => asset.id === approved && asset.staleAt === null);
  if (inUse) return <p className="text-12 text-fg-3">The clip ends on end frame v{inUse.version}.{view.endKeyframeApproved ? '' : ` End frame v${end.version} waits for review.`}</p>;
  return <p className="text-12 text-fg-3">End frame v{end.version} is not approved, so a new clip does not use it.</p>;
}

/**
 * The shot's frame: the keyframe still, or its clip once one exists. The clip shown is the one under review, else the one in
 * use, so picking a version in the history plays that version. Without a playable clip the still stays and says why.
 */
function ShotMedia({ view, total, end }: { view: ShotView; total: number; end: boolean }) {
  const { shot, keyframe } = view;
  // null until the user picks: then a shot whose keyframe is settled opens on its clip, and one with a keyframe to review on the still
  const [picked, setPicked] = useState<'keyframe' | 'clip' | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const candidate = view.pendingClip ?? view.clip;
  const playable = candidate && candidate.id !== broken ? candidate : null;
  const showClip = playable !== null && (picked ?? (view.keyframeApproved ? 'clip' : 'keyframe')) === 'clip';
  const note = playable ? null : candidate ? `Clip v${candidate.version} did not load, so the ${frameNoun(shot)} shows.` : missingClip(view);
  // the clip opens on the keyframe it was animated from, so nothing jumps when the video loads; older clips without one fall back
  const source = (playable?.metadata as { sourceAssetId?: unknown } | null)?.sourceAssetId;
  const poster = view.keyframes.find((a) => a.id === source) ?? view.keyframes.find((a) => a.id === shot.approvedKeyframeAssetId) ?? keyframe;
  const start = showClip ? <ClipPlayer key={playable.id} clip={playable} poster={poster} label={`Shot ${pad2(shot.ordinal)} clip v${playable.version}`} onError={() => setBroken(playable.id)} /> : (
    // beside an end frame the keyframe is the start frame, the word the end frame's hints use
    <ShotFrame view={view} total={total} width={mediaWidth} mark={keyframe ? `${end ? 'start frame' : 'keyframe'} v${keyframe.version}` : undefined} />
  );
  return (
    // with an end position the start and end frames sit side by side; the switch above picks only what the start side shows
    <div className="inspector-media" style={{ width: end ? mediaWidth * 2 + 12 : mediaWidth }}>
      {playable && (
        <div className="seg" role="radiogroup" aria-label="Show" style={end ? { width: mediaWidth } : undefined}>
          {(['keyframe', 'clip'] as const).map((kind) => (
            <label key={kind}>
              <input className="sr-only" type="radio" name={`${shot.id}-media`} value={kind} checked={showClip === (kind === 'clip')} onChange={() => setPicked(kind)} />
              {kind === 'clip' ? 'Clip' : 'Keyframe'}
            </label>
          ))}
        </div>
      )}
      {end ? <div className="inspector-frames">{showClip ? <div className="flex flex-col gap-2 flex-1 min-w-0">{start}</div> : start}<EndFrame view={view} width={mediaWidth} mark /></div> : start}
      {note && <p className="text-12 text-fg-3">{note}</p>}
    </div>
  );
}

/** The clip with the review player's controls: one play/pause button and the time, no native bar. Click the picture to play too. */
function ClipPlayer({ clip, poster, label, onError }: { clip: Asset; poster: Asset | null; label: string; onError: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const toggle = () => { const el = video.current; if (!el) return; if (el.paused) void el.play(); else el.pause(); };
  return (
    <>
      <div className="frame">
        <video ref={video} src={assetUrl(clip)} poster={poster ? assetUrl(poster) : undefined} preload="metadata" playsInline aria-label={label} onError={onError} onClick={toggle}
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />
        <span className="mk">clip v{clip.version}</span>
      </div>
      <div className="player-controls">
        <Button className="size-11 shrink-0 !px-0" onClick={toggle} aria-label={playing ? 'Pause clip' : 'Play clip'}>{playing ? <PauseIcon /> : <PlayIcon className="i fill" />}</Button>
        <span className="num text-12"><span className="text-fg" aria-live="off">{timecode(time)}</span><span className="text-fg-3"> / {timecode(clip.durationSeconds ?? 0)}</span></span>
      </div>
    </>
  );
}

/** Beside an end position the keyframe is the start frame, the word the end frame's hints use. */
const frameNoun = (shot: ShotView['shot']) => shot.content.endState ? 'start frame' : 'keyframe';

/** Why a shot has no clip to play, in the order its steps run. */
function missingClip({ active, failure, keyframe, keyframeApproved, shot }: ShotView): string {
  const noun = frameNoun(shot);
  if (active?.job.type === 'clip') return `Clip ${active.item.status}. The ${noun} shows until it lands.`;
  if (failure?.job.type === 'clip' && failure.item.error?.contentRejected) return 'The clip was rejected by the provider’s content check.';
  if (failure?.job.type === 'clip') return `The clip failed, so the ${noun} shows. Retry it below.`;
  if (!keyframe) return `No clip yet. Draw a ${noun} first.`;
  if (!keyframeApproved) return `No clip yet. Approve the ${noun}, then animate it.`;
  return `No clip yet. Animate the approved ${noun} to make one.`;
}
