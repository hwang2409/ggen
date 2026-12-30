import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Project, ProviderMode } from '../../shared';
import { listSeriesJobs, writingEstimate } from '../data/api';
import type { SpendSummary } from '../data/fixtures';
import { navigate, useStagePath, useRoute } from '../route';
import { Button } from '../ui/Button';
import { ChevronDownIcon, LockIcon } from '../ui/icons';
import { ModeBadge } from '../ui/ModeBadge';
import { SideSheet } from '../ui/SideSheet';
import { paidStop, usd } from '../ui/SpendMeter';

/** The paid question the start screen and the project switch both ask, in the same words. `free` names what the step itself costs. */
export function PaidQuestion({ plannedCapUsdMicros, free }: { plannedCapUsdMicros: number | null; free: string }) {
  return <><span className="what">Use paid AI generation (fal.ai) for this project?</span> Each generate button then spends real money{plannedCapUsdMicros !== null && <> from the {usd(plannedCapUsdMicros, { whole: true })} plan</>}. {free}</>;
}

/** Opens the project's provider sheet; the story's placeholder label uses it. A no-op outside a project. */
const OpenModeSwitch = createContext<() => void>(() => undefined);
export const useOpenModeSwitch = () => useContext(OpenModeSwitch);

type Props = {
  project: Project;
  episode: number;
  spend: SpendSummary | null;
  /** From /api/health: whether this machine has a fal.ai key. Null until it answers. */
  falReady: boolean | null;
  /** PATCHes the project; rejects with a readable message. */
  onSwitch: (mode: ProviderMode) => Promise<void>;
  /** Lays out the page with the chip in its bar; the sheet and its opener cover the whole page. */
  children: (chip: ReactNode) => ReactNode;
};

/** Why switching this project to paid AI is refused right now, or null. Switching spends nothing; these are the states in which nothing paid could run after it. */
function switchBlock(spend: SpendSummary | null, falReady: boolean | null, writing: number | null): string | null {
  if (falReady === false) return 'fal.ai is not set up on this machine: add FAL_AI_KEY to .env and restart the app.';
  if (!spend || falReady === null) return 'Checking the spend ledger…';
  const stop = paidStop(spend);
  if (stop) return stop;
  const left = Math.max(0, Math.min(spend.plannedCapUsdMicros, spend.hardCapUsdMicros) - spend.settledUsdMicros - spend.reservedUsdMicros);
  if (writing !== null && writing > left) return `Only ${usd(left)} is left before the planned cap, less than one AI writing pass (about ${usd(writing)}).`;
  return null;
}

/** The header's mode chip as a button, and the sheet it opens: free to paid behind one confirmation, paid back to free at once. */
export function ModeSwitch({ project, episode, spend, falReady, onSwitch, children }: Props) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<'ask' | 'switching' | 'done'>('ask');
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState<{ projectId: string; usd: number | null } | null>(null);
  const [paidRunning, setPaidRunning] = useState<{ projectId: string; count: number } | null>(null);
  const route = useRoute();
  const href = useStagePath(project.id);
  const confirm = useRef<HTMLButtonElement>(null);
  // the direction is fixed when the sheet opens, so the switch does not swap its content while it closes
  const [toPaid, setToPaid] = useState(project.providerMode === 'mock');
  // the story's placeholder label asks about writing; the chip switches frames and clips too
  const [forWriting, setForWriting] = useState(false);
  const show = (writing = false) => { setForWriting(writing); setToPaid(project.providerMode === 'mock'); setStep('ask'); setError(null); setPaidRunning(null); setOpen(true); };
  // the price comes from the server each time the sheet opens for a free project; nothing is reserved
  useEffect(() => {
    if (!open || !toPaid) return;
    let current = true;
    writingEstimate(project.id, episode).then((e) => current && setWriting({ projectId: project.id, usd: e.maxReservationUsdMicros }), () => current && setWriting({ projectId: project.id, usd: null }));
    return () => { current = false; };
  }, [open, toPaid, project.id, episode]);
  const price = writing?.projectId === project.id ? writing.usd : null;
  // back to free: a paid job already running keeps its provider, so it finishes and is charged; the sheet says so
  useEffect(() => {
    if (!open || toPaid) return;
    let current = true;
    listSeriesJobs(project.id).then((jobs) => current && setPaidRunning({ projectId: project.id, count: jobs.filter((j) => j.provider === 'fal' && !['complete', 'failed', 'cancelled'].includes(j.status)).length }), () => undefined);
    return () => { current = false; };
  }, [open, toPaid, project.id]);
  const running = paidRunning?.projectId === project.id ? paidRunning.count : 0;
  const block = toPaid && step === 'ask' ? switchBlock(spend, falReady, price) : null;

  const run = async (mode: ProviderMode) => {
    setStep('switching');
    setError(null);
    try {
      await onSwitch(mode);
      if (mode === 'fal') setStep('done');
      else setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStep('ask');
    }
  };
  const used = spend ? spend.settledUsdMicros + spend.reservedUsdMicros : 0;
  const onStory = route.screen === 'story';

  return (
    <OpenModeSwitch.Provider value={() => show(true)}>
      {children(
        <button type="button" className={`mode ${project.providerMode}`} aria-haspopup="dialog" onClick={() => show()}
          aria-label={`${project.providerMode === 'fal' ? 'Paid AI (fal.ai)' : 'Free local preview'}. Change how this project generates`}>
          <ModeBadge mode={project.providerMode} bare /><ChevronDownIcon className="i size-3 text-fg-3" />
        </button>,
      )}
      <SideSheet open={open} title={step === 'done' ? 'This project now uses paid AI' : toPaid ? (forWriting ? 'Switch to AI writing' : 'Use paid AI (fal.ai)') : 'Switch to the free local preview'}
        busy={step === 'switching'} initialFocus={confirm} onClose={() => setOpen(false)}>
        {step === 'done' ? (
          <div className="flex flex-col gap-5">
            <p className="text-14 text-fg-2">Nothing was rewritten and nothing was charged. Your story is still the placeholder. Rewrite it with AI from the story page: each rewrite shows its price and waits for your click.</p>
            <div className="flex gap-2 justify-end">
              <Button ref={confirm} variant="primary" onClick={() => { setOpen(false); if (!onStory) navigate(href('story')); }}>{onStory ? 'Back to the story' : 'Open the story'}</Button>
            </div>
          </div>
        ) : toPaid ? (
          <div className="flex flex-col gap-5">
            <p className="text-14 text-fg-2"><PaidQuestion plannedCapUsdMicros={spend?.plannedCapUsdMicros ?? null} free="Switching costs nothing, and nothing is rewritten on its own." /></p>
            <dl className="flex flex-col m-0">
              <div className="kv"><dt>Rewrite this story with AI</dt><dd>{price === null ? '…' : `about ${usd(price)}`}</dd></div>
              <div className="kv"><dt>Spent so far, all projects</dt><dd>{spend ? usd(used) : '…'}</dd></div>
              <div className="kv"><dt>Planned cap</dt><dd>{spend ? usd(spend.plannedCapUsdMicros) : '…'}</dd></div>
              <div className="kv"><dt>Hard cap</dt><dd>{spend ? usd(spend.hardCapUsdMicros) : '…'}</dd></div>
            </dl>
            <p className="text-13 text-fg-3">Frames and clips are priced on their own buttons. You can switch back to the free local preview at any time; everything made so far stays.</p>
            {block && <p className="text-13 text-fg-2 inline-flex items-start gap-1.5" role="status"><LockIcon className="i size-3.5 mt-[3px] flex-none" />{block}</p>}
            {error && <p className="text-13 text-red-text" role="alert">The project was not switched: {error}. Nothing was charged.</p>}
            <div className="flex gap-2 justify-end flex-wrap">
              <Button variant="text" disabled={step === 'switching'} onClick={() => setOpen(false)}>Keep free local preview</Button>
              <Button ref={confirm} variant="primary" busy={step === 'switching'} disabled={Boolean(block)} onClick={() => void run('fal')}>Use paid AI (fal.ai)</Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <p className="text-14 text-fg-2">Generate buttons then cost $0: the free local preview writes placeholder text and draws placeholder frames on this machine. Everything made so far stays, and nothing is regenerated.{running > 0 && ` ${running === 1 ? 'The paid job already running finishes on paid AI and is' : `The ${running} paid jobs already running finish on paid AI and are`} still charged.`}</p>
            {error && <p className="text-13 text-red-text" role="alert">The project was not switched: {error}.</p>}
            <div className="flex gap-2 justify-end flex-wrap">
              <Button variant="text" disabled={step === 'switching'} onClick={() => setOpen(false)}>Keep paid AI</Button>
              <Button ref={confirm} variant="primary" busy={step === 'switching'} onClick={() => void run('mock')}>Use free local preview</Button>
            </div>
          </div>
        )}
      </SideSheet>
    </OpenModeSwitch.Provider>
  );
}
