import type { Project } from '../data/fixtures';
import { stages, type StageKey } from '../route';
import { Frame } from '../ui/Frame';

const placeholders: Record<StageKey, { title: string; outline: string[]; body: string }> = {
  story: { title: 'Story workshop', outline: ['bible', 'episode', 'shots'], body: 'The bible, episode script, and shot list will be edited here, in that order.' },
  cast: { title: 'Cast & look', outline: ['characters', 'look'], body: 'Character references and the look strip will be approved here.' },
  board: { title: 'Production board', outline: ['shots', 'clips', 'assembly'], body: 'Shot cards appear here once the shot list is approved.' },
  review: { title: 'Episode review', outline: ['episode', 'subtitles'], body: 'The assembled 9:16 episode will play here.' },
};

/** Placeholder body for screens 2–5: the stage rail plus one sentence on what the screen will hold. */
export function StageScreen({ project, stage }: { project: Project; stage: StageKey }) {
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
