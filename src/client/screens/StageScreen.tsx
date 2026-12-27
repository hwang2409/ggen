import type { Project } from '../../shared';
import type { SpendSummary } from '../data/fixtures';
import { standInOptionsFromUrl, createStandIn } from '../data/standIn';
import { createWorkshopApi, type WorkshopApi } from '../data/workshop';
import { CastScreen } from './CastScreen';
import { WorkshopScreen } from './WorkshopScreen';

// one per page load: the stand-in keeps generated references in memory until their routes exist
let workshop: WorkshopApi | undefined;
const workshopApi = () => (workshop ??= createWorkshopApi(createStandIn(standInOptionsFromUrl())));

/** The story and cast stages; App renders production and review itself. */
export function StageScreen({ project, stage, spend }: { project: Project; stage: 'story' | 'cast'; spend: SpendSummary }) {
  if (stage === 'story') return <WorkshopScreen key={project.id} project={project} spend={spend} api={workshopApi()} />;
  return <CastScreen key={project.id} project={project} spend={spend} api={workshopApi()} />;
}
