import { useEffect, useRef, useState } from 'react';
import type { Asset, BibleInput, ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { assetUrl, type Estimate, type ShotEdit } from '../../data/production';
import { Button } from '../../ui/Button';
import { Field } from '../../ui/Field';
import { AlertIcon, CrossIcon, LockIcon, RefreshIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { ledgerPopoverId, usd } from '../../ui/SpendMeter';
import { castChips, estimateLabel, locationLabel, modelLabel, pad2, paidLock, seconds, type ShotView } from './model';
import { ShotFrame } from './ShotCard';

export type InspectorActions = {
  generate: (type: 'keyframes' | 'clips') => void;
  estimate: (type: 'keyframes' | 'clips') => Promise<Estimate>;
  useVersion: (asset: Asset) => void;
  update: (edit: ShotEdit) => void;
};

type Props = {
  view: ShotView;
  index: number;
  total: number;
  provider: ProviderMode;
  spend: SpendSummary;
  bible: BibleInput;
  busy: boolean;
  onClose: () => void;
  actions: InspectorActions;
};

/** micro-dollar costs under a cent keep three places: a keyframe is $0.009, not $0.01 */
const cost = (micros: number) => (micros % 10_000 === 0 ? usd(micros) : `$${(micros / 1_000_000).toFixed(3)}`);

/** Shot inspector: the one place to read a shot's state, edit its prompts, and run its next paid call. */
export function Inspector({ view, index, total, provider, spend, bible, busy, onClose, actions }: Props) {
  const { shot, keyframe, clip, failure, active } = view;
  const heading = useRef<HTMLHeadingElement>(null);
  const [subtitleLength, setSubtitleLength] = useState<number | null>(null);
  const [shown, setShown] = useState(shot.id);
  if (shown !== shot.id) { setShown(shot.id); setSubtitleLength(null); }
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [shot.id]);

  const location = locationLabel(bible, shot.content.locationSlug);
  const cast = castChips(bible);
  // shortcut: generation is the $0 stand-in; the estimate route prices these when slice 3b lands
  const clipEstimate = 0;
  const keyframeEstimate = 0;
  // the server's blockedReason is the lock; the local check covers the moment before the estimate answers
  const nextType = keyframe ? 'clips' : 'keyframes';
  const [blocked, setBlocked] = useState<{ shotId: string; reason: string | null } | null>(null);
  const { estimate } = actions;
  useEffect(() => {
    let live = true;
    void estimate(nextType).then((result) => { if (live) setBlocked({ shotId: shot.id, reason: result.blockedReason ?? null }); }, () => undefined);
    return () => { live = false; };
  }, [estimate, nextType, shot.id, spend.settledUsdMicros, spend.reservedUsdMicros]);
  const lock = blocked?.shotId === shot.id ? blocked.reason : paidLock(spend, provider, clipEstimate);
  const error = failure?.item.error ?? null;
  const castRefs = shot.content.castSlugs.map((slug) => cast.find((c) => c.slug === slug)).filter((c) => c !== undefined);

  return (
    <aside className="inspector" aria-labelledby={`${shot.id}-h`}>
      <div className="inspector-h">
        <div className="flex flex-col gap-1 min-w-0">
          <h2 id={`${shot.id}-h`} ref={heading} tabIndex={-1} className="serif text-22 font-normal focus-visible:shadow-none">Shot {pad2(shot.ordinal)}</h2>
          <span className="text-12 text-fg-3 num">{seconds(shot.durationSeconds)} · {shot.content.framing}{location && ` · ${location}`}</span>
        </div>
        <span className="text-12 text-fg-3 num ml-auto">{index + 1} of {total}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close inspector (Esc)"><CrossIcon /></button>
      </div>

      <div className="inspector-b">
        {error && (
          <div className="err-block" role="alert">
            <p className="flex items-center gap-2 font-semibold text-fg"><AlertIcon className="i text-red-text" />{error.title}</p>
            <p className="text-13 text-fg-2">
              {error.cause}{error.requestId && <> Request <span className="font-mono text-12">{error.requestId}</span>.</>}{' '}
              {error.mayHaveBeenCharged
                ? <><strong className="text-fg">It may have been charged.</strong> {usd(error.heldUsdMicros)} stays reserved until fal confirms, then it settles or is released.</>
                : <>It was not charged: {usd(error.heldUsdMicros)} was released.</>}
            </p>
            <p className="text-12 text-fg-3">{keyframe ? `Keyframe v${keyframe.version} and your prompts are unchanged.` : 'Your prompts are unchanged.'}</p>
          </div>
        )}

        <div className="flex gap-4 items-start">
          <ShotFrame view={view} total={total} width={160} mark={keyframe ? `keyframe v${keyframe.version}` : undefined} />
          <dl className="inspector-facts">
            <div><dt>Keyframe</dt><dd>{keyframe
              ? <StatusMarker tone={view.keyframeApproved ? 'approved' : 'draft'}>{`v${keyframe.version} ${view.keyframeApproved ? 'approved' : 'needs review'}`}</StatusMarker>
              : <StatusMarker tone="draft">none yet</StatusMarker>}</dd></div>
            <div><dt>Clip</dt><dd>{active ? <StatusMarker tone={active.item.status === 'queued' ? 'queued' : active.item.status === 'downloading' ? 'downloading' : 'generating'}>{active.item.status}</StatusMarker>
              : error ? <StatusMarker tone="failed">{`${error.mayHaveBeenCharged ? 'timed out' : 'rejected'} · attempt ${failure!.job.attempt}`}</StatusMarker>
              : clip ? <StatusMarker tone="complete">{`v${clip.version} in use`}</StatusMarker>
              : <StatusMarker tone="draft">not generated</StatusMarker>}</dd></div>
            <div><dt>References used</dt><dd className="flex flex-col gap-1">
              {castRefs.length === 0 && location === null ? <span className="text-12 text-fg-3">none</span> : null}
              {castRefs.map((c) => <span key={c.slug} className="ref"><span className="swatch" style={{ background: c.color }} aria-hidden="true" />{c.name}</span>)}
              {location && <span className="ref"><span className="swatch bg-ink-3" aria-hidden="true" />{location}</span>}
            </dd></div>
            {view.keyframes.length > 1 && <div><dt>Versions</dt><dd className="flex gap-2">
              {[...view.keyframes].reverse().map((asset) => (
                <img key={asset.id} src={assetUrl(asset)} alt={`keyframe v${asset.version}`} className="version" data-current={asset.id === keyframe?.id || undefined} />
              ))}
            </dd></div>}
          </dl>
        </div>

        <Field label="Subtitle" aside={<span className="num">{subtitleLength ?? (shot.content.subtitle ?? '').length} / 84</span>}>
          {(control) => <EditOnBlur key={shot.id} {...control} className="input serif text-16" maxLength={84} value={shot.content.subtitle ?? ''} onDraft={(draft) => setSubtitleLength(draft.length)} onSave={(subtitle) => actions.update({ subtitle })} />}
        </Field>
        <Field label="Image prompt">
          {(control) => <EditOnBlur key={shot.id} {...control} multiline className="input font-mono text-12" value={shot.content.imagePrompt} onSave={(imagePrompt) => actions.update({ imagePrompt })} />}
        </Field>
        <Field label="Motion prompt">
          {(control) => <EditOnBlur key={shot.id} {...control} multiline className="input font-mono text-12" value={shot.content.motionPrompt} onSave={(motionPrompt) => actions.update({ motionPrompt })} />}
        </Field>

        <section aria-label="History" className="flex flex-col">
          <h3 className="text-12 text-fg-3 font-normal pb-2 border-b border-line">History</h3>
          {[...view.clips, ...view.keyframes].map((asset) => {
            const inUse = asset.id === shot.approvedClipAssetId || asset.id === shot.approvedKeyframeAssetId;
            return (
              <div key={asset.id} className="history-row num">
                <span className="text-fg">{asset.kind} v{asset.version}</span>
                <span className="text-fg-3 ellip">{modelLabel(asset.model)}{asset.seed !== null && ` · seed ${asset.seed}`}</span>
                <span className="text-fg-3">{cost(asset.costUsdMicros)}</span>
                {inUse ? <StatusMarker tone="approved">in use</StatusMarker>
                  : <Button variant="text" size="sm" className="-mr-2" onClick={() => actions.useVersion(asset)} aria-label={`Use ${asset.kind} v${asset.version}`}>Use this version</Button>}
              </div>
            );
          })}
        </section>
      </div>

      <div className="inspector-f">
        {lock && <p className="lock-reason"><LockIcon className="i size-3.5" />{lock}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {error || lock ? (
            <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>
          ) : (
            <Button variant="text" estimate={estimateLabel(keyframeEstimate, provider)} onClick={() => actions.generate('keyframes')} disabled={busy || Boolean(paidLock(spend, provider, keyframeEstimate))}>New keyframe</Button>
          )}
          <PrimaryAction view={view} provider={provider} estimate={clipEstimate} lock={lock} busy={busy} actions={actions} />
        </div>
      </div>
    </aside>
  );
}

function PrimaryAction({ view, provider, estimate, lock, busy, actions }: { view: ShotView; provider: ProviderMode; estimate: number; lock: string | null; busy: boolean; actions: InspectorActions }) {
  const { keyframe, clip, failure, active, shot } = view;
  if (active) return <Button variant="primary" busy>{active.item.status === 'queued' ? 'In queue' : active.job.type === 'clips' ? 'Animating' : 'Drawing'}</Button>;
  if (keyframe && !view.keyframeApproved) {
    return <Button variant="primary" estimate="$0" disabled={busy} onClick={() => actions.useVersion(keyframe)}>Approve keyframe v{keyframe.version}</Button>;
  }
  if (!keyframe) return <Button variant="primary" estimate={estimateLabel(estimate, provider)} disabled={busy || Boolean(lock)} onClick={() => actions.generate('keyframes')}>{lock && <LockIcon />}Draw keyframe</Button>;
  const label = failure ? 'Retry clip' : clip ? `New clip ${seconds(shot.durationSeconds)}` : `Animate ${seconds(shot.durationSeconds)}`;
  return (
    <Button variant="primary" estimate={estimateLabel(estimate, provider)} disabled={busy || Boolean(lock)} onClick={() => actions.generate('clips')}>
      {lock ? <LockIcon /> : failure && <RefreshIcon />}{label}
    </Button>
  );
}

type EditProps = { id: string; 'aria-invalid': boolean; 'aria-describedby'?: string; className: string; value: string; maxLength?: number; multiline?: boolean; onDraft?: (value: string) => void; onSave: (value: string) => void };

/**
 * Local draft; saves on blur when changed (one write). An unsaved draft is guarded: closing the inspector or leaving
 * the screen saves it, and reloading or closing the tab asks first.
 */
function EditOnBlur({ value, onSave, onDraft, multiline = false, ...rest }: EditProps) {
  const [draft, setDraft] = useState(value);
  const [from, setFrom] = useState(value);
  if (from !== value) { setFrom(value); setDraft(value); } // another shot, or a save landed
  const saved = useRef<string | null>(null); // the draft already sent, so a blur and an unmount never write it twice
  const pending = useRef({ draft, value, onSave });
  pending.current = { draft, value, onSave };
  const dirty = draft !== value;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  // unmount (Esc, another shot, route change) does not blur the field, so save the draft here
  useEffect(() => () => {
    const { draft: last, onSave: save } = pending.current;
    if (last !== saved.current && last !== pending.current.value) save(last);
  }, []);
  const common = { ...rest, value: draft, onBlur: () => { if (draft !== value && draft !== saved.current) { saved.current = draft; onSave(draft); } } };
  const change = (next: string) => { setDraft(next); onDraft?.(next); };
  return multiline
    ? <textarea {...common} rows={4} onChange={(event) => change(event.target.value)} />
    : <input {...common} onChange={(event) => change(event.target.value)} />;
}
