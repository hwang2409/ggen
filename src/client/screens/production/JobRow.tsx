import type { CSSProperties } from 'react';
import type { Job } from '../../../shared/board';
import { Button } from '../../ui/Button';
import { StatusMarker } from '../../ui/StatusMarker';
import { usd } from '../../ui/SpendMeter';
import { clock, modelLabel, pad2 } from './model';
import type { ShotView } from '../../../shared/progress';

const nouns: Record<Job['type'], [string, string]> = {
  bible: ['bible', 'bibles'], script: ['script', 'scripts'], shot_list: ['shot list', 'shot lists'], captions: ['caption set', 'caption sets'], character_ref: ['reference', 'references'],
  keyframe: ['keyframe', 'keyframes'], end_keyframe: ['end frame', 'end frames'], clip: ['clip', 'clips'], clip_check: ['clip', 'clips'], end_keyframe_check: ['end frame', 'end frames'], assemble: ['episode', 'episodes'],
};
const title = (job: Job) => {
  const n = job.progressTotal;
  if (job.type === 'assemble') return <>Assembling episode<span className="text-fg-3"> · local cut · $0</span></>;
  const verb = job.type === 'keyframe' || job.type === 'end_keyframe' ? 'Draw' : job.type === 'clip_check' || job.type === 'end_keyframe_check' ? 'Check' : 'Generate';
  const what = job.type === 'captions' ? 'Writing captions' : `${verb} ${n} ${nouns[job.type][n === 1 ? 0 : 1]}`;
  const detail = job.provider === 'mock' ? 'free local preview · $0' : job.type === 'clip' ? 'wan 2.7 image-to-video · 720p' : job.type === 'keyframe' || job.type === 'end_keyframe' || job.type === 'character_ref' ? 'flux-3 klein · 1K' : modelLabel(job.model);
  return <>{what}<span className="text-fg-3"> · {detail}</span></>;
};

/**
 * A running job: phase, items done of total, elapsed, and what it still holds. The bar fills only by finished items;
 * the item in flight gets a moving segment inside its own slot, never an invented percent.
 */
/** `locked`: a batch approval runs, and the write owner refuses every other write until it ends. */
export function JobRow({ job, views, now, locked, onCancelQueued }: { job: Job; views: ShotView[]; now: number; locked: boolean; onCancelQueued: () => void }) {
  const shot = (shotId: string) => views.find((v) => v.shot.id === shotId);
  const inFlight = job.items.filter((i) => i.status === 'generating' || i.status === 'downloading');
  const queued = job.items.filter((i) => i.status === 'queued');
  // an assembly has one item (the episode); the server counts the clips it has cut so far
  const done = job.type === 'assemble' ? job.progressCurrent : job.items.filter((i) => i.status === 'complete').length;
  // once the first item starts the job is working, even in the gap between two items (a failed one too); `queued` is only the wait before that
  const started = job.items.some((i) => i.status !== 'queued');
  const next = queued.map((i) => shot(i.shotId)).find(Boolean);
  const phase = job.type === 'assemble'
    ? `now: cutting approved clips${job.subtitleMode === 'none' ? ' without subtitles' : ' and burning subtitles'}`
    : inFlight.length > 0
      ? `now: ${inFlight.map((i) => { const v = shot(i.shotId); return `${v ? `shot ${pad2(v.shot.ordinal)} ` : ''}${(job.type === 'clip_check' || job.type === 'end_keyframe_check') && i.status === 'generating' ? 'checking' : i.status}`; }).join(', ')}`
      : started ? (next ? `next: shot ${pad2(next.shot.ordinal)}` : 'finishing')
      : 'waiting for the worker';
  const total = Math.max(1, job.progressTotal);
  const fill = (done / total) * 100;
  const tone = inFlight.length > 0 && inFlight.every((i) => i.status === 'downloading') ? 'downloading' : started ? 'generating' : 'queued';
  return (
    <section className="banner job" aria-label="Running job">
      <div className="flex items-center gap-x-6 gap-y-3 w-full max-[699px]:flex-wrap">
        <span className="w-[92px] flex-none"><StatusMarker tone={tone}>{!started ? 'queued' : job.type === 'assemble' ? 'assembling' : 'working'}</StatusMarker></span>
        <div className="flex-1 min-w-0 flex flex-col gap-0.5 max-[699px]:basis-[calc(100%-116px)]" aria-live="polite">
          <span className="what">{title(job)}</span>
          <span className="text-12 text-fg-3">{phase} · survives refresh and restart</span>
        </div>
        <dl className="job-stats num">
          <div><dt>done</dt><dd>{done} of {job.progressTotal}</dd></div>
          <div><dt>elapsed</dt><dd>{clock(now - Date.parse(job.createdAt))}</dd></div>
          <div><dt>reserved</dt><dd>{usd(job.reservedUsdMicros)}</dd></div>
        </dl>
        {queued.length > 0 && <Button variant="text" disabled={locked} onClick={onCancelQueued}>Cancel queued</Button>}
      </div>
      <div className="job-track" aria-hidden="true">
        <i style={{ width: `${fill}%` }} />
        {inFlight.length > 0 && <b style={{ left: `${fill}%`, width: `${100 / total}%`, '--slot': `${100 / total}cqw` } as CSSProperties} />}
      </div>
    </section>
  );
}
