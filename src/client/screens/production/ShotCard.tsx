import type { ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { assetUrl, estimateUsdMicros } from '../../data/production';
import { LockIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { usd } from '../../ui/SpendMeter';
import { clock, pad2, paidLock, seconds, type CastChip, type ShotView } from './model';

/** HOOK on the first shot, CLIFFHANGER on the last: the script puts them there. */
export const shotTag = (ordinal: number, total: number) => (ordinal === 1 ? 'hook' : ordinal === total ? 'cliffhanger' : null);

/** The keyframe as a 9:16 frame with its corner mark and ordinal/duration overlay; the scan line while it generates. */
export function ShotFrame({ view, total, width, mark }: { view: ShotView; total: number; width: number; mark?: string }) {
  const { shot, keyframe, active, failure } = view;
  const tag = shotTag(shot.ordinal, total);
  const generating = active?.item.status === 'generating';
  const corner = mark ?? (failure ? `${failure.job.type === 'clips' ? 'clip' : 'keyframe'} failed`
    : generating ? (active.job.type === 'clips' ? 'animating' : 'drawing')
    : active?.item.status === 'downloading' ? 'downloading'
    : tag ? tag.toUpperCase() : keyframe?.provider === 'mock' ? 'mock' : null);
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

/** Cast chips in wardrobe color; light wardrobes get ink text. */
export function CastChips({ slugs, cast }: { slugs: string[]; cast: CastChip[] }) {
  return (
    <span className="flex gap-1 flex-none">
      {slugs.map((slug) => {
        const member = cast.find((c) => c.slug === slug);
        if (!member) return null;
        const light = parseInt(member.color.slice(1, 3), 16) > 0x99;
        return <span key={slug} className="chip" style={{ background: member.color, color: light ? 'var(--ink)' : 'var(--paper)' }} title={member.name}>{member.initials}</span>;
      })}
    </span>
  );
}

type Props = { view: ShotView; total: number; cast: CastChip[]; provider: ProviderMode; spend: SpendSummary; now: number; selected: boolean; onOpen: () => void };

/** One shot on the contact sheet. The whole card is one button that opens the inspector. */
export function ShotCard({ view, total, cast, provider, spend, now, selected, onOpen }: Props) {
  const { shot } = view;
  const status = cardStatus(view, provider, spend, now);
  return (
    <button type="button" className="shot-card" data-shot={shot.id} aria-pressed={selected} data-failed={view.failure ? true : undefined} onClick={onOpen}
      aria-label={`Shot ${pad2(shot.ordinal)}, ${seconds(shot.durationSeconds)} ${shot.content.framing}. ${status.left.text}${status.right ? `, ${status.right.text}` : ''}`}>
      <ShotFrame view={view} total={total} width={96} />
      <span className="meta">
        <span className="head">
          <span className="ord num">{pad2(shot.ordinal)}</span>
          <span className="num">{seconds(shot.durationSeconds)}</span>
          <span>{shot.content.framing}</span>
          <span className="ml-auto"><CastChips slugs={shot.content.castSlugs} cast={cast} /></span>
        </span>
        <span className="sub">{shot.content.subtitle ?? shot.content.action}</span>
        <span className="note ellip">{shot.content.continuityNotes}</span>
        <span className="foot">
          <StatusMarker tone={status.left.tone}>{status.left.text}</StatusMarker>
          {status.right && <span className="next num">{status.right.lock && <LockIcon className="i size-3.5" />}{status.right.text}</span>}
        </span>
      </span>
    </button>
  );
}

type CardStatus = { left: { tone: Parameters<typeof StatusMarker>[0]['tone']; text: string }; right: { text: string; lock?: boolean } | null };

/** Footer: where the shot stands (left) and the next step with its exact price, retry count, or reservation (right). */
export function cardStatus(view: ShotView, provider: ProviderMode, spend: SpendSummary, now: number): CardStatus {
  const { shot, active, failure, clip, clips, keyframe } = view;
  if (active) {
    const reserved = { text: `${usd(active.item.reservedUsdMicros)} reserved` };
    const what = active.job.type === 'clips' ? 'clip' : 'keyframe';
    if (active.item.status === 'queued') return { left: { tone: 'queued', text: `queued ${active.position} of ${active.job.progressTotal}` }, right: reserved };
    if (active.item.status === 'downloading') return { left: { tone: 'downloading', text: 'downloading' }, right: reserved };
    const started = active.item.startedAt ? Date.parse(active.item.startedAt) : now;
    return { left: { tone: 'generating', text: `${what} · ${clock(now - started)}` }, right: reserved };
  }
  if (failure) {
    const { error } = failure.item;
    return {
      left: { tone: 'failed', text: `${failure.job.type === 'clips' ? 'clip' : 'keyframe'} failed` },
      right: { text: error?.mayHaveBeenCharged ? `${usd(error.heldUsdMicros)} held` : `attempt ${failure.job.attempt} · $0.00` },
    };
  }
  const next = (verb: string, type: 'keyframes' | 'clips') => {
    const estimate = estimateUsdMicros(type, shot, provider);
    return paidLock(spend, provider, estimate) ? { text: 'paid stop', lock: true } : { text: `${verb} · ${provider === 'mock' ? '$0' : usd(estimate)}` };
  };
  if (view.stale) return { left: { tone: 'stale', text: 'source changed' }, right: next('redo', 'keyframes') };
  if (clip) {
    const retries = clips.length - 1;
    return { left: { tone: 'complete', text: `clip v${clip.version}` }, right: retries > 0 ? { text: `${retries} ${retries === 1 ? 'retry' : 'retries'}` } : null };
  }
  if (!keyframe) return { left: { tone: 'draft', text: 'no keyframe' }, right: next('draw', 'keyframes') };
  if (!view.keyframeApproved) return { left: { tone: 'draft', text: `keyframe v${keyframe.version}` }, right: { text: 'needs review' } };
  return { left: { tone: 'approved', text: 'keyframe' }, right: next('animate', 'clips') };
}
