import { useRef, useState, type FormEvent } from 'react';
import type { NewProjectInput, ProviderMode } from '../../shared';
import { exampleLogline, falFirstPassUsdMicros, tropeOptions, type ProjectRow } from '../data/fixtures';
import { Link, stagePath } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Field } from '../ui/Field';
import { Frame } from '../ui/Frame';
import { CheckIcon, CrossIcon } from '../ui/icons';
import { ModeBadge } from '../ui/ModeBadge';
import { StatusMarker } from '../ui/StatusMarker';
import { usd } from '../ui/SpendMeter';

export type ProjectsLoad = { status: 'loading' } | { status: 'ready'; projects: ProjectRow[] } | { status: 'error'; message: string };

type Props = {
  load: ProjectsLoad;
  onRetry: () => void;
  onCreate: (input: NewProjectInput) => Promise<void>;
  /** Shown under the list: the planned and hard stops from the spend ledger. */
  spendLine: { spentUsdMicros: number; plannedCapUsdMicros: number; hardCapUsdMicros: number };
};

export function StartScreen({ load, onRetry, onCreate, spendLine }: Props) {
  const [logline, setLogline] = useState('');
  return (
    <main className="flex-1 px-16 pt-14 pb-16 max-[1180px]:px-8 max-[1180px]:pt-12">
      <div className="mx-auto max-w-[1312px] grid grid-cols-[minmax(0,528px)_minmax(0,640px)] justify-between gap-x-16 gap-y-14 max-[1180px]:grid-cols-1 max-[1180px]:max-w-[640px]">
        <div className="flex flex-col gap-10">
          <div className="flex flex-col gap-3">
            <h1 className="serif text-44 font-normal tracking-[-0.02em]">Logline in.<br />Episode out.</h1>
            <p className="text-fg-2 text-16 max-w-[440px]">Write the hook, approve each frame, and watch a 9:16 episode — one shot at a time, with every cent on the meter.</p>
          </div>
          <NewProjectForm logline={logline} setLogline={setLogline} onCreate={onCreate} plannedCapUsdMicros={spendLine.plannedCapUsdMicros}
            offerExample={!(load.status === 'ready' && load.projects.length === 0)} />
        </div>
        <section aria-labelledby="projects-h" className="flex flex-col gap-2">
          <div className="flex justify-between items-baseline pb-3 mb-2 border-b border-line">
            <h2 id="projects-h" className="text-13 font-medium text-fg-2">
              Projects {load.status === 'ready' && load.projects.length > 0 && <span className="num text-fg-3">{load.projects.length}</span>}
            </h2>
            {load.status === 'ready' && load.projects.length > 0 && <span className="text-12 text-fg-3">sorted by last opened</span>}
          </div>
          <ProjectList load={load} onRetry={onRetry} onUseExample={() => setLogline(exampleLogline)} />
          {load.status === 'ready' && load.projects.length > 0 && (
            <p className="mt-2 px-4 py-4 border-t border-line text-12 text-fg-3 num">
              Spend tonight <span className="text-fg-2">{usd(spendLine.spentUsdMicros)}</span> of {usd(spendLine.plannedCapUsdMicros, { whole: true })} planned · hard stop {usd(spendLine.hardCapUsdMicros, { whole: true })}
            </p>
          )}
        </section>
      </div>
    </main>
  );
}

function ProjectList({ load, onRetry, onUseExample }: { load: ProjectsLoad; onRetry: () => void; onUseExample: () => void }) {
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
        <p className="text-fg-3 max-w-[420px] -mt-4">A project holds one episode: its bible, script, shot list, frames and clips. Start with a logline — mock mode costs nothing.</p>
        <div className="flex flex-col gap-2 p-4 bg-ink-1 border border-line rounded-sm max-w-[480px]">
          <span className="text-12 text-fg-3">Example logline</span>
          <span className="serif text-[17px]/6">“{exampleLogline}”</span>
          <Button size="sm" className="self-start mt-1" onClick={onUseExample}>Use this logline</Button>
        </div>
      </EmptyState>
    );
  }
  return (
    <ul className="m-0 p-0 list-none flex flex-col gap-2">
      {load.projects.map((project) => <li key={project.id}><ProjectRowLink project={project} /></li>)}
    </ul>
  );
}

function ProjectRowLink({ project }: { project: ProjectRow }) {
  return (
    <Link href={stagePath(project.id, 'story')} className="flex gap-4 p-4 rounded-sm text-inherit no-underline transition-colors duration-[var(--dur-1)] hover:bg-ink-1 hover:outline hover:outline-line-strong focus-visible:bg-ink-1">
      <Frame width={45}>{project.posterUrl && <img src={project.posterUrl} alt="" />}</Frame>
      <div className="flex flex-col gap-1 flex-1 min-w-0">
        <div className="flex justify-between gap-3 items-baseline">
          <span className="serif text-20 ellip">{project.title}</span>
          <span className="num text-12 text-fg-3 flex-none">{relativeTime(project.updatedAt)}</span>
        </div>
        <span className="ellip text-13 text-fg-3">{project.logline}</span>
        <div className="flex items-center gap-3 mt-1.5">
          <StatusMarker tone={project.progress.tone}>{project.progress.label}</StatusMarker>
          <span className="flex-1" />
          <ModeBadge mode={project.providerMode} />
          <span className="num text-13 text-fg-2 w-[52px] text-right">{usd(project.spentUsdMicros)}</span>
        </div>
      </div>
    </Link>
  );
}

export function relativeTime(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  if (minutes < 48 * 60) return 'yesterday';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

const MIN_WORDS = 12;
const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** Returns the field error for a logline, or undefined when it is usable. */
export function loglineError(logline: string): string | undefined {
  const words = countWords(logline);
  if (words === 0) return 'Write a logline first: who wants what, and what stands in the way.';
  if (words < MIN_WORDS) return `Too short to write a hook from. Say who wants what, and what stands in the way (${MIN_WORDS} words or more).`;
  return undefined;
}

const durations = [30, 45, 60];

type FormProps = {
  logline: string;
  setLogline: (value: string) => void;
  onCreate: Props['onCreate'];
  plannedCapUsdMicros: number;
  /** Hidden when the empty project list already shows the example card. */
  offerExample: boolean;
};

function NewProjectForm({ logline, setLogline, onCreate, plannedCapUsdMicros, offerExample }: FormProps) {
  const [tropes, setTropes] = useState<string[]>([]);
  const [targetSeconds, setTargetSeconds] = useState(45);
  const [providerMode, setProviderMode] = useState<ProviderMode>('mock');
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
      await onCreate({ logline: logline.trim(), tropes, targetSeconds, providerMode });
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
          <div className="flex flex-wrap gap-2">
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
      <Field label="Provider" group>
        {() => (
          <div className="flex gap-3 items-stretch">
            <label className="radio">
              <input className="sr-only" type="radio" name="provider" value="mock" checked={providerMode === 'mock'} onChange={() => setProviderMode('mock')} />
              <span className="o" aria-hidden="true" />
              <span><span className="t block">mock <span className="text-fg-3 num">· $0</span></span><span className="d2 block">Template writing and local frames. Nothing leaves this machine.</span></span>
            </label>
            <label className="radio">
              <input className="sr-only" type="radio" name="provider" value="fal" checked={providerMode === 'fal'} onChange={() => setProviderMode('fal')} />
              <span className="o" aria-hidden="true" />
              <span><span className="t block">fal <span className="text-fg-3">· paid</span></span><span className="d2 block num">First pass up to {usd(falFirstPassUsdMicros)}. Counts toward {usd(plannedCapUsdMicros, { whole: true })}.</span></span>
            </label>
          </div>
        )}
      </Field>
      {createError && (
        <div className="banner err" role="alert">
          <span className="flex-1"><span className="what">The project was not created.</span> <span className="text-fg-3">{createError}. Your logline is kept; nothing was charged.</span></span>
        </div>
      )}
      <div className="flex items-center gap-4">
        <Button type="submit" variant="primary" busy={busy} estimate={providerMode === 'mock' ? '$0 · mock' : '$0 now · fal'}>{createError ? 'Try again' : 'Create project'}</Button>
        <span className="text-12 text-fg-3">{providerMode === 'mock' ? 'You can switch to fal per project later.' : 'Nothing is charged until you press a generate button.'}</span>
      </div>
    </form>
  );
}
