import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Episode, EpisodeSummary, Project, ProjectSummary, UpdateProjectRequest } from '../shared';
import { createProject, listEpisodes, listProjects, listProjectSummaries, loadHealth, onPatch, updateProject } from './data/api';
import type { NewProjectInput, SpendSummary } from './data/fixtures';
import { createProductionApi, loadSpend } from './data/production';
import { Link, navigate, stagePath, useRoute, type Route } from './route';
import { useHoldShortcuts } from './shortcuts';
import { BoardScreen } from './screens/production/BoardScreen';
import { ReviewScreen } from './screens/production/ReviewScreen';
import { SeriesScreen } from './screens/SeriesScreen';
import { StageScreen } from './screens/StageScreen';
import { StartScreen, type ProjectsLoad } from './screens/StartScreen';
import { Shell } from './shell/Shell';
import { projectTitle } from '../shared/progress';
import { NextEpisode } from './ui/NextEpisode';
import { ArrowRightIcon } from './ui/icons';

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

  useHoldShortcuts('projectId' in route && route.screen !== 'episodes' && load.status === 'loading' ? stagePath(route.projectId, route.screen) : null);

  if (route.screen === 'start') {
    return (
      <Shell spend={spend} onSpend={setSpend} mediaError={mediaError}>
        <StartScreen load={load} onRetry={reload} onCreate={create} onUpdate={update} onOpened={opened} plannedCapUsdMicros={spend?.plannedCapUsdMicros ?? null} />
      </Shell>
    );
  }
  const project = route.screen !== 'not-found' && load.status === 'ready' ? load.projects.find((p) => p.id === route.projectId) : undefined;
  if (route.screen !== 'not-found' && project) {
    const summary = load.status === 'ready' ? load.summaries?.find((s) => s.projectId === project.id) : undefined;
    return <ProjectWorkspace key={project.id} route={route} project={project} summary={summary} spend={spend} onSpend={setSpend}
      mediaError={mediaError} falReady={falReady} onSwitchMode={(providerMode) => update(project.id, { providerMode })}
      onEpisodesChanged={() => {
        listProjectSummaries().then((summaries) => setLoad((current) => current.status === 'ready' ? { ...current, summaries } : current), () => undefined);
      }} />;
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

function ProjectWorkspace({ route, project, summary, spend, onSpend, mediaError, falReady, onSwitchMode, onEpisodesChanged }: {
  route: Extract<Route, { projectId: string }>;
  project: Project;
  summary?: ProjectSummary;
  spend: SpendSummary | null;
  onSpend: (spend: SpendSummary) => void;
  mediaError: string | null;
  falReady: boolean | null;
  onSwitchMode: (mode: Project['providerMode']) => Promise<void>;
  onEpisodesChanged: () => void;
}) {
  const [episodes, setEpisodes] = useState<EpisodeSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const projectId = project.id;
  const refreshEpisodes = useCallback(async () => {
    const revision = ++request.current;
    setError(null);
    try {
      const items = await listEpisodes(projectId);
      if (revision === request.current) setEpisodes(items);
    } catch (failure) {
      if (revision === request.current) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [projectId]);
  useEffect(() => {
    void refreshEpisodes();
    const unsubscribe = onPatch(() => void refreshEpisodes());
    return () => { ++request.current; unsubscribe(); };
  }, [refreshEpisodes, route.screen]);

  const latest = episodes?.at(-1);
  const selected = route.episode === null ? latest : episodes?.find((item) => item.number === route.episode);
  const number = selected?.number;
  const stage = project.isSample ? 'review' : route.screen;
  useHoldShortcuts(!episodes && !error && stage !== 'episodes' ? stagePath(projectId, stage) : null);
  const production = useMemo(() => number === undefined ? null : createProductionApi(projectId, number), [projectId, number]);
  if (!episodes || !selected || !latest || !production) return (
    <Shell spend={spend} onSpend={onSpend} mediaError={mediaError}>
      <main className="flex-1 p-6">
        {error ? <div role="alert" className="flex items-center gap-3"><p>Episodes did not load. {error}</p><button type="button" className="btn secondary" onClick={() => void refreshEpisodes()}>Try again</button></div>
          : !episodes ? <p role="status" className="text-fg-3">Loading…</p>
            : <div className="flex flex-col items-start gap-3">
              <h1 className="serif text-32">{route.episode === null ? 'No episodes in this series.' : `Episode ${route.episode} does not exist in this series.`}</h1>
              <div className="flex flex-wrap gap-2">
                <Link className="btn secondary" href={stagePath(projectId, 'episodes')}>All episodes</Link>
                {latest && <Link className="btn secondary" href={stagePath(projectId, latest.stage)}>Latest episode</Link>}
              </div>
            </div>}
      </main>
    </Shell>
  );

  const onCreated = (episode: Episode) => {
    // POST already committed the new episode. Let story open even if the follow-up progress read fails.
    setEpisodes((items) => items?.some((item) => item.id === episode.id) ? items : [...(items ?? []), {
      id: episode.id, number: episode.number, stage: 'story', reached: 'story', episodeReady: false,
      scriptApproved: false, continuityChanged: false, castReady: false,
    }]);
    void refreshEpisodes();
    onEpisodesChanged();
  };
  const next = episodes.find((item) => item.number === selected.number + 1);
  const isLatest = selected.id === latest.id;
  const nextEpisode = next ? <Link className="btn secondary" href={stagePath(projectId, next.stage, next.number)}>Next episode<ArrowRightIcon /></Link>
    : isLatest && (selected.scriptApproved || stage === 'episodes') ? <NextEpisode projectId={projectId} onCreated={onCreated} refreshEpisodes={refreshEpisodes}
      reason={selected.scriptApproved ? undefined : `Approve episode ${selected.number}’s script first.`} /> : null;
  const screen = stage === 'episodes' ? <SeriesScreen project={project} episodes={episodes} nextEpisode={nextEpisode} createsEpisode={isLatest && selected.scriptApproved} />
    : stage === 'board' ? <BoardScreen key={selected.id} project={project} api={production} spend={spend} onSpend={onSpend} />
      : stage === 'review' ? <ReviewScreen key={selected.id} project={project} selection={selected} nextEpisode={nextEpisode} api={production} spend={spend} onSpend={onSpend} />
        : <StageScreen key={selected.id} project={project} episode={selected} episodeCount={episodes.length} stage={stage} />;
  const title = projectTitle(project, latest.scriptTitle ?? summary?.scriptTitle);
  return <Shell spend={spend} onSpend={onSpend} mediaError={mediaError} project={{ project, title, stage, episode: selected, episodes, refreshEpisodes }}
    falReady={falReady} onSwitchMode={onSwitchMode}>{screen}</Shell>;
}
