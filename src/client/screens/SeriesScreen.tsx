import type { ReactNode } from 'react';
import type { EpisodeSummary, Project } from '../../shared';
import { assetUrl } from '../data/api';
import { episodeStage, Link, stagePath } from '../route';
import { StatusMarker } from '../ui/StatusMarker';

export function SeriesScreen({ project, episodes, nextEpisode, createsEpisode }: { project: Project; episodes: EpisodeSummary[]; nextEpisode: ReactNode; createsEpisode: boolean }) {
  return <main className="series-screen">
    <h1 className="serif text-32 font-normal">All episodes</h1>
    <ul className="series-grid">
      {episodes.map((episode) => <li key={episode.id} className="series-tile">
        <Link className="series-open" href={stagePath(project.id, episode.stage, episode.number)}>
          {episode.episodeReady && episode.thumbnailAssetId && <img className="series-poster" alt="" src={assetUrl(episode.thumbnailAssetId)} />}
          <div className="series-details">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="num text-fg-2">Episode {episode.number}</span>
              <StatusMarker tone={episode.episodeReady ? 'approved' : 'draft'}>{episodeStage(episode)}</StatusMarker>
            </div>
            <h2 className="serif text-20 font-normal leading-tight wrap-anywhere">{episode.scriptTitle ?? 'Untitled episode'}</h2>
          </div>
        </Link>
        {episode.continuityChanged && <div className="series-continuity"><Link className="btn secondary sm" href={stagePath(project.id, 'story', episode.number)}>Review continuity</Link></div>}
      </li>)}
      {!project.isSample && nextEpisode && <li className="series-tile series-details series-next">
        {nextEpisode}
        {createsEpisode && <p className="text-13 text-fg-3">Starts an empty episode with the same series guide and cast.</p>}
      </li>}
    </ul>
  </main>;
}
