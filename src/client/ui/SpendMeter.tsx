import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ProjectSpendStage, ResumeRefusedResponse, UpdateSpendSettingsRequest, type OpenReservation, type Project } from '../../shared';
import { ApiError, loadProjectSpend, type ProjectSpend } from '../data/api';
import type { SpendSummary } from '../data/fixtures';
import { loadSpend, resumePaid, saveSpendSettings } from '../data/production';
import { Button } from './Button';
import { ChevronDownIcon, CrossIcon } from './icons';

export type SpendLevel = 'ok' | 'warn' | 'stop';

/** Settled + reserved counts, never settled alone. Amber at 80% of the planned cap ($17.60 of $22), red at the cap or while paid work is paused. */
export function spendLevel(spend: SpendSummary): SpendLevel {
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  if (spend.paidDisabled || used >= spend.plannedCapUsdMicros) return 'stop';
  if (used * 5 >= spend.plannedCapUsdMicros * 4) return 'warn';
  return 'ok';
}

/** `$3.42`; `whole` drops `.00` for caps (`$22`). */
export function usd(micros: number, { whole = false } = {}): string {
  return `$${(micros / 1_000_000).toFixed(whole && micros % 1_000_000 === 0 ? 0 : 2)}`;
}

/** Why every paid action is off, or null. The server's safety pause can hold under the cap, so it is named before the cap. */
export function paidStop(spend: SpendSummary): string | null {
  if (spend.paidDisabled) return 'Paid generation is paused: a provider charged more than its reserved estimate.';
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  if (used >= spend.plannedCapUsdMicros) return `Planned spend reached: ${usd(used)} of ${capLabel(spend.plannedCapUsdMicros)}. Paid generation is off.`;
  return null;
}

/** `blackforestlabs/flux-3/klein/edit-image` -> `flux-3/klein/edit-image`: the vendor prefix does not fit the 340 px popover. */
const shortModel = (model: string) => (model.includes('/') ? model.slice(model.indexOf('/') + 1) : model);

const pct = (micros: number, cap: number) => `${Math.min(100, (micros / cap) * 100).toFixed(1)}%`;

const levelWords: Record<SpendLevel, string> = { ok: '', warn: ', near the planned cap', stop: ', planned cap reached, paid actions are off' };

/** Other screens open the ledger with `popoverTarget={ledgerPopoverId}`: there is one meter per page. */
export const ledgerPopoverId = 'spend-ledger';
const popoverId = ledgerPopoverId;

/** Persistent top-right meter. The button opens a native popover with the ledger breakdown; there is never a bypass. */
export function SpendMeter({ spend, project, episode, onSpend }: { spend: SpendSummary; project?: Project; episode?: number; onSpend: (spend: SpendSummary) => void }) {
  // the meter shows the total across projects, so the popover opens on it; inside a project it can switch to that project
  const [view, setView] = useState<'all' | 'project'>('all');
  // counts popover openings, so the project view reads the ledger again each time it is shown
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    const popover = document.getElementById(popoverId);
    const onToggle = (event: Event) => { if ((event as ToggleEvent).newState === 'open') setOpened((n) => n + 1); };
    popover?.addEventListener('toggle', onToggle);
    return () => popover?.removeEventListener('toggle', onToggle);
  }, []);
  const level = spendLevel(spend);
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  const planned = spend.plannedCapUsdMicros;
  const plannedLabel = capLabel(planned);
  return (
    <>
      <button type="button" className="meter" data-level={level} popoverTarget={popoverId}
        aria-label={`Spend ${usd(used)} of ${plannedLabel} planned${spend.paidDisabled ? ', paid generation paused' : levelWords[level]}. Show details`}>
        <span className="row">
          <span aria-live="polite"><span className="v">{usd(used)}</span> <span className="cap">/ {plannedLabel}<span className="cap-word"> planned</span></span></span>
          <ChevronDownIcon className="i size-3.5 text-fg-3" />
        </span>
        <span className="bar" aria-hidden="true">
          <i style={{ width: pct(spend.settledUsdMicros, planned) }} />
          <b style={{ left: pct(spend.settledUsdMicros, planned), width: pct(spend.reservedUsdMicros, planned) }} />
        </span>
      </button>
      <div id={popoverId} popover="auto" className="popover" role="dialog" aria-labelledby={`${popoverId}-h`}>
        {project && (
          <div className="seg w-full" role="radiogroup" aria-label="Spend view">
            {(['all', 'project'] as const).map((key) => (
              <label key={key} className="flex-1 justify-center">
                <input type="radio" className="sr-only" name={`${popoverId}-view`} checked={view === key} onChange={() => setView(key)} />
                {key === 'all' ? 'All projects' : 'This project'}
              </label>
            ))}
          </div>
        )}
        {view === 'project' && project && episode !== undefined ? <ProjectPanel key={`${project.id}:${episode}`} project={project} episode={episode} reload={opened} /> : <TotalPanel spend={spend} onSpend={onSpend} />}
      </div>
    </>
  );
}

/** The ledger across projects: settled, reserved, what is left to the planned cap, and calls by model. */
function TotalPanel({ spend, onSpend }: { spend: SpendSummary; onSpend: (spend: SpendSummary) => void }) {
  const level = spendLevel(spend);
  const planned = spend.plannedCapUsdMicros;
  const plannedLabel = capLabel(planned);
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  return (
    <>
      <div className="flex justify-between items-baseline">
        <h2 id={`${popoverId}-h`} className="text-14 font-semibold">Spend, all projects</h2>
        <span className="text-12 text-fg-3">settled + reserved</span>
      </div>
      <dl className="flex flex-col m-0">
        <div className="kv"><dt>Settled</dt><dd>{usd(spend.settledUsdMicros)}</dd></div>
        <div className="kv"><dt>Reserved{spend.openReservations > 0 && <span className="text-fg-3"> ({spend.openReservations} open {spend.openReservations === 1 ? 'reservation' : 'reservations'})</span>}</dt><dd>{usd(spend.reservedUsdMicros)}</dd></div>
        <div className="kv"><dt>Left before the planned cap</dt><dd>{usd(Math.max(0, planned - used))}</dd></div>
        <div className="kv"><dt>Planned cap</dt><dd>{capLabel(planned, 2)}</dd></div>
        <div className="kv"><dt>Hard cap</dt><dd>{capLabel(spend.hardCapUsdMicros, 2)}</dd></div>
      </dl>
      <SpendCapEditor spend={spend} onSpend={onSpend} />
      <hr className="rule" />
      {spend.callsByModel.length === 0 ? <p className="text-12 text-fg-3">No paid calls yet. Free previews cost $0.</p> : (
        <table className="ptable">
          <caption className="sr-only">Calls by model</caption>
          <thead><tr><th>Model</th><th className="r">Calls</th><th className="r">Spent</th></tr></thead>
          <tbody>{spend.callsByModel.map((row) => (
            <tr key={row.model}><td className="m" title={row.model}>{shortModel(row.model)}</td><td className="r">{row.calls}</td><td className="r">{usd(row.usdMicros)}</td></tr>
          ))}</tbody>
        </table>
      )}
      {spend.unattributedUsdMicros > 0 && <p className="text-12 text-fg-3">{usd(spend.unattributedUsdMicros)} of this is not tied to any project.</p>}
      {spend.paidDisabled ? <PausedNotice spend={spend} onSpend={onSpend} /> : <p className={`text-12 ${level === 'stop' ? 'text-red-text' : level === 'warn' ? 'text-amber' : 'text-fg-3'}`}>
        {level === 'stop' ? `Planned cap reached. Paid actions are off; free local preview actions and assembly still work.`
          : level === 'warn' ? `Near the planned cap. Paid actions turn off at ${plannedLabel}.`
          : `New paid work stops at the planned cap. The ${capLabel(spend.hardCapUsdMicros - planned)} above it, up to the hard cap, only covers calls that cost more than their estimate.`}
      </p>}
    </>
  );
}

// Show stored caps exactly, even if they predate the editor's two-decimal limit.
function dollars(micros: number, minDecimals = 0): string {
  const digits = String(micros).padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '').padEnd(minDecimals, '0');
  return `${digits.slice(0, -6)}${fraction ? `.${fraction}` : ''}`;
}

const capLabel = (micros: number, minDecimals = micros % 1_000_000 ? 2 : 0) => `$${dollars(micros, minDecimals)}`;

function toMicros(value: FormDataEntryValue | null): number {
  const match = /^\$?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  return match ? Number(match[1].replaceAll(',', '') + (match[2] ?? '').padEnd(6, '0')) : NaN;
}

function SpendCapEditor({ spend, onSpend }: { spend: SpendSummary; onSpend: (spend: SpendSummary) => void }) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  const formId = `${popoverId}-caps`;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const parsed = UpdateSpendSettingsRequest.safeParse({
      plannedCapUsdMicros: toMicros(form.get('planned')),
      hardCapUsdMicros: toMicros(form.get('hard')),
    });
    setNotice('');
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.code === 'custom' ? parsed.error.issues[0].message
        : 'Enter both caps above $0, using a period for cents (up to two digits), like $1,000.25.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      onSpend(await saveSpendSettings(parsed.data));
      setNotice('Spend caps saved.');
    } catch (error) {
      setError(error instanceof ApiError && (error.status === 400 || error.status === 409) && error.code
        ? error.code : 'Could not save spend caps. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Button className="spend-cap-target self-start" aria-expanded={editing} aria-controls={editing ? formId : undefined}
        disabled={saving} onClick={() => { setEditing(!editing); setError(''); setNotice(''); }}>
        {editing ? 'Close cap editor' : 'Edit spend caps'}
      </Button>
      {editing && (
        <form id={formId} onSubmit={save} noValidate className="flex flex-col gap-2" aria-label="Spend caps" aria-describedby={`${formId}-used`}>
          <p id={`${formId}-used`} className="text-13 text-fg-2">Current spend: {capLabel(used, 2)} (settled + reserved)</p>
          <fieldset disabled={saving} className="grid grid-cols-2 gap-2 min-w-0 border-0 m-0 p-0">
            <label className="field"><span className="flabel">Planned cap (USD)</span>
              <input className="input spend-cap-input" name="planned" inputMode="decimal" defaultValue={dollars(spend.plannedCapUsdMicros)} required />
            </label>
            <label className="field"><span className="flabel">Hard cap (USD)</span>
              <input className="input spend-cap-input" name="hard" inputMode="decimal" defaultValue={dollars(spend.hardCapUsdMicros)} required />
            </label>
          </fieldset>
          {error && <p className="text-13 text-red-text" role="alert">{error}</p>}
          {notice && <p className="text-13 text-fg-2" role="status">{notice}</p>}
          <Button className="spend-cap-target self-start" variant="primary" type="submit" busy={saving}>
            {saving ? 'Saving…' : 'Save caps'}
          </Button>
        </form>
      )}
    </div>
  );
}

/** Overruns are often fractions of a cent: when any amount in a sentence is under $1, every amount in it keeps four decimals. */
const exactFor = (...amounts: number[]) => (amounts.some((micros) => micros < 1_000_000) ? (micros: number) => `$${(micros / 1_000_000).toFixed(4)}` : usd);
const callNames: Record<string, string> = { shot_list: 'shot list', character_ref: 'character reference', end_keyframe: 'end frame' };
const callName = (operation: string, model: string | null) => `${callNames[operation] ?? operation} call${model ? ` (${shortModel(model)})` : ''}`;
const clockOf = (at: string) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The server's 409 in plain words: each open call, since when, its job, and where to look. Ends without a period. */
function openCallsWords(open: OpenReservation[]): string {
  const calls = open.map((o) => `the ${callName(o.operation, o.model)} since ${clockOf(o.since)}${o.submitted ? ', already sent to the provider' : ''}${
    o.jobId ? `, in a ${(o.jobStatus ?? 'missing').replace(/_/g, ' ')} job of “${o.projectTitle ?? 'a deleted project'}”` : ', tied to no job'}`);
  const titles = [...new Set(open.flatMap((o) => (o.jobId && o.projectTitle ? [`“${o.projectTitle}”`] : [])))];
  const where = [
    titles.length > 0 && `${open.length === 1 ? 'Its job is' : 'The jobs are'} on the board of ${titles.join(' and ')}`,
    open.some((o) => !o.jobId) && 'A call tied to no job never closes on its own; release it in the spend_entries table of the database',
  ].filter(Boolean).join('. ');
  return `${open.length === 1 ? 'A paid call is' : `${open.length} paid calls are`} still open: ${calls.join('; ')}. Resume after ${open.length === 1 ? 'it settles or is released' : 'they settle or are released'}${where ? `. ${where}` : ''}`;
}
// paid run 6 paused on a captions overrun; writing calls reserve from the prompt they send since #74 merged at this time
const writingEstimateFixedAt = '2026-12-29T08:33:19Z';
const writingCalls = new Set(['bible', 'script', 'shot_list', 'captions']);

/** The overrun pause: which call passed its reservation and by how much, and the user's own way back. Nothing resumes on its own. */
function PausedNotice({ spend, onSpend }: { spend: SpendSummary; onSpend: (spend: SpendSummary) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const resumeRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (confirming) confirmRef.current?.focus(); }, [confirming]);
  const by = spend.pausedBy;
  const call = by && callName(by.operation, by.model);
  const exact = by ? exactFor(by.actualUsdMicros, by.estimatedUsdMicros, by.actualUsdMicros - by.estimatedUsdMicros) : usd;
  const fixed = by && writingCalls.has(by.operation) && by.createdAt < writingEstimateFixedAt;
  const cancel = () => { setConfirming(false); setError(undefined); requestAnimationFrame(() => resumeRef.current?.focus()); };
  const resume = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onSpend(await resumePaid());
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'reservations_open') {
        const refused = ResumeRefusedResponse.safeParse(cause.body);
        setError(refused.success ? openCallsWords(refused.data.open) : 'A paid call is still open. Resume after it settles or is released');
        loadSpend().then(onSpend, () => undefined);
      } else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-12 text-red-text">
        {by ? <>Paid generation is paused. The {call} at <time dateTime={by.createdAt}>{clockOf(by.createdAt)}</time> was
          charged <span className="num">{exact(by.actualUsdMicros)}</span> against a <span className="num">{exact(by.estimatedUsdMicros)}</span> reservation,{' '}
          <span className="num">{exact(by.actualUsdMicros - by.estimatedUsdMicros)}</span> over.</>
          : 'Paid generation is paused: a provider charged more than its reserved estimate.'}
        {' '}No new paid call starts until you resume. Free local preview actions and assembly still work.
      </p>
      {confirming ? (
        <div role="group" aria-label="Resume paid generation?" className="flex flex-col gap-3 pt-3 border-t border-line">
          <p className="text-12 text-fg-2">
            {by && <>The {call} went <span className="num">{exact(by.actualUsdMicros - by.estimatedUsdMicros)}</span> over its reservation. </>}
            {fixed ? 'That estimate was fixed after this call: writing calls now reserve from the prompt they send. '
              : 'No fix to this estimate is recorded, so the same call may overrun again. '}
            If any call costs more than its reservation, paid generation pauses again.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button ref={confirmRef} variant="primary" busy={busy} onClick={() => void resume()}>Resume paid generation</Button>
            <Button variant="text" disabled={busy} onClick={cancel}>Cancel</Button>
          </div>
        </div>
      ) : <Button ref={resumeRef} className="self-start" onClick={() => setConfirming(true)}>Resume paid generation…</Button>}
      {error && <p className="ferr" role="alert"><CrossIcon /><span>{error}. Nothing changed.</span></p>}
    </div>
  );
}

const stageNames: Record<ProjectSpendStage, [one: string, many: string, title: string]> = {
  story: ['story', 'story', 'Story'], references: ['reference', 'references', 'References'], keyframes: ['keyframe', 'keyframes', 'Keyframes'],
  end_frames: ['end frame', 'end frames', 'End frames'], clips: ['clip', 'clips', 'Clips'], assembly: ['edit', 'edits', 'Assembly'],
};
const items = (count: number, stage: ProjectSpendStage) => `${count} ${stageNames[stage][count === 1 ? 0 : 1]}`;
const title = (stage: ProjectSpendStage) => stageNames[stage][2];

/** Each state names the project it was read for; the panel treats another project's state as still loading. */
type Load = { projectId: string } & ({ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: ProjectSpend });

/** One project's spend by stage and the most its missing work could reserve. Every amount is the server's; nothing is priced here. */
function ProjectPanel({ project, episode, reload }: { project: Project; episode: number; reload: number }) {
  const [stored, setLoad] = useState<Load>({ projectId: project.id, status: 'loading' });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const projectId = project.id;
    // a reopen keeps this project's table while it reads again; anything else shows loading
    setLoad((was) => (was.status === 'ready' && was.projectId === projectId ? was : { projectId, status: 'loading' }));
    loadProjectSpend(projectId, episode).then(
      (data) => { if (current) setLoad({ projectId, status: 'ready', data }); },
      (error: unknown) => { if (current) setLoad({ projectId, status: 'error', message: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { current = false; };
  }, [project.id, episode, reload, retry]);
  // the render before the effect above still holds the last project's state: never show its amounts
  const load: Load = stored.projectId === project.id ? stored : { projectId: project.id, status: 'loading' };

  const heading = (
    <div className="flex justify-between items-baseline">
      <h2 id={`${popoverId}-h`} className="text-14 font-semibold">Spend on this project</h2>
      <span className="text-12 text-fg-3">settled + reserved</span>
    </div>
  );
  if (load.status === 'loading') return <>{heading}<p role="status" className="text-12 text-fg-3">Loading project spend…</p></>;
  if (load.status === 'error') return (
    <>{heading}
      <p role="alert" className="text-12 text-red-text">Project spend did not load. {load.message}.</p>
      <Button variant="text" className="self-start" onClick={() => setRetry((n) => n + 1)}>Try again</Button>
    </>
  );
  const { spent, finish } = load.data;
  const byStage = (stage: ProjectSpendStage) => spent.buckets.filter((b) => b.stage === stage);
  const missing = finish.stages.filter((s) => s.itemCount > 0);
  // a stage the server cannot plan has no maximum; then the total is partial and is not shown as one
  const unpriced = missing.filter((s) => s.maxReservationUsdMicros === null);
  // items a running job already covers: the server keeps them out of the maximum and reports their open reservation
  const inFlight = finish.stages.filter((s) => s.inFlightItemCount > 0);
  const count = (list: typeof missing, of: (s: (typeof missing)[number]) => number) => list.reduce((n, s) => n + of(s), 0);
  const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;
  const missingCount = count(missing, (s) => s.itemCount);
  const inFlightCount = count(inFlight, (s) => s.inFlightItemCount);
  return (
    <>
      {heading}
      <table className="ptable">
        <caption className="sr-only">Spend by stage</caption>
        <thead><tr><th>Stage</th><th className="r">Settled</th><th className="r">Reserved</th></tr></thead>
        <tbody>
          {ProjectSpendStage.options.map((stage) => {
            const buckets = byStage(stage);
            return (
              <tr key={stage}>
                <td className="m" title={buckets.map((b) => b.model ?? 'no model').join(', ') || undefined}>{title(stage)}</td>
                <td className="r">{usd(buckets.reduce((n, b) => n + b.settledUsdMicros, 0))}</td>
                <td className="r">{usd(buckets.reduce((n, b) => n + b.reservedUsdMicros, 0))}</td>
              </tr>
            );
          })}
          <tr className="total"><td className="m">Total</td><td className="r m">{usd(spent.settledUsdMicros)}</td><td className="r m">{usd(spent.reservedUsdMicros)}</td></tr>
        </tbody>
      </table>
      <hr className="rule" />
      <dl className="flex flex-col m-0">
        <div className="kv"><dt>Finish missing work</dt><dd>{
          missing.length === 0 ? 'nothing missing'
            : !finish.complete ? 'cannot estimate'
            : `up to ${usd(finish.maxReservationUsdMicros)} for ${plural(missingCount)}`}</dd></div>
        {inFlight.length > 0 && (
          <div className="kv"><dt>In flight</dt><dd>{plural(inFlightCount)}, {usd(count(inFlight, (s) => s.inFlightReservationUsdMicros))} reserved</dd></div>
        )}
      </dl>
      {!finish.complete ? (
        <ul className="flex flex-col gap-1 m-0 p-0 list-none text-12 text-fg-3" aria-label="Why it cannot be estimated">
          {unpriced.map((s) => <li key={s.stage}><span className="text-fg-2">{items(s.itemCount, s.stage)}:</span> {s.unavailableReason ?? 'no price available'}</li>)}
        </ul>
      ) : missing.length > 0 && (
        <p className="text-12 text-fg-3">{missing.map((s) => items(s.itemCount, s.stage)).join(', ')}. The most it can reserve; each call settles at its real price.</p>
      )}
      {inFlight.length > 0 && (
        <p className="text-12 text-fg-3">
          {inFlight.map((s) => items(s.inFlightItemCount, s.stage)).join(', ')} {inFlightCount === 1 ? 'is' : 'are'} already queued or generating,
          {' '}so {inFlightCount === 1 ? 'it is' : 'they are'} not in the maximum.
        </p>
      )}
      {project.providerMode === 'mock' && <p className="text-12 text-fg-3">Mock project: every image, clip, and edit is a local placeholder, so it costs $0.</p>}
    </>
  );
}
