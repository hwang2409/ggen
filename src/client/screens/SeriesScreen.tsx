import type { Episode, EpisodeSummary, Project } from '../../shared';
import { assetUrl } from '../data/api';
import { episodeStage, Link, stagePath } from '../route';
import { NextEpisode } from '../ui/NextEpisode';
import { StatusMarker } from '../ui/StatusMarker';

export function SeriesScreen({ project, episodes, onCreated }: { project: Project; episodes: EpisodeSummary[]; onCreated: (episode: Episode) => void }) {
  const latest = episodes.at(-1)!;
  return <main className="series-screen">
    <h1 className="serif text-32 font-normal">All episodes</h1>
    <ul className="series-grid">
      {episodes.map((episode) => <li key={episode.id}>
        <Link className="series-tile" href={stagePath(project.id, episode.stage, episode.number)}>
          {episode.episodeReady && episode.thumbnailAssetId && <img className="series-poster" alt="" src={assetUrl(episode.thumbnailAssetId)} />}
          <div className="series-details">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="num text-fg-2">Episode {episode.number}</span>
              <StatusMarker tone={episode.episodeReady ? 'approved' : 'draft'}>{episodeStage(episode)}</StatusMarker>
            </div>
            <h2 className="serif text-20 font-normal leading-tight wrap-anywhere">{episode.scriptTitle ?? 'Untitled episode'}</h2>
            {episode.continuityChanged && <StatusMarker tone="stale">continuity changed</StatusMarker>}
          </div>
        </Link>
      </li>)}
      {!project.isSample && <li className="series-tile series-details series-next">
        <NextEpisode projectId={project.id} onCreated={onCreated} reason={latest.scriptApproved ? undefined : `Approve episode ${latest.number}’s script first.`} />
        {latest.scriptApproved && <p className="text-13 text-fg-3">Starts an empty episode with the same series guide and cast.</p>}
      </li>}
    </ul>
  </main>;
}
