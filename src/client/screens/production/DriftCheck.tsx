import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { clipCheckOutdated, KEYFRAME_FIX_INSTRUCTION_MAX, type Asset, type DriftCheck, type EstimateResponse, type ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { Link } from '../../route';
import { Button } from '../../ui/Button';
import { AlertIcon, CheckIcon, LockIcon } from '../../ui/icons';
import { estimateLabel, paidLock, type ShotView } from './model';

/**
 * The model's check of a shot's keyframe, end frame, or clip against the shot (`Asset.driftCheck`). It is advice: it never
 * blocks an approval or a cut, and the check of an asset the shot no longer uses never shows (the board already names it stale).
 */
export type DriftSubject = 'keyframe' | 'end_keyframe' | 'clip';
type Verdict = NonNullable<DriftCheck['verdict']>;

/**
 * The asset of `subject` the shot shows now, and its check; null when there is none or it is stale. `outdated`: a clip check
 * judged against an end position, later shots, or cast references the shot no longer has, whose verdict is not shown as current.
 */
export function currentCheck(view: ShotView, subject: DriftSubject): { asset: Asset; check: DriftCheck | null; outdated: boolean } | null {
  if (view.stale) return null;
  // the clip shown is the one under review, else the approved one, as the inspector's player picks; an end frame shows only
  // while the shot has an end position
  const asset = subject === 'keyframe' ? view.keyframe : subject === 'end_keyframe' ? (view.shot.content.endState ? view.endKeyframe : null) : view.pendingClip ?? view.clip;
  if (!asset || asset.staleAt !== null) return null;
  if (asset === view.clip && !view.pendingClip && !view.clipCurrent) return null;
  return { asset, check: asset.driftCheck, outdated: subject === 'clip' && clipCheckOutdated(asset.driftCheck, { shot: view.shot.content, later: view.later, castReferenceIds: view.castReferenceIds }) };
}

const SUBJECT_NAME = { keyframe: 'Keyframe', end_keyframe: 'End frame', clip: 'Clip' } as const;
const subjectName = (subject: DriftSubject) => SUBJECT_NAME[subject];

/** The header of a done check, and the card marker's accessible name. */
export function verdictTitle(subject: DriftSubject, verdict: Verdict): string {
  if (verdict === 'review') return subject === 'clip' ? 'Check the action' : subject === 'end_keyframe' ? 'Check the end position' : 'Check the keyframe action';
  return `${subjectName(subject)} ${verdict === 'differs' ? 'differs from' : 'matches'} the shot`;
}

/** A done check that asks for a look: `differs`, or `review` when only the action is unclear. Matches and other states show nothing on the card. */
export function cardDrift(view: ShotView): { subject: DriftSubject; verdict: 'differs' | 'review'; text: string; title: string }[] {
  return (['keyframe', 'end_keyframe', 'clip'] as const).flatMap((subject) => {
    const current = currentCheck(view, subject);
    const verdict = current?.outdated ? null : current?.check;
    if (verdict?.state !== 'done' || (verdict.verdict !== 'differs' && verdict.verdict !== 'review')) return [];
    const differs = verdict.verdict === 'differs';
    const text = subject === 'clip' ? (differs ? 'differs' : 'check action')
      : subject === 'end_keyframe' ? (differs ? 'end frame differs' : 'check end frame')
      : differs ? 'keyframe differs' : 'check keyframe';
    return [{ subject, verdict: verdict.verdict, text, title: verdictTitle(subject, verdict.verdict) }];
  });
}

/** One priced action the panel offers: the inspector's own keyframe or clip generate, with its estimate and lock. */
export type DriftAction = { label: string; estimate: string | undefined; disabled: boolean; onClick: () => void };

/**
 * "Fix with edit" on a keyframe or end frame that differs: a new version edited from this one by an instruction, for a
 * defect a redraw repeats. `prefill` is written from the findings (`keyframeFixInstruction`); the user may change it before it runs.
 */
export type FixAction = { prefill: string; estimate: (instruction: string) => Promise<EstimateResponse>; run: (instruction: string) => void; disabled: boolean };

type Props = {
  subject: DriftSubject;
  asset: Asset;
  check: DriftCheck | null;
  /** "Redraw keyframe" (or "Redraw end frame" on an end frame): the inspector's generate of that frame; null when it cannot run here. */
  redraw: DriftAction | null;
  /** "Fix with edit" of this keyframe or end frame; null on a clip. */
  fix?: FixAction | null;
  /** "New clip": the inspector's clip generate; null when the keyframe is not approved. */
  reclip: DriftAction | null;
  /**
   * The on-demand check: of a clip (`clip-checks`) unchecked, failed, or outdated, or of an end frame (`end-keyframe-checks`)
   * unchecked or failed, as end frames drawn before they were checked are; null on a keyframe.
   */
  recheck: { estimate: () => Promise<EstimateResponse>; run: () => void } | null;
  provider: ProviderMode;
  spend: SpendSummary;
  busy: boolean;
  /** A check job item of this subject for this shot is queued or running. */
  checking: boolean;
  /** The shot editor at this shot, when the shot has no end position yet; null when it has one. */
  endPositionHref?: string | null;
  /** The check judged another end position, other later shots, or other cast references than the shot has now (`clipCheckOutdated`). */
  outdated?: boolean;
};

/**
 * The clip did not end where the action says: `not_shown` or `staging_wrong` (src/server/pipeline/drift-check.ts `ACTION_TEXT.clip`; the
 * finding keeps only its words). An end position lets the shot draw an end frame for the clip to end on.
 */
const ENDS_WRONG = ['Not visible:', 'Wrong place or direction:', 'The written action is not visible.', 'The action happens in the wrong place or direction.'];
const endsWrong = (finding: NonNullable<DriftCheck['findings']>[number]) =>
  finding.kind === 'action' && finding.source === 'clip' && ENDS_WRONG.some((words) => finding.text.startsWith(words));

/** Why a skipped check was skipped, as one line; null when the check was not skipped. */
export function skippedNote(asset: Asset, check: DriftCheck | null): string | null {
  if (check?.state !== 'skipped') return null;
  return `Not checked${asset.provider === 'mock' ? ': free preview.' : check.reason ? `: ${check.reason.replace(/\.?$/, '.')}` : '.'}`;
}

const footer: Record<DriftSubject, string> = {
  clip: 'A model checked 3 frames. It can be wrong.',
  keyframe: 'A model checked the keyframe. It can be wrong.',
  end_keyframe: 'A model checked the end frame beside the start frame. It can be wrong.',
};
const RECHECK_LABEL = { clip: 'Check clip', end_keyframe: 'Check end frame' } as const;

/** Under the shot's media in the inspector: the verdict, its findings, what the model saw, and the step that fixes it. */
export function DriftPanel({ subject, asset, check, redraw, reclip, fix = null, recheck, provider, spend, busy, checking, endPositionHref, outdated = false }: Props) {
  const label = `${subjectName(subject)} v${asset.version} check`;
  // a skipped check is a note, not a panel: the inspector shows it once per shot (`skippedNote`)
  if (check?.state === 'skipped') return null;
  // a running check job replaces an unchecked or failed state, and offers nothing to start
  if (checking && (check === null || check.state === 'failed' || outdated)) return <Panel label={label} title="Checking" mark={<span className="d" />} />;
  if (check === null && !recheck) return null;
  if (check === null || check.state === 'failed') {
    // a keyframe has no check of its own to start: it is checked when it is made
    if (subject === 'keyframe') return check ? <Panel label={label} title="Check failed" mark={<AlertIcon className="i text-fg-3" />}>{check.reason && <p className="text-13 text-fg-2">{check.reason}</p>}</Panel> : null;
    return (
      <Panel label={label} title={check ? 'Check failed' : 'Not checked'} mark={check ? <AlertIcon className="i text-fg-3" /> : <span className="d" />}>
        {check && <p className="text-13 text-fg-2">{check.reason ?? 'No reason was recorded.'}</p>}
        {recheck && <RecheckAction key={asset.id} recheck={recheck} provider={provider} spend={spend} busy={busy} label={RECHECK_LABEL[subject]} />}
      </Panel>
    );
  }
  // the verdict judged an end position the shot no longer has: it is not shown, so it cannot read as current
  if (outdated) {
    return (
      <Panel label={label} title="Check out of date" mark={<span className="d" />}>
        <p className="text-13 text-fg-2">The end position changed after this check.</p>
        {recheck && <RecheckAction key={asset.id} recheck={recheck} provider={provider} spend={spend} busy={busy} label="Check again" />}
      </Panel>
    );
  }
  const verdict = check.verdict ?? 'matches';
  const findings = check.findings ?? [];
  // a defect that starts in the keyframe needs a new keyframe first; a new clip from the same keyframe repeats it
  const fromKeyframe = findings.some((finding) => finding.source === 'keyframe');
  const actions = verdict === 'matches' ? [] : subject !== 'clip' ? [redraw] : fromKeyframe ? [redraw, reclip] : [reclip];
  // a keyframe or end frame the check found different can also be edited: a redraw repeats a defect the image model keeps drawing
  const offerFix = subject !== 'clip' && verdict === 'differs' && fix ? fix : null;
  const offerEnd = subject === 'clip' && verdict === 'differs' && endPositionHref && findings.some(endsWrong) ? endPositionHref : null;
  const mark = verdict === 'differs' ? <AlertIcon className="i text-amber" /> : verdict === 'review' ? <span className="d" /> : <CheckIcon className="i text-lime" />;
  return (
    <Panel label={label} title={verdictTitle(subject, verdict)} mark={mark} verdict={verdict}>
      {findings.length > 0 && <ul className="drift-findings">{findings.map((finding, index) => <li key={index}>{finding.text}</li>)}</ul>}
      {check.observed && <p className="text-13 text-fg-2">Seen: {check.observed}</p>}
      {check.wardrobe?.state === 'failed' && <p className="text-13 text-fg-2">{check.wardrobe.reason ?? 'The wardrobe check failed.'} Clothing was not compared with the cast pictures.</p>}
      {offerEnd && (
        <div className="flex flex-col items-start gap-1">
          <p className="text-13 text-fg-2">Write where the action ends. The shot can then draw an end frame for the clip to end on.</p>
          <Link href={offerEnd} className="btn text sm -ml-2 no-underline">Add end position</Link>
        </div>
      )}
      {(actions.some(Boolean) || offerFix) && (
        <div className="flex flex-wrap gap-2">
          {actions.map((action) => action && (
            <Button key={action.label} size="sm" estimate={action.estimate} disabled={busy || action.disabled} onClick={action.onClick}>{action.label}</Button>
          ))}
          {offerFix && <FixWithEdit key={asset.id} fix={offerFix} noun={subject === 'end_keyframe' ? 'end frame' : 'keyframe'} version={asset.version} provider={provider} spend={spend} busy={busy} />}
        </div>
      )}
      <p className="text-12 text-fg-3">{footer[subject]}</p>
    </Panel>
  );
}

function Panel({ label, title, mark, verdict, children }: { label: string; title: string; mark: ReactNode; verdict?: Verdict; children?: ReactNode }) {
  return (
    <section className="drift" aria-label={label} data-verdict={verdict}>
      <h3 className="drift-h"><span className="drift-mark" aria-hidden="true">{mark}</span>{title}</h3>
      {children}
    </section>
  );
}

/**
 * "Fix with edit": prices the edit with its instruction first, as every paid action does, and opens the instruction to
 * change before it runs. The server refuses an instruction that the provider's content check rejected before; that refusal
 * is the lock line of the open editor, and holds "Run edit", until the instruction changes and is priced again.
 */
function FixWithEdit({ fix, noun, version, provider, spend, busy }: { fix: FixAction; noun: string; version: number; provider: ProviderMode; spend: SpendSummary; busy: boolean }) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState(fix.prefill);
  const [estimate, setEstimate] = useState<{ instruction: string; answer: EstimateResponse } | null>(null);
  // the board builds its actions on every render: the newest one asks, and only a new instruction or spend asks again
  const ask = useRef(fix.estimate);
  useLayoutEffect(() => { ask.current = fix.estimate; });
  const text = instruction.trim();
  useEffect(() => {
    if (!text || text.length > KEYFRAME_FIX_INSTRUCTION_MAX) return;
    let live = true;
    // typing waits for a pause before it asks again
    const timer = setTimeout(() => void ask.current(text).then((answer) => { if (live) setEstimate({ instruction: text, answer }); }, () => undefined), 300);
    return () => { live = false; clearTimeout(timer); };
  }, [text, spend.settledUsdMicros, spend.reservedUsdMicros]);
  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  const current = estimate?.instruction === text ? estimate.answer : null;
  const tooLong = text.length > KEYFRAME_FIX_INSTRUCTION_MAX;
  // the cap holds every edit; a refusal of this instruction holds only "Run edit", so the editor still opens to change it
  const capLock = paidLock(spend, provider, current?.maxReservationUsdMicros ?? null);
  const lock = current?.blockedReason ?? capLock;
  const price = estimateLabel(current, provider);
  if (!open) {
    return <Button size="sm" estimate={price} disabled={busy || fix.disabled || Boolean(capLock)} title={capLock ?? undefined} onClick={() => setOpen(true)}>Fix with edit</Button>;
  }
  return (
    <div className="field basis-full mt-1">
      <label className="flabel" htmlFor={id}>Edit instruction<span className="opt num">{text.length} / {KEYFRAME_FIX_INSTRUCTION_MAX}</span></label>
      <textarea ref={field} id={id} className="input" rows={4} value={instruction} onChange={(event) => setInstruction(event.target.value)}
        aria-invalid={tooLong || !text || undefined} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`} className="help">Edits {noun} v{version} with the cast and prop references. It makes a new version to review and check; v{version} stays.</p>
      {lock && <p className="lock-reason"><LockIcon className="i size-3.5" />{lock}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" estimate={price} disabled={busy || fix.disabled || !text || tooLong || !current || Boolean(lock)}
          onClick={() => { setOpen(false); fix.run(text); }}>Run edit</Button>
        <Button size="sm" variant="text" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}

/** "Check clip", "Check end frame", or "Check again": asks the estimate route for its price first, as every paid action does; a refusal names its reason. */
function RecheckAction({ recheck, provider, spend, busy, label }: { recheck: NonNullable<Props['recheck']>; provider: ProviderMode; spend: SpendSummary; busy: boolean; label: string }) {
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const { estimate: ask } = recheck;
  useEffect(() => {
    let live = true;
    void ask().then((answer) => { if (live) setEstimate(answer); }, () => undefined);
    return () => { live = false; };
  }, [ask, spend.settledUsdMicros, spend.reservedUsdMicros]);
  const lock = estimate?.blockedReason ?? paidLock(spend, provider, estimate?.maxReservationUsdMicros ?? null);
  return (
    <>
      {lock && <p className="lock-reason"><LockIcon className="i size-3.5" />{lock}</p>}
      <div className="flex"><Button size="sm" estimate={estimateLabel(estimate, provider)} disabled={busy || !estimate || Boolean(lock)} onClick={recheck.run}>{label}</Button></div>
    </>
  );
}
