import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Project } from '../../shared';
import type { SpendSummary } from '../data/fixtures';
import type { ProviderMode } from '../../shared';
import { Link, stagePath, stages, type StageKey } from '../route';

const prerequisite: Partial<Record<StageKey, string>> = {
  cast: 'after the series guide is approved',
  board: 'after the shot list is approved',
  review: 'after every clip is approved',
};
import { ModeBadge } from '../ui/ModeBadge';
import { ModeSwitch } from './ModeSwitch';
import { SpendMeter } from '../ui/SpendMeter';
import { CrossIcon } from '../ui/icons';

type Props = {
  /** Null until the ledger answers. */
  spend: SpendSummary | null;
  /** Takes the updated ledger from the meter after saving caps or resuming paid work. */
  onSpend: (spend: SpendSummary) => void;
  /** Actionable startup failure for local media assembly. */
  mediaError?: string | null;
  /** Present on the four project screens: adds the crumb, stage tabs, and mode badge. `reached` is the furthest stage with work to show (null: unknown, all open). */
  project?: { project: Project; title: string; stage: StageKey; reached: StageKey | null };
  /** From /api/health: whether paid AI can run on this machine (null until it answers). */
  falReady?: boolean | null;
  /** Switches the open project between the free local preview and paid AI; rejects with a readable message. */
  onSwitchMode?: (mode: ProviderMode) => Promise<void>;
  children: ReactNode;
};

/** Top bar on every screen: product mark, project crumb and stages when inside a project, persistent spend meter. */
export function Shell({ spend, onSpend, mediaError, project, falReady = null, onSwitchMode, children }: Props) {
  // the sample is read-only, so its mode stays a plain label
  const switchable = project && !project.project.isSample && onSwitchMode;
  const page = (right: ReactNode, body: ReactNode) => (
    <div className="app" data-stage={project?.stage}>
      <header className="topbar">
        <Link href="/" className="brand" aria-label="microdrama studio, all projects">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-word" aria-hidden="true">microdrama<span>studio</span></span>
        </Link>
        {project && (
          <>
            <Crumb title={project.title} logline={project.project.logline} targetSeconds={project.project.targetSeconds} />
            {!project.project.isSample && <nav className="stages" aria-label="Stages">
              {stages.map((stage, index) => {
                const inner = <><span className="n" aria-hidden="true">{index + 1}</span><span className="label">{stage.label}</span></>;
                const reached = project.reached === null || index <= stages.findIndex((s) => s.key === project.reached);
                if (reached || stage.key === project.stage) {
                  return <Link key={stage.key} className="stage" href={stagePath(project.project.id, stage.key)} aria-current={stage.key === project.stage ? 'page' : undefined}>{inner}</Link>;
                }
                // focusable, so keyboard and touch users can read why it is closed
                return (
                  <span key={stage.key} className="stage" role="link" aria-disabled="true" tabIndex={0} aria-describedby={`stage-why-${stage.key}`}>
                    {inner}<span id={`stage-why-${stage.key}`} className="why" aria-hidden="true">{prerequisite[stage.key]}</span>
                  </span>
                );
              })}
            </nav>}
          </>
        )}
        <div className="right">
          {right}
          {spend ? <SpendMeter spend={spend} project={project?.project} onSpend={onSpend} /> : <span className="meter" role="status" aria-label="Loading spend"><span className="row text-fg-3">Spend …</span></span>}
        </div>
      </header>
      {mediaError && (
        <div className="banner err mx-4 mt-4" role="alert">
          <CrossIcon className="i size-[18px] text-red-text" />
          <div className="flex-1 flex flex-col gap-0.5">
            <span className="what">Episode assembly is unavailable.</span>
            <span className="text-13 text-fg-2">{mediaError}</span>
          </div>
        </div>
      )}
      {body}
    </div>
  );
  if (!switchable) return page(project && <ModeBadge mode={project.project.providerMode} />, children);
  // the chip sits in the bar and the page below can open the same sheet, so the switch wraps both
  return <ModeSwitch project={project.project} spend={spend} falReady={falReady} onSwitch={onSwitchMode}>{(chip) => page(chip, children)}</ModeSwitch>;
}

/** The project title, cut to fit the bar. `title` shows all of it and the logline on hover; the button is a disclosure that shows
 *  them on keyboard focus or a tap, and its name carries the whole title for a screen reader. */
function Crumb({ title, logline, targetSeconds }: { title: string; logline: string; targetSeconds: number }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // the full title floats over the page heading and its actions: a tap elsewhere or a scroll puts it away
  // (a tap on plain page text does not blur the button in every browser)
  useLayoutEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    const close = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('scroll', close, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', close);
    };
  }, [open]);
  return (
    <div className="crumb" title={title === logline ? title : `${title}\n${logline}`} ref={root}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} onBlur={() => setOpen(false)}
        onFocus={(event) => event.currentTarget.matches(':focus-visible') && setOpen(true)}
        onKeyDown={(event) => event.key === 'Escape' && setOpen(false)}>
        <span className="t ellip">{title}</span>
        <span className="s num">{targetSeconds} s target</span>
      </button>
      {open && <div className="crumb-full"><p className="text-fg">{title}</p>{title !== logline && <p>{logline}</p>}</div>}
    </div>
  );
}
