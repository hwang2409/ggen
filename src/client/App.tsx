import { useCallback, useEffect, useRef, useState } from 'react';
import type { NewProjectInput, Project } from '../shared';
import { createFixtureStudio, fixtureVariantFromUrl } from './data/fixtures';
import { createProductionFixture, productionVariantFromUrl, type ProductionApi } from './data/production';
import { Link, navigate, stagePath, useRoute } from './route';
import { BoardScreen } from './screens/production/BoardScreen';
import { ReviewScreen } from './screens/production/ReviewScreen';
import { StageScreen } from './screens/StageScreen';
import { StartScreen, type ProjectsLoad } from './screens/StartScreen';
import { Shell } from './shell/Shell';

export default function App() {
  // slices 6/7 swap this fixture studio for API hooks with the same shape
  const [studio] = useState(() => createFixtureStudio(fixtureVariantFromUrl()));
  // the board and review poll production; the meter shows what they last read
  const [spend, setSpend] = useState(studio.spend);
  const [productions] = useState(() => new Map<string, ProductionApi>());
  // shortcut: only the sample project has shots in the fixture; phase 2 scopes the API by project id instead
  const productionFor = (project: Project) => productions.get(project.id) ?? productions.set(project.id,
    createProductionFixture(project.id === 'ninety-days' ? productionVariantFromUrl() : 'empty', studio.spend, project)).get(project.id)!;
  const route = useRoute();
  const [load, setLoad] = useState<ProjectsLoad>({ status: 'loading' });

  const reload = useCallback(() => {
    setLoad({ status: 'loading' });
    studio.listProjects().then(
      (projects) => setLoad({ status: 'ready', projects }),
      (error: unknown) => setLoad({ status: 'error', message: error instanceof Error ? error.message : String(error) }),
    );
  }, [studio]);
  // load once per mount; StrictMode's second effect run would otherwise send a second request that hides the first one's error
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    reload();
  }, [reload]);

  const create = async (input: NewProjectInput) => {
    const project = await studio.createProject(input);
    setLoad({ status: 'ready', projects: await studio.listProjects() });
    navigate(stagePath(project.id, 'story'));
  };

  if (route.screen === 'start') {
    return (
      <Shell spend={spend}>
        <StartScreen load={load} onRetry={reload} onCreate={create}
          spendLine={{ spentUsdMicros: spend.settledUsdMicros + spend.reservedUsdMicros, plannedCapUsdMicros: spend.plannedCapUsdMicros, hardCapUsdMicros: spend.hardCapUsdMicros }} />
      </Shell>
    );
  }
  const project = route.screen !== 'not-found' && load.status === 'ready' ? load.projects.find((p) => p.id === route.projectId) : undefined;
  if (route.screen !== 'not-found' && project) {
    const screen = route.screen === 'board' ? <BoardScreen project={project} api={productionFor(project)} onSpend={setSpend} />
      : route.screen === 'review' ? <ReviewScreen project={project} api={productionFor(project)} onSpend={setSpend} />
      : <StageScreen project={project} stage={route.screen} />;
    return <Shell spend={spend} project={{ project, stage: route.screen }}>{screen}</Shell>;
  }
  return (
    <Shell spend={spend}>
      <main className="flex-1 px-16 py-16 flex flex-col gap-4 items-start">
        {load.status === 'loading' ? <p role="status" className="text-fg-3">Loading…</p> : (
          <>
            <h1 className="serif text-32 font-normal">{route.screen === 'not-found' ? 'No such page' : 'Project not found'}</h1>
            <p className="text-fg-2">{load.status === 'error' ? 'Projects did not load.' : 'It may have been opened from an old link.'}</p>
            <Link href="/" className="btn secondary no-underline">All projects</Link>
          </>
        )}
      </main>
    </Shell>
  );
}
