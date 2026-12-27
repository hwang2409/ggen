import type { SpendSummary } from '../data/fixtures';
import { ChevronDownIcon } from './icons';

export type SpendLevel = 'ok' | 'warn' | 'stop';

/** Settled + reserved counts, never settled alone. Amber at 80% of the planned cap ($17.60 of $22), red at the cap. */
export function spendLevel(spend: SpendSummary): SpendLevel {
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  if (used >= spend.plannedCapUsdMicros) return 'stop';
  if (used * 5 >= spend.plannedCapUsdMicros * 4) return 'warn';
  return 'ok';
}

/** `$3.42`; `whole` drops `.00` for caps (`$22`). */
export function usd(micros: number, { whole = false } = {}): string {
  return `$${(micros / 1_000_000).toFixed(whole && micros % 1_000_000 === 0 ? 0 : 2)}`;
}

/** `blackforestlabs/flux-3/klein/edit-image` -> `flux-3/klein/edit-image`: the vendor prefix does not fit the 340 px popover. */
const shortModel = (model: string) => (model.includes('/') ? model.slice(model.indexOf('/') + 1) : model);

const pct = (micros: number, cap: number) => `${Math.min(100, (micros / cap) * 100).toFixed(1)}%`;

const levelWords: Record<SpendLevel, string> = { ok: '', warn: ', near the planned stop', stop: ', planned stop reached, paid actions are off' };

/** Other screens open the ledger with `popoverTarget={ledgerPopoverId}`: there is one meter per page. */
export const ledgerPopoverId = 'spend-ledger';
const popoverId = ledgerPopoverId;

/** Persistent top-right meter. The button opens a native popover with the ledger breakdown; there is never a bypass. */
export function SpendMeter({ spend }: { spend: SpendSummary }) {
  const level = spendLevel(spend);
  const used = spend.settledUsdMicros + spend.reservedUsdMicros;
  const planned = spend.plannedCapUsdMicros;
  const plannedLabel = usd(planned, { whole: true });
  return (
    <>
      <button type="button" className="meter" data-level={level} popoverTarget={popoverId}
        aria-label={`Spend ${usd(used)} of ${plannedLabel} planned${levelWords[level]}. Show details`}>
        <span className="row">
          <span aria-live="polite"><span className="v">{usd(used)}</span> <span className="cap">/ {plannedLabel} planned</span></span>
          <ChevronDownIcon className="i size-3.5 text-fg-3" />
        </span>
        <span className="bar" aria-hidden="true">
          <i style={{ width: pct(spend.settledUsdMicros, planned) }} />
          <b style={{ left: pct(spend.settledUsdMicros, planned), width: pct(spend.reservedUsdMicros, planned) }} />
        </span>
      </button>
      <div id={popoverId} popover="auto" className="popover" role="dialog" aria-labelledby={`${popoverId}-h`}>
        <div className="flex justify-between items-baseline">
          <h2 id={`${popoverId}-h`} className="text-14 font-semibold">Spend tonight</h2>
          <span className="text-12 text-fg-3">settled + reserved</span>
        </div>
        <dl className="flex flex-col m-0">
          <div className="kv"><dt>Settled</dt><dd>{usd(spend.settledUsdMicros)}</dd></div>
          <div className="kv"><dt>Reserved{spend.openReservations > 0 && <span className="text-fg-3"> ({spend.openReservations} open {spend.openReservations === 1 ? 'reservation' : 'reservations'})</span>}</dt><dd>{usd(spend.reservedUsdMicros)}</dd></div>
          <div className="kv"><dt>Remaining to planned {plannedLabel}</dt><dd>{usd(Math.max(0, planned - used))}</dd></div>
          <div className="kv"><dt>Hard stop</dt><dd>{usd(spend.hardCapUsdMicros)}</dd></div>
        </dl>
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
        <p className={`text-12 ${level === 'stop' ? 'text-red-text' : level === 'warn' ? 'text-amber' : 'text-fg-3'}`}>
          {level === 'stop' ? `Planned stop reached. Paid actions are off; mock actions and assembly still work.`
            : level === 'warn' ? `Near the planned stop. Paid controls turn off at ${plannedLabel}.`
            : `Paid controls turn off at ${plannedLabel}. The last ${usd(spend.hardCapUsdMicros - planned, { whole: true })} is never used for retries.`}
        </p>
      </div>
    </>
  );
}
