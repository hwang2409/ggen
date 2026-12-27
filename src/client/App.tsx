import { useCallback, useEffect, useRef, useState } from 'react';
import type { NewProjectInput, Project } from '../shared';
import { createFixtureStudio, fixtureVariantFromUrl, type SpendSummary } from './data/fixtures';
import { createProductionApi, loadSpend, type ProductionApi } from './data/production';
import { createProductionStandIn, standInOptionsFromUrl } from './data/productionStandIn';
import { Link, navigate, stagePath, useRoute } from './route';
import { BoardScreen } from './screens/production/BoardScreen';
import { ReviewScreen } from './screens/production/ReviewScreen';
import { StageScreen } from './screens/StageScreen';
import { StartScreen, type ProjectsLoad } from './screens/StartScreen';
import { Shell } from './shell/Shell';

export default function App() {
  // slices 6/7 swap this fixture studio for API hooks with the same shape
  const [studio] = useState(() => createFixtureStudio(fixtureVariantFromUrl()));
  // the meter reads the server ledger once here; the board and review replace it with every poll
  const [spend, setSpend] = useState<SpendSummary | null>(null);
  const spendLoaded = useRef(false);
  useEffect(() => {
    if (spendLoaded.current) return;
    spendLoaded.current = true;
    loadSpend().then(setSpend, () => undefined); // the meter stays in its loading state; the board names any server error
  }, []);
  // one API (and its in-memory stand-in work) per project for the life of the page
  const [productions] = useState(() => new Map<string, ProductionApi>());
  const productionFor = (project: Project) => productions.get(project.id)
    ?? productions.set(project.id, createProductionApi(project.id, createProductionStandIn(standInOptionsFromUrl()))).get(project.id)!;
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
          spendLine={{ spentUsdMicros: (spend ?? studio.spend).settledUsdMicros + (spend ?? studio.spend).reservedUsdMicros, plannedCapUsdMicros: (spend ?? studio.spend).plannedCapUsdMicros, hardCapUsdMicros: (spend ?? studio.spend).hardCapUsdMicros }} />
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
