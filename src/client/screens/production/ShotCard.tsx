import { CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors';
import { useId } from 'react';
import { onScreenCaption, referenceSlugs, type ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { assetUrl } from '../../data/production';
import { CheckIcon, LockIcon } from '../../ui/icons';
import { Chip } from '../../ui/Tag';
import { StatusMarker } from '../../ui/StatusMarker';
import { cardDrift } from './DriftCheck';
import { clock, pad2, paidLock, seconds, type CastChip } from './model';
import type { ShotView } from '../../../shared/progress';

/**
 * HOOK on the first shot of the timeline, CLIFFHANGER on the last: the script puts them there. By position, never by the shot's
 * number; the board cards, the review strip, and the delivery checks all read this.
 */
export const shotTag = (index: number, total: number) => (index === 0 ? 'hook' : index === total - 1 ? 'cliffhanger' : null);

/** Other clips of the shot: retries of the same keyframe, and redos made from an earlier keyframe (its source changed). */
export function clipHistory({ clip, clips }: Pick<ShotView, 'clip' | 'clips'>) {
  const source = (asset: { metadata: unknown }) => (asset.metadata as { sourceAssetId?: unknown } | null)?.sourceAssetId;
  const retries = clip ? clips.filter((c) => source(c) === source(clip)).length - 1 : 0;
  return { retries, redos: Math.max(0, clips.length - 1 - retries) };
}

/** The keyframe as a 9:16 frame with its corner mark and ordinal/duration overlay; the scan line while it generates. */
export function ShotFrame({ view, total, width, mark }: { view: ShotView; total: number; width: number; mark?: string }) {
  const { shot, keyframe } = view;
  // an end frame job shows on the end frame, not on the start keyframe
  const { active, failure } = startWork(view);
  const tag = shotTag(view.index, total);
  const generating = active?.item.status === 'generating';
  const corner = mark ?? (failure ? `${failure.job.type === 'clip' ? 'clip' : 'keyframe'} failed`
    : generating ? (active.job.type === 'clip' ? 'animating' : 'drawing')
    : active?.item.status === 'downloading' ? 'downloading'
    : tag ? tag.toUpperCase() : keyframe?.provider === 'mock' ? 'free preview' : null);
  const red = !mark && (Boolean(failure) || corner === 'HOOK' || corner === 'CLIFFHANGER');
  return (
    <div className={['frame', generating && 'scan generating', failure && 'failed'].filter(Boolean).join(' ')} style={{ width }}>
      {keyframe
        ? <img src={assetUrl(keyframe)} alt={`Shot ${pad2(shot.ordinal)} keyframe v${keyframe.version}: ${shot.content.subtitle ?? shot.content.action}`} />
        : <span className="frame-empty-label">no keyframe</span>}
      {corner && <span className={red ? 'mk red' : 'mk'}>{corner}</span>}
      <span className="ov num" aria-hidden="true"><span>{pad2(shot.ordinal)}</span><span>{seconds(shot.durationSeconds)}</span></span>
    </div>
  );
}

const startWork = ({ active, failure }: ShotView) => ({
  active: active?.job.type === 'end_keyframe' ? null : active,
  failure: failure?.job.type === 'end_keyframe' ? null : failure,
});

/** The end frame is part of the shot only while it has an end position: without one there is no end frame to show. */
export const showsEndFrame = (view: ShotView) => Boolean(view.shot.content.endState);

/**
 * The shot's end frame (`end_keyframe`): the newest one under review, else the approved one, with the scan line while one is drawn.
 * `mark`: the corner label in the inspector; the board's small tile has none.
 */
export function EndFrame({ view, width, mark }: { view: ShotView; width?: number; mark: boolean }) {
  const { shot, endKeyframe, active, failure } = view;
  const generating = active?.job.type === 'end_keyframe' && active.item.status === 'generating';
  const failed = failure?.job.type === 'end_keyframe';
  // a stale end frame dims and says so, so it never reads as the one the clip ends on
  const stale = !generating && !failed && endKeyframe !== null && endKeyframe.staleAt !== null;
  const corner = failed ? 'end frame failed' : generating ? 'drawing' : endKeyframe ? `end frame v${endKeyframe.version}${stale ? ' stale' : view.endKeyframeDismissed ? ' not used' : ''}` : null;
  return (
    <div className={['frame', generating && 'scan generating', failed && 'failed', stale && 'stale'].filter(Boolean).join(' ')} style={width ? { width } : undefined}>
      {endKeyframe
        ? <img src={assetUrl(endKeyframe)} alt={`Shot ${pad2(shot.ordinal)} end frame v${endKeyframe.version}${stale ? ' (stale)' : ''}: ${shot.content.endState ?? ''}`} />
        : mark && <span className="frame-empty-label">no end frame</span>}
      {mark && corner && <span className={failed ? 'mk red' : stale ? 'mk stale' : 'mk'}>{corner}</span>}
    </div>
  );
}

/** Cast chips in wardrobe color, with neutral chips for props. */
export function CastChips({ slugs, cast }: { slugs: string[]; cast: CastChip[] }) {
  return (
    <span className="flex gap-1 flex-none">
      {slugs.map((slug) => {
        const member = cast.find((c) => c.slug === slug);
        if (!member) return null;
        if (!member.color) return <Chip key={slug} label={member.initials} title={member.name} />;
        const light = parseInt(member.color.slice(1, 3), 16) > 0x99;
        return <span key={slug} className="chip" style={{ background: member.color, color: light ? 'var(--ink)' : 'var(--paper)' }} title={member.name}>{member.initials}</span>;
      })}
    </span>
  );
}

/**
 * A newer version that waits for review while an approved one is in use: the card shows the shot as the episode has it, and the
 * waiting version only by name. Null when nothing is in use yet (then the new version is the shot's only one) or nothing waits.
 */
export function inUse(view: ShotView): { view: ShotView; waiting: string } | null {
  const approvedKeyframe = view.keyframes.find((asset) => asset.id === view.shot.approvedKeyframeAssetId);
  if (view.keyframe && !view.keyframeApproved && approvedKeyframe) return { view: { ...view, keyframe: approvedKeyframe, keyframeApproved: true }, waiting: `keyframe v${view.keyframe.version} waiting` };
  if (view.pendingClip && view.clip) return { view: { ...view, pendingClip: null }, waiting: `clip v${view.pendingClip.version} waiting` };
  return null;
}

/** `sharedNote`: the note most shots repeat, which the board shows once; a card shows only a note of its own. `candidate`: picked for review, so the card shows the waiting version. */
type Props = { view: ShotView; total: number; cast: CastChip[]; provider: ProviderMode; spend: SpendSummary; now: number; selected: boolean; sharedNote: string | null; candidate?: boolean; onOpen: () => void };

/** One shot on the contact sheet: the action as its headline, then its line of dialogue. The whole card is one button that opens the inspector. */
export function ShotCard({ view: latest, total, cast, provider, spend, now, selected, sharedNote, candidate, onOpen }: Props) {
  const used = candidate || latest.active || latest.failure ? null : inUse(latest);
  const view = used?.view ?? latest;
  const { shot } = view;
  const base = cardStatus(view, provider, spend, now);
  const status: CardStatus = used ? { ...base, right: { text: used.waiting, waiting: true } } : base;
  const noteId = useId();
  const note = shot.content.continuityNotes === sharedNote ? null : shot.content.continuityNotes;
  const line = onScreenCaption(shot.content);
  const drift = cardDrift(view);
  // a shot with an end position shows its end frame as a small tile inset in the start frame; before one exists, an empty "end" tile marks it
  const endTile = showsEndFrame(view);
  const end = view.endKeyframe;
  const endLabel = !endTile ? '' : !end ? ', end position, no end frame yet'
    : `, end frame v${end.version}${end.staleAt !== null ? ' stale' : view.endKeyframeApproved ? '' : view.endKeyframeDismissed ? ' not used' : ' needs review'}`;
  return (
    <button type="button" className="shot-card" data-shot={shot.id} aria-pressed={selected} data-failed={view.failure ? true : undefined} onClick={onOpen} aria-describedby={note ? noteId : undefined}
      aria-label={`Shot ${pad2(shot.ordinal)}, ${seconds(shot.durationSeconds)} ${shot.content.framing}. ${status.left.text}${status.right ? `, ${status.right.text}` : ''}${drift.map((marker) => `, ${marker.title}`).join('')}${endLabel}`}>
      <span className="frames">
        <ShotFrame view={view} total={total} width={96} />
        {/* the end frame check's verdict outlines the tile as the card's marker names it */}
        {endTile && <span className="end-tile" data-empty={end || view.active?.job.type === 'end_keyframe' ? undefined : true} data-verdict={drift.find((marker) => marker.subject === 'end_keyframe')?.verdict} aria-hidden="true">
          <EndFrame view={view} mark={false} /><span className="end-label">end</span>
        </span>}
      </span>
      <span className="meta">
        <span className="head">
          {/* the frame's overlay already shows the shot number and length */}
          {/* one row on every card: the framing gives way, so the chips never wrap and push it down */}
          <span className="truncate min-w-0" title={shot.content.framing}>{shot.content.framing}</span>
          <span className="ml-auto flex-none"><CastChips slugs={referenceSlugs(shot.content)} cast={cast} /></span>
        </span>
        <span className="sub">{shot.content.action}</span>
        {/* the line the viewer reads, burned into the episode */}
        {line && <span className="line" title={line}>“{line}”</span>}
        {/* two lines on the card; the full note is the card's description and the hover title */}
        {note && <span className="note" id={noteId} title={note}>{note}</span>}
        <span className="foot">
          {/* the check's markers follow what they judge; the next step stays on the right */}
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
            <StatusMarker tone={status.left.tone}>{status.left.text}</StatusMarker>
            {drift.map((marker) => <span key={marker.subject} title={marker.title} className="inline-flex"><StatusMarker tone={marker.verdict === 'differs' ? 'warn' : 'draft'}>{marker.text}</StatusMarker></span>)}
          </span>
          {status.right?.waiting ? <StatusMarker tone="draft">{status.right.text}</StatusMarker>
            : status.right && <span className="next num" title={status.right.text}>{status.right.lock && <LockIcon className="i size-3.5" />}<span className="truncate">{status.right.text}</span></span>}
        </span>
      </span>
    </button>
  );
}

/** Review mode: picks the shot's ready version for the batch approval. A sibling laid over the card's frame corner (a button cannot hold a control), so the card never moves. */
export function ShotPick({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: () => void }) {
  return (
    <label className="shot-pick">
      <input type="checkbox" className="sr-only" aria-label={label} checked={checked} disabled={disabled} onChange={onChange} />
      <span className="box" aria-hidden="true"><CheckIcon /></span>
    </label>
  );
}

type CardStatus = { left: { tone: Parameters<typeof StatusMarker>[0]['tone']; text: string }; right: { text: string; lock?: boolean; waiting?: boolean } | null };

/** Footer: where the shot stands (left) and the next step (right). Paid prices live on the actions, which ask the estimate route. */
export function cardStatus(view: ShotView, provider: ProviderMode, spend: SpendSummary, now: number): CardStatus {
  const { active, failure, clip, keyframe, pendingClip } = view;
  if (active) {
    // the ledger reserves per job; the job row shows that amount, so a card names only mock work's $0
    const reserved = active.job.provider === 'mock' ? { text: '$0' } : null;
    const what = active.job.type === 'clip' ? 'clip' : active.job.type === 'end_keyframe' ? 'end frame' : 'keyframe';
    if (active.item.status === 'queued') return { left: { tone: 'queued', text: `queued ${active.position} of ${active.job.progressTotal}` }, right: reserved };
    if (active.item.status === 'downloading') return { left: { tone: 'downloading', text: 'downloading' }, right: reserved };
    return { left: { tone: 'generating', text: `${what} · ${clock(now - Date.parse(active.job.createdAt))}` }, right: reserved };
  }
  if (failure) {
    const { error } = failure.item;
    if (error?.contentRejected) return { left: { tone: 'failed', text: CONTENT_REJECTION_TITLE }, right: { text: 'open to edit shot' } };
    return {
      left: { tone: 'failed', text: `${failure.job.type === 'clip' ? 'clip' : failure.job.type === 'end_keyframe' ? 'end frame' : 'keyframe'} failed` },
      right: { text: error?.mayHaveBeenCharged ? 'reservation held' : `attempt ${failure.job.attempt} · not charged` },
    };
  }
  // a hint, not a control: the card opens the inspector, where the step starts
  const next = (verb: string) => (paidLock(spend, provider, null) ? { text: spend.paidDisabled ? 'paid paused' : 'paid stop', lock: true } : { text: `open to ${verb}${provider === 'mock' ? ' · $0' : ''}` });
  if (keyframe && !view.keyframeApproved) return { left: { tone: 'draft', text: `keyframe v${keyframe.version}` }, right: { text: 'needs review' } };
  if (pendingClip) return { left: { tone: 'draft', text: `clip v${pendingClip.version}` }, right: { text: 'needs review' } };
  const end = view.endKeyframe;
  if (showsEndFrame(view) && end && !view.endKeyframeApproved && !view.endKeyframeDismissed && end.staleAt === null) return { left: { tone: 'draft', text: `end frame v${end.version}` }, right: { text: 'needs review' } };
  if (view.stale) return { left: { tone: 'stale', text: 'source changed' }, right: next('redo') };
  // the server refuses the clip until a current end frame is approved, so the end frame is the next step, not the clip
  if (view.keyframeApproved && view.endFrameStale) return { left: { tone: 'stale', text: `end frame v${view.endFrameStale.version} stale` }, right: next('redraw end frame') };
  if (clip && !view.clipCurrent) return { left: { tone: 'stale', text: `clip v${clip.version} stale` }, right: next('redo') };
  if (clip) {
    // a clip redone after its keyframe changed is not a retry
    const { retries } = clipHistory(view);
    return { left: { tone: 'complete', text: `clip v${clip.version}` }, right: retries > 0 ? { text: `${retries} ${retries === 1 ? 'retry' : 'retries'}` } : null };
  }
  // the empty frame already says "no keyframe"
  if (!keyframe) return { left: { tone: 'draft', text: 'not started' }, right: next('draw') };
  return { left: { tone: 'approved', text: `keyframe v${keyframe.version}` }, right: next('animate') };
}
