import type { Project } from '../../shared';
import { createWorkshopApi, type WorkshopApi } from '../data/workshop';
import { CastScreen } from './CastScreen';
import { WorkshopScreen } from './WorkshopScreen';

const workshopApi: WorkshopApi = createWorkshopApi();

/** The story and cast stages; App renders production and review itself. */
export function StageScreen({ project, stage }: { project: Project; stage: 'story' | 'cast' }) {
  if (stage === 'story') return <WorkshopScreen key={project.id} project={project} api={workshopApi} />;
  return <CastScreen key={project.id} project={project} api={workshopApi} />;
}
