import type { CSSProperties } from 'react';
import type { Job } from '../../data/production';
import { Button } from '../../ui/Button';
import { StatusMarker } from '../../ui/StatusMarker';
import { usd } from '../../ui/SpendMeter';
import { clock, modelLabel, pad2, type ShotView } from './model';

const title = (job: Job) => {
  const n = job.progressTotal;
  if (job.type === 'assemble') return <>Assembling episode<span className="text-fg-3"> · ffmpeg · $0</span></>;
  const what = job.type === 'clips' ? `Generate ${n} ${n === 1 ? 'clip' : 'clips'}` : `Redo ${n} ${n === 1 ? 'keyframe' : 'keyframes'}`;
  const detail = job.provider === 'mock' ? `${modelLabel(job.model)} · mock · $0` : job.type === 'clips' ? 'wan 2.7 image-to-video · 720p' : 'flux-3 klein · 1K';
  return <>{what}<span className="text-fg-3"> · {detail}</span></>;
};

/**
 * A running job: phase, items done of total, elapsed, and what it still holds. The bar fills only by finished items;
 * the item in flight gets a moving segment inside its own slot, never an invented percent.
 */
export function JobRow({ job, views, now, onCancelQueued }: { job: Job; views: ShotView[]; now: number; onCancelQueued: () => void }) {
  const ordinal = (shotId: string) => pad2(views.find((v) => v.shot.id === shotId)?.shot.ordinal ?? 0);
  const inFlight = job.items.filter((i) => i.status === 'generating' || i.status === 'downloading');
  const queued = job.items.filter((i) => i.status === 'queued');
  const done = job.items.filter((i) => i.status === 'complete').length;
  const held = job.items.filter((i) => i.status !== 'complete' && !(i.status === 'failed' && !i.error?.mayHaveBeenCharged)).reduce((sum, i) => sum + i.reservedUsdMicros, 0);
  const phase = job.type === 'assemble'
    ? 'now: cutting approved clips and burning subtitles'
    : inFlight.length > 0
      ? `now: ${inFlight.map((i) => `shot ${ordinal(i.shotId)} ${i.status}`).join(', ')}`
      : 'waiting for the worker';
  const total = Math.max(1, job.progressTotal);
  const fill = (done / total) * 100;
  const tone = inFlight.length > 0 ? (inFlight.every((i) => i.status === 'downloading') ? 'downloading' : 'generating') : 'queued';
  return (
    <section className="banner job" aria-label="Running job">
      <div className="flex items-center gap-6 w-full">
        <span className="w-[92px] flex-none"><StatusMarker tone={tone}>{job.type === 'assemble' ? 'assembling' : tone}</StatusMarker></span>
        <div className="flex-1 min-w-0 flex flex-col gap-0.5" aria-live="polite">
          <span className="what">{title(job)}</span>
          <span className="text-12 text-fg-3">{phase} · survives refresh and restart</span>
        </div>
        <dl className="job-stats num">
          <div><dt>items</dt><dd>{done} of {job.progressTotal}</dd></div>
          <div><dt>elapsed</dt><dd>{clock(now - Date.parse(job.createdAt))}</dd></div>
          <div><dt>reserved</dt><dd>{usd(held)}</dd></div>
        </dl>
        {queued.length > 0 && <Button variant="text" onClick={onCancelQueued}>Cancel queued</Button>}
      </div>
      <div className="job-track" aria-hidden="true">
        <i style={{ width: `${fill}%` }} />
        {inFlight.length > 0 && <b style={{ left: `${fill}%`, width: `${100 / total}%`, '--slot': `${100 / total}cqw` } as CSSProperties} />}
      </div>
    </section>
  );
}
