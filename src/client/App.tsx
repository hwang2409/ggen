import { useCallback, useEffect, useRef, useState } from 'react';
import type { Project } from '../shared';
import { createProject, listProjects } from './data/api';
import type { NewProjectInput, SpendSummary } from './data/fixtures';
import { createProductionApi, loadSpend, type ProductionApi } from './data/production';
import { createProductionStandIn, standInOptionsFromUrl } from './data/productionStandIn';
import { Link, navigate, stagePath, useRoute } from './route';
import { BoardScreen } from './screens/production/BoardScreen';
import { ReviewScreen } from './screens/production/ReviewScreen';
import { StageScreen } from './screens/StageScreen';
import { StartScreen, type ProjectsLoad } from './screens/StartScreen';
import { Shell } from './shell/Shell';

export default function App() {
  // the meter reads the server ledger; the board and review replace it with every poll
  const [spend, setSpend] = useState<SpendSummary | null>(null);
  const [spendError, setSpendError] = useState(false);
  const reloadSpend = useCallback(() => {
    setSpendError(false);
    loadSpend().then(setSpend, () => setSpendError(true));
  }, []);
  const spendLoaded = useRef(false);
  useEffect(() => {
    if (spendLoaded.current) return;
    spendLoaded.current = true;
    reloadSpend();
  }, [reloadSpend]);
  // one API (and its in-memory stand-in work) per project for the life of the page
  const [productions] = useState(() => new Map<string, ProductionApi>());
  const productionFor = (project: Project) => productions.get(project.id)
    ?? productions.set(project.id, createProductionApi(project.id, createProductionStandIn(standInOptionsFromUrl()))).get(project.id)!;
  const route = useRoute();
  const [load, setLoad] = useState<ProjectsLoad>({ status: 'loading' });

  const reload = useCallback(() => {
    setLoad({ status: 'loading' });
    listProjects().then(
      (projects) => setLoad({ status: 'ready', projects }),
      (error: unknown) => setLoad({ status: 'error', message: error instanceof Error ? error.message : String(error) }),
    );
  }, []);
  // load once per mount; StrictMode's second effect run would otherwise send a second request that hides the first one's error
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    reload();
  }, [reload]);

  const create = async (input: NewProjectInput) => {
    const project = await createProject(input);
    setLoad({ status: 'ready', projects: await listProjects() });
    navigate(stagePath(project.id, 'story'));
  };

  if (route.screen === 'start') {
    return (
      <Shell spend={spend}>
        <StartScreen load={load} onRetry={reload} onCreate={create}
          spendLine={spend && { spentUsdMicros: spend.settledUsdMicros + spend.reservedUsdMicros, plannedCapUsdMicros: spend.plannedCapUsdMicros, hardCapUsdMicros: spend.hardCapUsdMicros }} />
      </Shell>
    );
  }
  const project = route.screen !== 'not-found' && load.status === 'ready' ? load.projects.find((p) => p.id === route.projectId) : undefined;
  if (route.screen !== 'not-found' && project) {
    const screen = route.screen === 'board' ? <BoardScreen project={project} api={productionFor(project)} onSpend={setSpend} />
      : route.screen === 'review' ? <ReviewScreen project={project} api={productionFor(project)} onSpend={setSpend} />
      : spend ? <StageScreen project={project} stage={route.screen} spend={spend} />
      : <SpendPending failed={spendError} onRetry={reloadSpend} />;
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

/** Story and cast price their actions against the ledger, so they wait for it. */
function SpendPending({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <main className="flex-1 px-16 py-16 flex flex-col gap-4 items-start">
      {failed ? (
        <>
          <p role="alert" className="text-fg-2">The spend ledger did not load, so nothing can be priced yet.</p>
          <button type="button" className="btn secondary" onClick={onRetry}>Try again</button>
        </>
      ) : <p role="status" className="text-fg-3">Loading…</p>}
    </main>
  );
}
