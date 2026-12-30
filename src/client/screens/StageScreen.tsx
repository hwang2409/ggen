import type { EpisodeSummary, Project } from '../../shared';
import { createWorkshopApi, type WorkshopApi } from '../data/workshop';
import { CastScreen } from './CastScreen';
import { WorkshopScreen } from './WorkshopScreen';

const workshopApi: WorkshopApi = createWorkshopApi();

/** The story and cast stages; App renders production and review itself. */
export function StageScreen({ project, stage, episode, episodeCount }: { project: Project; episode: EpisodeSummary; episodeCount: number; stage: 'story' | 'cast' }) {
  if (stage === 'story') return <WorkshopScreen episodeCount={episodeCount} project={project} episode={episode} api={workshopApi} />;
  return <CastScreen key={project.id} project={project} episode={episode} api={workshopApi} />;
}
