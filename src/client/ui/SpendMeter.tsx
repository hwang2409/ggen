import { useEffect, useState, type FormEvent } from 'react';
import { ProjectSpendStage, UpdateSpendSettingsRequest, type Project } from '../../shared';
import { loadProjectSpend, type ProjectSpend } from '../data/api';
import { ApiError, saveSpendSettings } from '../data/production';
import type { SpendSummary } from '../data/fixtures';
import { Button } from './Button';
import { ChevronDownIcon } from './icons';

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

const levelWords: Record<SpendLevel, string> = { ok: '', warn: ', near the planned stop', stop: ', planned stop reached, paid actions are off' };

/** Other screens open the ledger with `popoverTarget={ledgerPopoverId}`: there is one meter per page. */
export const ledgerPopoverId = 'spend-ledger';
const popoverId = ledgerPopoverId;

/** Persistent top-right meter. The button opens a native popover with the ledger breakdown; there is never a bypass. */
export function SpendMeter({ spend, project, onSpend }: { spend: SpendSummary; project?: Project; onSpend: (spend: SpendSummary) => void }) {
  // the meter shows tonight's total, so the popover opens on it; inside a project it can switch to that project
  const [view, setView] = useState<'tonight' | 'project'>('tonight');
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
            {(['tonight', 'project'] as const).map((key) => (
              <label key={key} className="flex-1 justify-center">
                <input type="radio" className="sr-only" name={`${popoverId}-view`} checked={view === key} onChange={() => setView(key)} />
                {key === 'tonight' ? 'Tonight' : 'This project'}
              </label>
            ))}
          </div>
        )}
        {view === 'project' && project ? <ProjectPanel key={project.id} project={project} reload={opened} /> : <TonightPanel spend={spend} onSpend={onSpend} />}
      </div>
    </>
  );
}

/** Tonight's ledger: settled, reserved, what is left to the planned stop, and calls by model. */
function TonightPanel({ spend, onSpend }: { spend: SpendSummary; onSpend: (spend: SpendSummary) => void }) {
  const level = spendLevel(spend);
  const planned = spend.plannedCapUsdMicros;
  const plannedLabel = capLabel(planned);
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  return (
    <>
      <div className="flex justify-between items-baseline">
        <h2 id={`${popoverId}-h`} className="text-14 font-semibold">Spend tonight</h2>
        <span className="text-12 text-fg-3">settled + reserved</span>
      </div>
      <dl className="flex flex-col m-0">
        <div className="kv"><dt>Settled</dt><dd>{usd(spend.settledUsdMicros)}</dd></div>
        <div className="kv"><dt>Reserved{spend.openReservations > 0 && <span className="text-fg-3"> ({spend.openReservations} open {spend.openReservations === 1 ? 'reservation' : 'reservations'})</span>}</dt><dd>{usd(spend.reservedUsdMicros)}</dd></div>
        <div className="kv"><dt>Remaining to planned {plannedLabel}</dt><dd>{usd(Math.max(0, planned - used))}</dd></div>
        <div className="kv"><dt>Hard stop</dt><dd>{capLabel(spend.hardCapUsdMicros, 2)}</dd></div>
      </dl>
      <SpendCapEditor spend={spend} onSpend={onSpend} />
      <hr className="rule" />
      {spend.callsByModel.length === 0 ? <p className="text-12 text-fg-3">No paid calls yet. Mock work costs $0.</p> : (
        <table className="ptable">
          <caption className="sr-only">Calls by model</caption>
          <thead><tr><th>Model</th><th className="r">Calls</th><th className="r">Spent</th></tr></thead>
          <tbody>{spend.callsByModel.map((row) => (
            <tr key={row.model}><td className="m" title={row.model}>{shortModel(row.model)}</td><td className="r">{row.calls}</td><td className="r">{usd(row.usdMicros)}</td></tr>
          ))}</tbody>
        </table>
      )}
      {spend.unattributedUsdMicros > 0 && <p className="text-12 text-fg-3">{usd(spend.unattributedUsdMicros)} of this is not tied to any project.</p>}
      <p className={`text-12 ${level === 'stop' ? 'text-red-text' : level === 'warn' ? 'text-amber' : 'text-fg-3'}`}>
        {spend.paidDisabled ? 'Paid generation is paused: a provider charged more than its reserved estimate, so no new paid call starts. Mock actions and assembly still work.'
          : level === 'stop' ? `Planned stop reached. Paid actions are off; mock actions and assembly still work.`
          : level === 'warn' ? `Near the planned stop. Paid controls turn off at ${plannedLabel}.`
          : `Paid controls turn off at ${plannedLabel}. The last ${capLabel(spend.hardCapUsdMicros - planned)} is never used for retries.`}
      </p>
    </>
  );
}

// Keep all six decimal places when editing; a round trip must not change a cap.
function dollars(micros: number, minDecimals = 0): string {
  const digits = String(micros).padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '').padEnd(minDecimals, '0');
  return `${digits.slice(0, -6)}${fraction ? `.${fraction}` : ''}`;
}

const capLabel = (micros: number, minDecimals = micros % 1_000_000 ? 2 : 0) => `$${dollars(micros, minDecimals)}`;

function toMicros(value: FormDataEntryValue | null): number {
  const match = /^(\d*)(?:[.,](\d{1,6}))?$/.exec(String(value).trim());
  return match ? Number(match[1] + (match[2] ?? '').padEnd(6, '0')) : NaN;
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
        : 'Enter two amounts above $0, with up to six decimal places.');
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
        <form id={formId} onSubmit={save} className="flex flex-col gap-2" aria-label="Spend caps" aria-describedby={`${formId}-used`}>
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

const stageNames: Record<ProjectSpendStage, [one: string, many: string]> = {
  story: ['story', 'story'], references: ['reference', 'references'], keyframes: ['keyframe', 'keyframes'], clips: ['clip', 'clips'], assembly: ['edit', 'edits'],
};
const items = (count: number, stage: ProjectSpendStage) => `${count} ${stageNames[stage][count === 1 ? 0 : 1]}`;
const title = (stage: ProjectSpendStage) => stage[0].toUpperCase() + stage.slice(1);

/** Each state names the project it was read for; the panel treats another project's state as still loading. */
type Load = { projectId: string } & ({ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: ProjectSpend });

/** One project's spend by stage and the most its missing work could reserve. Every amount is the server's; nothing is priced here. */
function ProjectPanel({ project, reload }: { project: Project; reload: number }) {
  const [stored, setLoad] = useState<Load>({ projectId: project.id, status: 'loading' });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const projectId = project.id;
    // a reopen keeps this project's table while it reads again; anything else shows loading
    setLoad((was) => (was.status === 'ready' && was.projectId === projectId ? was : { projectId, status: 'loading' }));
    loadProjectSpend(projectId).then(
      (data) => { if (current) setLoad({ projectId, status: 'ready', data }); },
      (error: unknown) => { if (current) setLoad({ projectId, status: 'error', message: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { current = false; };
  }, [project.id, reload, retry]);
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
