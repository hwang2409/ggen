import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Project, ProjectSummary, ProviderMode, UpdateProjectRequest } from '../../shared';
import { projectTitle } from '../../shared/progress';
import { assetUrl } from '../data/api';
import { countWords, exampleLogline, falFirstPassUsdMicros, loglineError, tropeOptions, type NewProjectInput } from '../data/fixtures';
import { Link, stagePath, stages, useLeaveGuard } from '../route';
import { Button } from '../ui/Button';
import { ConceptBench, type Draft } from './ConceptBench';
import { EmptyState } from '../ui/EmptyState';
import { Field } from '../ui/Field';
import { Frame } from '../ui/Frame';
import { AlertIcon, CheckIcon, CrossIcon } from '../ui/icons';
import { ModeBadge } from '../ui/ModeBadge';
import { PaidQuestion } from '../shell/ModeSwitch';
import { StatusMarker } from '../ui/StatusMarker';
import { usd } from '../ui/SpendMeter';

/** `summaries` is null when the progress read failed: rows then list without progress. */
export type ProjectsLoad = { status: 'loading' } | { status: 'ready'; projects: Project[]; summaries: ProjectSummary[] | null } | { status: 'error'; message: string };

type Props = {
  load: ProjectsLoad;
  onRetry: () => void;
  onCreate: (input: NewProjectInput) => Promise<void>;
  /** Rename (`title`) or archive and restore (`status`); rejects with a readable message. */
  onUpdate: (projectId: string, input: UpdateProjectRequest) => Promise<void>;
  /** Loads a project the concept bench just made and opens it. */
  onOpened: (project: Project) => Promise<void>;
  /** Null until the ledger answers. */
  plannedCapUsdMicros: number | null;
};

type Filter = 'active' | 'archived';
const isArchived = (project: Project) => project.status === 'archived';

export function StartScreen({ load, onRetry, onCreate, onUpdate, onOpened, plannedCapUsdMicros }: Props) {
  const [logline, setLogline] = useState('');
  const [bench, setBench] = useState(false);
  const [benchDrafts, setBenchDrafts] = useState<Draft[]>([]);
  useLeaveGuard(benchDrafts.length ? 'Leave without saving your new loglines? They are not stored anywhere yet.' : null);
  const [filter, setFilter] = useState<Filter>('active');
  const projects = load.status === 'ready' ? load.projects.filter((project) => !project.isSample) : [];
  const archivedCount = projects.filter(isArchived).length;
  const counts = { active: projects.length - archivedCount, archived: archivedCount };
  if (bench) return <ConceptBench drafts={benchDrafts} setDrafts={setBenchDrafts} onBack={() => setBench(false)} onOpened={onOpened} />;
  return (
    <main className="start flex-1 px-16 pt-14 pb-16 max-[1180px]:px-8 max-[1180px]:pt-12 max-[699px]:px-4 max-[699px]:pt-8">
      <div className="mx-auto max-w-[1312px] grid grid-cols-[minmax(0,528px)_minmax(0,640px)] justify-between gap-x-16 gap-y-14 max-[1180px]:grid-cols-1 max-[1180px]:max-w-[640px]">
        <div className="flex flex-col gap-10">
          <div className="flex flex-col gap-3">
            <h1 className="serif text-44 font-normal tracking-[-0.02em]">Logline in.<br />Episode out.</h1>
            <p className="text-fg-2 text-16 max-w-[440px]">Write the hook, approve each frame, and watch a 9:16 episode — one shot at a time, with every cent on the meter.</p>
          </div>
          <NewProjectForm logline={logline} setLogline={setLogline} onCreate={onCreate} plannedCapUsdMicros={plannedCapUsdMicros}
            offerExample={!(load.status === 'ready' && load.projects.length === 0)} />
          <div className="flex items-center gap-4 pt-6 border-t border-line max-[699px]:flex-wrap max-[699px]:gap-y-2">
            <Button onClick={() => setBench(true)}>Compare up to 5 loglines</Button>
            <span className="text-12 text-fg-3">{benchDrafts.length ? `${benchDrafts.length} unsaved on the bench` : 'Pick the strongest premise before you open it.'}</span>
          </div>
        </div>
        <section aria-labelledby="projects-h" className="flex flex-col gap-2">
          <div className="flex justify-between items-center gap-4 min-h-11 pb-3 mb-2 border-b border-line">
            <h2 id="projects-h" className="text-13 font-medium text-fg-2">Projects</h2>
            {projects.length > 0 && (
              <div role="group" aria-label="Show projects" className="flex gap-2">
                {(['active', 'archived'] as const).map((value) => (
                  <button key={value} type="button" className="toggle" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                    {value === 'active' ? 'Active' : 'Archived'} <span className="num text-fg-3">{counts[value]}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <ProjectList load={load} filter={filter} setFilter={setFilter} onRetry={onRetry} onUpdate={onUpdate} onUseExample={() => setLogline(exampleLogline)} onOpenSample={onOpened} />
        </section>
      </div>
    </main>
  );
}

type ListProps = { load: ProjectsLoad; filter: Filter; setFilter: (filter: Filter) => void; onRetry: () => void; onUpdate: Props['onUpdate']; onUseExample: () => void; onOpenSample: Props['onOpened'] };

function ProjectList(props: ListProps) {
  if (props.load.status !== 'ready') return <UserProjectList {...props} />;
  const sample = props.load.projects.find((project) => project.isSample);
  const load = { ...props.load, projects: props.load.projects.filter((project) => !project.isSample) };
  return (
    <>
      {sample && (
        <div className="mb-4 flex items-center gap-4 border border-line rounded-sm p-4 max-[699px]:grid max-[699px]:grid-cols-[auto_minmax(0,1fr)] max-[699px]:gap-y-3">
          <Frame width={45} />
          <div className="flex-1 min-w-0">
            <h3 className="serif text-20">{sample.title}</h3>
            <p className="text-13 text-fg-3">A finished, read-only 45 s episode made in free local preview. No generation or spend.</p>
          </div>
          <Button size="sm" className="max-[699px]:col-start-2 max-[699px]:justify-self-start" onClick={() => void props.onOpenSample(sample)}>Open sample episode</Button>
        </div>
      )}
      <UserProjectList {...props} load={load} />
    </>
  );
}

function UserProjectList({ load, filter, setFilter, onRetry, onUpdate, onUseExample }: ListProps) {
  // the last archive, so it can be undone from the list after its row leaves
  const [archived, setArchived] = useState<Project>();
  const [undoError, setUndoError] = useState<string>();
  const undoRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (archived) undoRef.current?.focus(); }, [archived]);
  if (load.status === 'loading') return <p className="px-4 py-6 text-fg-3 inline-flex items-center gap-2" role="status"><span className="spin" aria-hidden="true" />Loading projects…</p>;
  if (load.status === 'error') {
    return (
      <div className="banner err" role="alert">
        <CrossIcon className="i size-[18px] text-red-text" />
        <div className="flex-1 flex flex-col gap-0.5">
          <span className="what">Projects did not load.</span>
          <span className="text-12 text-fg-3">{load.message}. Nothing was charged, and nothing on disk changed.</span>
        </div>
        <Button size="sm" onClick={onRetry}>Try again</Button>
      </div>
    );
  }
  if (load.projects.length === 0) {
    return (
      <EmptyState title="No projects yet">
        <p className="text-fg-3 max-w-[420px] -mt-4">A project holds one episode: its series guide (characters, places and look; also called a production bible), script, shot list, frames and clips. Start with a logline — free local preview costs nothing.</p>
        <div className="flex flex-col gap-2 p-4 bg-ink-1 border border-line rounded-sm max-w-[480px]">
          <span className="text-12 text-fg-3">Example logline</span>
          <span className="serif text-[17px]/6">“{exampleLogline}”</span>
          <Button size="sm" className="self-start mt-1" onClick={onUseExample}>Use this logline</Button>
        </div>
      </EmptyState>
    );
  }
  const shown = load.projects.filter((project) => isArchived(project) === (filter === 'archived'));
  const summaryOf = (id: string) => load.summaries?.find((s) => s.projectId === id);
  const titleOf = (project: Project) => projectTitle(project, summaryOf(project.id)?.scriptTitle);
  const undo = archived && filter === 'active' && (
    <div role="status" className="flex items-center gap-3 px-4 min-h-11 text-13 text-fg-2 border border-line rounded-sm">
      <span className={undoError ? 'flex-1 min-w-0 text-red-text' : 'flex-1 min-w-0 ellip'}>
        {undoError ? `${undoError}. It is still archived.` : `Archived “${titleOf(archived)}”. Nothing was deleted.`}
      </span>
      <Button ref={undoRef} variant="text" size="sm" onClick={() => onUpdate(archived.id, { status: 'active' }).then(
        () => { setArchived(undefined); setUndoError(undefined); },
        (cause: unknown) => setUndoError(cause instanceof Error ? cause.message : String(cause)))}>Undo</Button>
    </div>
  );
  if (shown.length === 0) {
    return (
      <>
        {undo}
        {filter === 'active' ? (
          <EmptyState title="No active projects">
            <p className="text-fg-3 max-w-[420px] -mt-4">Every project is archived. Start a new one from a logline, or restore an archived one.</p>
            <Button size="sm" onClick={() => setFilter('archived')}>Show archived</Button>
          </EmptyState>
        ) : (
          <EmptyState title="No archived projects">
            <p className="text-fg-3 max-w-[420px] -mt-4">Archive a concept you are not pursuing to take it off the active list. Nothing is deleted, and you can restore it here.</p>
            <Button size="sm" onClick={() => setFilter('active')}>Show active</Button>
          </EmptyState>
        )}
      </>
    );
  }
  // rows that share a title show when each was made, so their actions can be told apart:
  // seconds normally, milliseconds when two land in one second, then the shortest id tail that differs.
  // every step compares the label people see, not the instant: a DST fold or another year can print the same
  const createdLabel = (project: Project) => {
    const twins = shown.filter((other) => other !== project && titleOf(other) === titleOf(project));
    if (twins.length === 0) return undefined;
    const seconds = createdStamp(project.createdAt);
    const sameSecond = twins.filter((other) => createdStamp(other.createdAt) === seconds);
    if (sameSecond.length === 0) return seconds;
    const millis = createdStamp(project.createdAt, 3);
    const sameMilli = sameSecond.filter((other) => createdStamp(other.createdAt, 3) === millis);
    if (sameMilli.length === 0) return millis;
    let n = 4;
    while (sameMilli.some((other) => other.id.slice(-n) === project.id.slice(-n))) n++;
    return `${millis} · ${project.id.slice(-n)}`;
  };
  return (
    <>
      {undo}
      <ul className="m-0 p-0 list-none flex flex-col gap-2">
        {shown.map((project) => (
          <li key={project.id}>
            <ProjectRow project={project} summary={summaryOf(project.id)} created={createdLabel(project)} onUpdate={onUpdate}
              onArchived={() => { setArchived(project); setUndoError(undefined); }} />
          </li>
        ))}
      </ul>
    </>
  );
}

type RowProps = { project: Project; summary: ProjectSummary | undefined; /** Set when another row has the same title. */ created: string | undefined; onUpdate: Props['onUpdate']; onArchived: () => void };

/** One project: a link into its furthest stage, plus rename and archive (or restore) beside it. */
function ProjectRow({ project, summary, created, onUpdate, onArchived }: RowProps) {
  const [mode, setMode] = useState<'view' | 'rename' | 'archive'>('view');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const renameRef = useRef<HTMLButtonElement>(null);
  const archiveRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (mode === 'archive') confirmRef.current?.focus(); }, [mode]);
  const archived = isArchived(project);
  const title = projectTitle(project, summary?.scriptTitle);
  const name = created ? `${title} (created ${created})` : title;
  const frame = <Frame width={45}>{summary?.thumbnailAssetId && <img src={assetUrl(summary.thumbnailAssetId)} alt="" loading="lazy" decoding="async" />}</Frame>;

  const run = async (input: UpdateProjectRequest, after: () => void) => {
    setBusy(true);
    setError(undefined);
    try {
      await onUpdate(project.id, input);
      after();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  // leaving rename or archive returns focus to the action that opened it
  const back = (trigger: typeof renameRef) => { setMode('view'); setError(undefined); requestAnimationFrame(() => trigger.current?.focus()); };

  if (mode === 'rename') return <RenameForm project={project} title={title} frame={frame} busy={busy} error={error} onCancel={() => back(renameRef)} onSave={(title) => run({ title }, () => back(renameRef))} />;

  const stageIndex = summary ? stages.findIndex((s) => s.key === summary.stage) : -1;
  return (
    <div>
      {/* phone: the actions move under the row, so the title keeps the width */}
      <div className="flex gap-2 max-[699px]:flex-col max-[699px]:gap-0">
        <Link href={stagePath(project.id, summary?.stage ?? 'story')} className="group flex items-start gap-4 p-4 max-[699px]:pb-3 flex-1 min-w-0 rounded-sm text-inherit no-underline transition-colors duration-[var(--dur-1)] hover:bg-ink-1 hover:outline hover:outline-line-strong focus-visible:bg-ink-1">
          {frame}
          <div className="flex flex-col gap-1 flex-1 min-w-0">
            <div className="flex justify-between gap-3 items-baseline">
              <span className="serif text-20 ellip group-focus-visible:whitespace-normal group-focus-visible:wrap-anywhere max-[699px]:whitespace-normal max-[699px]:wrap-anywhere max-[699px]:line-clamp-2 max-[699px]:group-focus-visible:line-clamp-none" title={title}>{title}</span>
              <span className="num text-12 text-fg-3 flex-none">{relativeTime(project.updatedAt)}</span>
            </div>
            {/* a new project's title is its logline: say it once */}
            {title !== project.logline && <span className="ellip group-focus-visible:whitespace-normal group-focus-visible:wrap-anywhere text-13 text-fg-3" title={project.logline}>{project.logline}</span>}
            {created && <span className="num text-12 text-fg-3">created {created}</span>}
            {/* the length and mode stay together on the first line; the stage and its counts wrap beside them */}
            <div className="flex items-center gap-x-3 gap-y-1 mt-1.5 max-[699px]:flex-wrap">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 flex-1 min-w-0">
                {summary && (
                  <span className="text-12 text-fg-2 num">
                    <span className="text-fg-3">{stageIndex + 1}</span> {stages[stageIndex].label}<span className="text-fg-3"> · {summary.stageLabel}</span>
                  </span>
                )}
                {summary && summary.needsReview > 0 && <StatusMarker tone="draft">{`${summary.needsReview} to review`}</StatusMarker>}
                {summary && summary.stale > 0 && <StatusMarker tone="stale">{`${summary.stale} stale`}</StatusMarker>}
              </div>
              <div className="flex items-center gap-3 flex-none">
                <span className="text-12 text-fg-3 num">{project.targetSeconds} s</span>
                <ModeBadge mode={project.providerMode} />
              </div>
            </div>
          </div>
        </Link>
        {/* phone: 69px = 16px row padding + 45px frame + 16px gap - 8px button padding, to align the action labels with the row text. */}
        <div className="flex flex-col justify-center gap-4 flex-none max-[699px]:flex-row max-[699px]:justify-start max-[699px]:gap-2 max-[699px]:pt-1 max-[699px]:pl-[69px] max-[699px]:pb-2">
          <Button ref={renameRef} variant="text" size="sm" aria-label={`Rename ${name}`} onClick={() => { setMode('rename'); setError(undefined); }}>Rename</Button>
          {archived
            ? <Button variant="text" size="sm" busy={busy} aria-label={`Restore ${name}`} onClick={() => void run({ status: 'active' }, () => undefined)}>Restore</Button>
            : <Button ref={archiveRef} variant="text" size="sm" aria-label={`Archive ${name}`} aria-expanded={mode === 'archive'} onClick={() => { setMode(mode === 'archive' ? 'view' : 'archive'); setError(undefined); }}>Archive</Button>}
        </div>
      </div>
      {mode === 'archive' && (
        <div role="group" aria-label={`Archive ${name}?`} className="flex flex-wrap items-center gap-3 mx-4 mb-4 pt-3 border-t border-line">
          <span className="flex-1 min-w-[240px] text-13 text-fg-2">Archive this project? It leaves the active list. Nothing is deleted, and you can restore it.</span>
          <Button ref={confirmRef} size="sm" busy={busy} onClick={() => void run({ status: 'archived' }, onArchived)}>Archive project</Button>
          <Button variant="text" size="sm" disabled={busy} onClick={() => back(archiveRef)}>Cancel archive</Button>
        </div>
      )}
      {error && <p className="ferr mx-4 mb-3" role="alert"><CrossIcon /><span>{error}. Nothing changed.</span></p>}
    </div>
  );
}

function RenameForm({ project, title: shownTitle, frame, busy, error, onCancel, onSave }: { project: Project; title: string; frame: ReactNode; busy: boolean; error?: string; onCancel: () => void; onSave: (title: string) => void }) {
  const [title, setTitle] = useState(shownTitle);
  const [empty, setEmpty] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) { setEmpty(true); return; }
    if (title.trim() === shownTitle) { onCancel(); return; }
    onSave(title.trim());
  };
  return (
    <form noValidate onSubmit={submit} onKeyDown={(event) => { if (event.key === 'Escape') onCancel(); }} className="flex items-start gap-4 p-4">
      {frame}
      <div className="flex flex-col gap-3 flex-1 min-w-0">
        <Field label="Project title" error={empty ? 'Give the project a title.' : error && `${error}. The old title is kept.`}>
          {(control) => <input {...control} autoFocus className="input" maxLength={200} value={title} onChange={(event) => { setTitle(event.target.value); setEmpty(false); }} />}
        </Field>
        <span className="ellip text-13 text-fg-3">{project.logline}</span>
        <div className="flex gap-2">
          <Button type="submit" size="sm" busy={busy}>Save title</Button>
          <Button variant="text" size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </form>
  );
}

// to the second: a retried create often lands in the same minute
const createdStamp = (iso: string, fractionalSecondDigits?: 3) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits, hourCycle: 'h23' });

export function relativeTime(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  if (minutes < 48 * 60) return 'yesterday';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

const durations = [30, 45, 60];

type FormProps = {
  logline: string;
  setLogline: (value: string) => void;
  onCreate: Props['onCreate'];
  plannedCapUsdMicros: number | null;
  /** Hidden when the empty project list already shows the example card. */
  offerExample: boolean;
};

function NewProjectForm({ logline, setLogline, onCreate, plannedCapUsdMicros, offerExample }: FormProps) {
  const [tropes, setTropes] = useState<string[]>([]);
  const [targetSeconds, setTargetSeconds] = useState(45);
  const [providerMode, setProviderMode] = useState<ProviderMode>('mock');
  const [visualStyle, setVisualStyle] = useState<'anime' | 'photoreal'>('anime');
  const [styleReference, setStyleReference] = useState('');
  const [confirmFal, setConfirmFal] = useState(false);
  // validate on blur and on submit, then live while the error shows
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const loglineRef = useRef<HTMLTextAreaElement>(null);
  const error = touched ? loglineError(logline) : undefined;
  const words = countWords(logline);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (loglineError(logline)) { loglineRef.current?.focus(); return; }
    setBusy(true);
    setCreateError(undefined);
    try {
      await onCreate({ logline: logline.trim(), tropes, targetSeconds, providerMode, visualStyle,
        styleReference: visualStyle === 'anime' ? styleReference.trim() || undefined : undefined });
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  const toggleTrope = (trope: string) => setTropes((current) => current.includes(trope) ? current.filter((t) => t !== trope) : [...current, trope]);

  return (
    <form noValidate onSubmit={submit} aria-labelledby="new-h" className="flex flex-col gap-6 pt-8 border-t border-line">
      <div className="flex justify-between items-center">
        <h2 id="new-h" className="text-20 font-semibold">New microdrama</h2>
        {offerExample && <Button variant="text" size="sm" onClick={() => { setLogline(exampleLogline); setTropes(['contract marriage', 'revenge', 'heir']); }}>use an example</Button>}
      </div>
      <Field label="Logline" aside={words > 0 ? <span className={error ? 'num text-red-text' : 'num'}>{words} {words === 1 ? 'word' : 'words'}</span> : undefined} error={error}
        help={error ? undefined : 'Who wants what, and what stands in the way. The hook comes from the first conflict.'}>
        {(control) => <textarea ref={loglineRef} {...control} className="input lg" rows={3} value={logline} onChange={(event) => setLogline(event.target.value)} onBlur={() => { if (logline.trim()) setTouched(true); }} placeholder="A ... who wants ... must ... before ..." />}
      </Field>
      <Field label="Tropes" aside="optional" group>
        {() => (
          <div className="flex flex-wrap gap-x-2 gap-y-3">
            {tropeOptions.map((trope) => (
              <button key={trope} type="button" className="toggle" aria-pressed={tropes.includes(trope)} onClick={() => toggleTrope(trope)}>
                {tropes.includes(trope) && <CheckIcon />}{trope}
              </button>
            ))}
          </div>
        )}
      </Field>
      <Field label="Target length" group help={`about ${Math.round(targetSeconds / 4.5)} shots of 3–5 s`}>
        {() => (
          <div className="seg">
            {durations.map((seconds) => (
              <label key={seconds}><input className="sr-only" type="radio" name="target" value={seconds} checked={targetSeconds === seconds} onChange={() => setTargetSeconds(seconds)} />{seconds} s</label>
            ))}
          </div>
        )}
      </Field>
      <div className="flex flex-col gap-3">
        <Field label="Visual style" group>
          {() => <div className="seg">{(['anime', 'photoreal'] as const).map((mode) => (
            <label key={mode} className="max-[699px]:min-h-11">
              <input className="sr-only" type="radio" name="visual-style" value={mode} checked={visualStyle === mode} onChange={() => setVisualStyle(mode)} />
              {mode === 'anime' ? 'Anime' : 'Photoreal'}
            </label>
          ))}</div>}
        </Field>
        {visualStyle === 'anime' && <Field label="Anime style reference" aside="optional" help="Use this show's visual traits, not its characters or world.">
          {(control) => <input {...control} className="input min-h-11 max-[699px]:!text-16" maxLength={80} value={styleReference} onChange={(event) => setStyleReference(event.target.value)} placeholder="Show title" />}
        </Field>}
      </div>
      <Field label="Provider" group>
        {() => (
          <div className="flex gap-3 items-stretch max-[699px]:flex-col">
            <label className="radio">
              <input className="sr-only" type="radio" name="provider" value="mock" checked={providerMode === 'mock'} onChange={() => { setProviderMode('mock'); setConfirmFal(false); }} />
              <span className="o" aria-hidden="true" />
              <span><span className="t block">free local preview <span className="text-fg-3 num">· $0</span></span><span className="d2 block">Template writing and local frames. Nothing leaves this machine.</span></span>
            </label>
            <label className="radio paid">
              {/* paid needs one explicit confirm below; choosing it only opens that */}
              <input className="sr-only" type="radio" name="provider" value="fal" checked={providerMode === 'fal'} onChange={() => setConfirmFal(true)} />
              <span className="o" aria-hidden="true" />
              <span><span className="t block">paid AI (fal.ai) <span className="paid-tag">· paid</span></span><span className="d2 block num">AI writing, frames and clips from fal.ai, a paid service. <span className="paid-tag">{plannedCapUsdMicros !== null ? <>Spends from the {usd(plannedCapUsdMicros, { whole: true })} plan;</> : 'Spends real money;'}</span> first pass up to {usd(falFirstPassUsdMicros)}.</span></span>
            </label>
          </div>
        )}
      </Field>
      {confirmFal && (
        <div className="banner max-[699px]:flex-wrap max-[699px]:gap-y-3" role="group" aria-label="Confirm paid provider">
          <AlertIcon className="i size-[18px] text-amber" />
          <p className="flex-1 text-13 text-fg-2 max-[699px]:basis-[calc(100%-34px)]"><PaidQuestion plannedCapUsdMicros={plannedCapUsdMicros} free="Creating the project costs nothing." /></p>
          <Button variant="text" size="sm" onClick={() => setConfirmFal(false)}>Keep free local preview</Button>
          <Button size="sm" onClick={() => { setProviderMode('fal'); setConfirmFal(false); }}>Use paid AI (fal.ai)</Button>
        </div>
      )}
      {createError && (
        <div className="banner err" role="alert">
          <span className="flex-1"><span className="what">The project was not created.</span> <span className="text-fg-3">{createError}. Your logline is kept; nothing was charged.</span></span>
        </div>
      )}
      <div className="flex items-center gap-4 max-[699px]:flex-wrap max-[699px]:gap-y-2">
        <Button type="submit" variant="primary" busy={busy} aria-label={createError ? 'Try again' : 'Start a new episode'} estimate={providerMode === 'mock' ? '$0 · free local preview' : '$0 now · paid AI (fal.ai)'}>{createError ? 'Try again' : 'Start a new episode'}</Button>
        <span className="text-12 text-fg-3">{providerMode === 'mock' ? 'You can switch this project to paid AI (fal.ai) later.' : 'Nothing is charged until you press a generate button.'}</span>
      </div>
    </form>
  );
}
