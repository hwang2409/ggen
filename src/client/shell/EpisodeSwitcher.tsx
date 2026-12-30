import { useId, useRef } from 'react';
import type { EpisodeSummary } from '../../shared';
import { episodeStage, Link, stagePath } from '../route';
import { ArrowRightIcon, CheckIcon, ChevronDownIcon } from '../ui/icons';

/** A native popover: light dismiss, Escape, and ordinary navigation links. */
export function EpisodeSwitcher({ projectId, episode, episodes, onSeries, onOpen }: { projectId: string; episode: EpisodeSummary; episodes: EpisodeSummary[]; onSeries: boolean; onOpen: () => void }) {
  const id = useId();
  const popover = useRef<HTMLElement>(null);
  const dismiss = () => popover.current?.hidePopover();
  return <div className="episode-switcher">
    <button className="btn secondary sm num" type="button" aria-label={onSeries ? 'Episodes' : `Ep ${episode.number}, switch episode`} popoverTarget={id}>
      {onSeries ? 'Episodes' : `Ep ${episode.number}`}<ChevronDownIcon />
    </button>
    <nav className="episode-menu" ref={popover} id={id} popover="auto" onToggle={(event) => { if (event.newState === 'open') onOpen(); }} aria-label="Episodes">
      <ul>
        {episodes.map((item) => <li key={item.id}>
          <Link href={stagePath(projectId, item.stage, item.number)} onClick={dismiss} aria-current={!onSeries && item.number === episode.number ? 'true' : undefined}>
            <span className="num">Ep {item.number}</span>
            <span className="episode-menu-state">
              <span className="text-fg-2">{episodeStage(item)}</span>
              {item.continuityChanged && <span className="text-amber">continuity changed</span>}
            </span>
            {!onSeries && item.number === episode.number && <CheckIcon className="i text-lime" />}
          </Link>
        </li>)}
      </ul>
      <Link href={stagePath(projectId, 'episodes')} onClick={dismiss} aria-current={onSeries ? 'page' : undefined} className="episode-menu-all">All episodes<ArrowRightIcon /></Link>
    </nav>
  </div>;
}
