import { useCallback, useEffect, useRef, useState } from 'react';
import type { Project, UpdateProjectRequest } from '../shared';
import { createProject, listProjects, listProjectSummaries, loadHealth, onPatch, updateProject } from './data/api';
import type { NewProjectInput, SpendSummary } from './data/fixtures';
import { createProductionApi, loadSpend, type ProductionApi } from './data/production';
import { Link, navigate, stagePath, useRoute } from './route';
import { useHoldShortcuts } from './shortcuts';
import { BoardScreen } from './screens/production/BoardScreen';
import { ReviewScreen } from './screens/production/ReviewScreen';
import { StageScreen } from './screens/StageScreen';
import { StartScreen, type ProjectsLoad } from './screens/StartScreen';
import { Shell } from './shell/Shell';
import { projectTitle } from '../shared/progress';

// progress is extra: when the summary read fails, the rows still list and open every project
const fetchProjects = () => Promise.all([listProjects(), listProjectSummaries().catch(() => null)])
  .then(([projects, summaries]) => ({ projects, summaries }));

export default function App() {
  // the one client copy of the server ledger: the meter, the board, and review read it; their polls and the resume replace it
  const [spend, setSpend] = useState<SpendSummary | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [falReady, setFalReady] = useState<boolean | null>(null);
  // a failed read leaves the meter empty; the board and review load it again with every poll
  const spendLoaded = useRef(false);
  useEffect(() => {
    if (spendLoaded.current) return;
    spendLoaded.current = true;
    loadSpend().then(setSpend, () => undefined);
    loadHealth().then(({ media, falKeyPresent }) => { setMediaError(media.ready ? null : media.error); setFalReady(falKeyPresent); }, () => undefined);
  }, []);
  // keep one stable data module per selected episode
  const [productions] = useState(() => new Map<string, ProductionApi>());
  const productionFor = (project: Project) => {
    const key = project.latestEpisode.id;
    return productions.get(key) ?? productions.set(key, createProductionApi(project.id, project.latestEpisode.number)).get(key)!;
  };
  const route = useRoute();
  const [load, setLoad] = useState<ProjectsLoad>({ status: 'loading' });

  const reload = useCallback(() => {
    setLoad({ status: 'loading' });
    fetchProjects().then(
      (ready) => setLoad({ status: 'ready', ...ready }),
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

  // an approval can open the next stage tab, so progress reloads after each one; a failed read keeps the last progress
  useEffect(() => onPatch(() => {
    listProjectSummaries().then((summaries) => setLoad((current) => current.status === 'ready' ? { ...current, summaries } : current), () => undefined);
  }), []);

  // a new project (from the form or the concept bench): load it so the route can find it, then open its story
  const opened = async (project: Project) => {
    setLoad({ status: 'ready', ...await fetchProjects() });
    navigate(stagePath(project.id, project.isSample ? 'review' : 'story'));
  };
  const create = async (input: NewProjectInput) => opened(await createProject(input));

  const update = async (projectId: string, input: UpdateProjectRequest) => {
    const project = await updateProject(projectId, input);
    setLoad((current) => current.status === 'ready' ? { ...current, projects: current.projects.map((p) => p.id === project.id ? project : p) } : current);
  };

  // a project screen's keys pressed while its project loads wait for that screen
  useHoldShortcuts('projectId' in route && load.status === 'loading' ? stagePath(route.projectId, route.screen) : null);

  if (route.screen === 'start') {
    return (
      <Shell spend={spend} onSpend={setSpend} mediaError={mediaError}>
        <StartScreen load={load} onRetry={reload} onCreate={create} onUpdate={update} onOpened={opened} plannedCapUsdMicros={spend?.plannedCapUsdMicros ?? null} />
      </Shell>
    );
  }
  const project = route.screen !== 'not-found' && load.status === 'ready' ? load.projects.find((p) => p.id === route.projectId) : undefined;
  if (route.screen !== 'not-found' && project) {
    const stage = project.isSample ? 'review' : route.screen;
    const screen = stage === 'board' ? <BoardScreen key={project.id} project={project} api={productionFor(project)} spend={spend} onSpend={setSpend} />
      : stage === 'review' ? <ReviewScreen project={project} api={productionFor(project)} spend={spend} onSpend={setSpend} />
      : <StageScreen project={project} stage={stage} />;
    const summary = load.status === 'ready' ? load.summaries?.find((s) => s.projectId === project.id) : undefined;
    // the start list's name for the project: the title the user gave it, else its script's title, else its logline
    const title = projectTitle(project, summary?.scriptTitle);
    return <Shell spend={spend} onSpend={setSpend} mediaError={mediaError} project={{ project, title, stage, reached: summary?.reached ?? null }}
      falReady={falReady} onSwitchMode={(providerMode) => update(project.id, { providerMode })}>{screen}</Shell>;
  }
  return (
    <Shell spend={spend} onSpend={setSpend} mediaError={mediaError}>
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
