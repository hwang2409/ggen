import type { ReactNode } from 'react';
import type { Project } from '../../shared';
import type { SpendSummary } from '../data/fixtures';
import { Link, stagePath, stages, type StageKey } from '../route';

const prerequisite: Partial<Record<StageKey, string>> = {
  cast: 'after the bible is approved',
  board: 'after the shot list is approved',
  review: 'after every clip is approved',
};
import { ModeBadge } from '../ui/ModeBadge';
import { SpendMeter } from '../ui/SpendMeter';

type Props = {
  /** Null until the ledger answers. */
  spend: SpendSummary | null;
  /** Present on the four project screens: adds the crumb, stage tabs, and mode badge. `reached` is the furthest stage with work to show (null: unknown, all open). */
  project?: { project: Project; stage: StageKey; reached: StageKey | null };
  children: ReactNode;
};

/** Top bar on every screen: product mark, project crumb and stages when inside a project, persistent spend meter. */
export function Shell({ spend, project, children }: Props) {
  return (
    <div className="app" data-stage={project?.stage}>
      <header className="topbar">
        <Link href="/" className="brand" aria-label="microdrama studio, all projects">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-word" aria-hidden="true">microdrama<span>studio</span></span>
        </Link>
        {project && (
          <>
            {/* the title may be cut; `title` gives the full title on hover, as the accessible description, and as the focus tip */}
            <div className="crumb" tabIndex={0} title={project.project.title}>
              <span className="t ellip">{project.project.title}</span>
              <span className="s num">{project.project.targetSeconds} s target</span>
            </div>
            <nav className="stages" aria-label="Stages">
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
            </nav>
          </>
        )}
        <div className="right">
          {project && <ModeBadge mode={project.project.providerMode} />}
          {spend ? <SpendMeter spend={spend} project={project?.project} /> : <span className="meter" role="status" aria-label="Loading spend"><span className="row text-fg-3">Spend …</span></span>}
        </div>
      </header>
      {children}
    </div>
  );
}
