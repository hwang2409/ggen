import type { Project } from '../../shared';
import type { SpendSummary } from '../data/fixtures';
import { standInOptionsFromUrl, createStandIn } from '../data/standIn';
import { createWorkshopApi, type WorkshopApi } from '../data/workshop';
import { stages, type StageKey } from '../route';
import { Frame } from '../ui/Frame';
import { CastScreen } from './CastScreen';
import { WorkshopScreen } from './WorkshopScreen';

// one per page load: the stand-in keeps generated references in memory until their routes exist
let workshop: WorkshopApi | undefined;
const workshopApi = () => (workshop ??= createWorkshopApi(createStandIn(standInOptionsFromUrl())));

const placeholders: Record<Exclude<StageKey, 'story' | 'cast'>, { title: string; outline: string[]; body: string }> = {
  board: { title: 'Production board', outline: ['shots', 'clips', 'assembly'], body: 'Shot cards appear here once the shot list is approved.' },
  review: { title: 'Episode review', outline: ['episode', 'subtitles'], body: 'The assembled 9:16 episode will play here.' },
};

/** Placeholder body for screens 2–5: the stage rail plus one sentence on what the screen will hold. */
export function StageScreen({ project, stage, spend }: { project: Project; stage: StageKey; spend: SpendSummary }) {
  if (stage === 'story') return <WorkshopScreen key={project.id} project={project} spend={spend} api={workshopApi()} />;
  if (stage === 'cast') return <CastScreen key={project.id} project={project} spend={spend} api={workshopApi()} />;
  const { title, outline, body } = placeholders[stage];
  const label = stages.find((s) => s.key === stage)!.label;
  return (
    <div className="flex flex-1 min-h-0">
      <nav className="rail max-[1279px]:hidden" aria-label={`${label} outline`}>
        <ol className="m-0 p-0 list-none flex flex-col gap-1">
          {outline.map((item) => <li key={item} className="px-2.5 py-2 text-fg-3">{item}</li>)}
        </ol>
      </nav>
      <main className="flex-1 min-w-0 px-16 py-14 max-[1279px]:px-8 flex gap-12 items-start">
        <Frame width={120} />
        <div className="flex flex-col gap-3 max-w-[440px]">
          <h1 className="serif text-32 font-normal tracking-[-0.01em]">{title}</h1>
          <p className="text-fg-2 text-16">{body}</p>
          <p className="text-fg-3 text-12">{project.title} · not built yet in this version.</p>
        </div>
      </main>
    </div>
  );
}
