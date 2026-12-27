// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';
import { installFakeApi } from '../support/fakeApi';
import type { SpendLineItem } from '../../src/shared/schema/spend';
import type { SpendVariant } from '../support/ninetyDaysProduction';

// the meter reads GET /api/spend; the fake server holds the ledger at each level
const meterAt = async (spend: SpendVariant = 'normal') => {
  installFakeApi({ spend });
  window.history.replaceState(null, '', '/');
  render(<App />);
  return screen.findByRole('button', { name: /^Spend / });
};

// the meter opens a native popover; read it through the meter's popovertarget, as the browser does
const popoverOf = (meter: HTMLElement) => document.getElementById(meter.getAttribute('popovertarget') ?? '')!;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('spend meter', () => {
  it('counts settled plus reserved and stays neutral below 80% of the planned cap', async () => {
    const meter = await meterAt();
    expect(meter).toHaveAttribute('data-level', 'ok');
    expect(meter).toHaveTextContent('$3.92 / $22 planned'); // $3.42 settled + $0.50 reserved
  });

  it('turns amber, and says so to screen readers, at exactly $17.60 including the reservation', async () => {
    const meter = await meterAt('warn'); // $17.10 settled + $0.50 reserved
    expect(meter).toHaveAttribute('data-level', 'warn');
    expect(meter).toHaveTextContent('$17.60 / $22 planned');
    expect(meter).toHaveAccessibleName(/near the planned stop/);
  });

  it('turns red at exactly $22 and says paid actions are off', async () => {
    const meter = await meterAt('stop'); // $21.50 settled + $0.50 reserved
    expect(meter).toHaveAttribute('data-level', 'stop');
    expect(meter).toHaveAccessibleName(/planned stop reached, paid actions are off/);
    expect(popoverOf(meter)).toHaveTextContent('Paid actions are off; mock actions and assembly still work.');
  });

  it('details settled, reserved, remaining to $22, hard stop, and calls by model', async () => {
    const meter = await meterAt();
    const popover = popoverOf(meter);
    expect(popover).toHaveRole('dialog');
    expect(popover).toHaveTextContent('Spend tonight');
    const value = (term: string, prefix = false) => within(popover).getByText(prefix ? new RegExp(`^${term}`) : term).closest('div')!.querySelector('dd');
    expect(value('Settled')).toHaveTextContent('$3.42');
    expect(value('Reserved', true)).toHaveTextContent('$0.50');
    expect(popover).toHaveTextContent('Reserved (1 open reservation)');
    expect(value('Remaining to planned $22')).toHaveTextContent('$18.08');
    expect(value('Hard stop')).toHaveTextContent('$25.00');
    const rows = within(within(popover).getByRole('table', { hidden: true })).getAllByRole('row', { hidden: true }).slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      'gpt-oss-20b4$0.04',
      'flux-3/klein/text-to-image2$0.02',
      'flux-3/klein/edit-image18$0.16',
      'wan/v2.7/image-to-video6$3.20',
    ]);
  });

  // the server's ledger is append-only: a reserved row stays, and a later settled or released row names it to close it
  const popoverWithLedger = async (edit: (lines: SpendLineItem[], open: SpendLineItem) => void) => {
    const api = installFakeApi();
    edit(api.spend.lineItems, api.spend.lineItems.find((l) => l.state === 'reserved')!);
    window.history.replaceState(null, '', '/');
    render(<App />);
    return popoverOf(await screen.findByRole('button', { name: /^Spend / }));
  };
  const follow = (open: SpendLineItem, id: string, state: SpendLineItem['state']) =>
    ({ ...open, id, reservationId: open.id, state, actualUsdMicros: state === 'settled' ? open.estimatedUsdMicros : null });

  it.each([['settled'], ['released']] as const)('counts no open reservation once a %s row closes it', async (state) => {
    const popover = await popoverWithLedger((lines, open) => lines.push(follow(open, 'closes-it', state)));
    expect(popover).toHaveTextContent('Reserved$');
    expect(popover).not.toHaveTextContent(/open reservation|running/);
  });

  it('counts a submitted reservation of a failed needs_reconcile job as open, and never calls it running', async () => {
    // src/server/jobs/attempts.ts: an ambiguous submit fails the job but keeps its reserved and submitted rows open
    const popover = await popoverWithLedger((lines, open) => lines.push(follow(open, 'submitted-then-failed', 'submitted')));
    expect(popover).toHaveTextContent('Reserved (1 open reservation)$0.50');
    expect(popover).not.toHaveTextContent(/running/);
  });

  it('counts each open reservation of one job, not the job once', async () => {
    const popover = await popoverWithLedger((lines, open) => lines.push({ ...open, id: 'second-item-of-the-same-job', reservationId: 'r2' }));
    expect(popover).toHaveTextContent('Reserved (2 open reservations)');
  });

  it('puts the thresholds on the boundary, one micro-dollar below stays lower', async () => {
    expect(await meterAt('warn')).toHaveAttribute('data-level', 'warn');
    // loaded after the behavior assertion so this test reaches it on a base without the module
    const modulePath = '../../src/client/ui/SpendMeter';
    const { spendLevel } = (await import(/* @vite-ignore */ modulePath)) as typeof import('../../src/client/ui/SpendMeter');
    const at = (settled: number, reserved: number) => spendLevel({ settledUsdMicros: settled, reservedUsdMicros: reserved, openReservations: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, callsByModel: [] });
    expect(at(17_599_999, 0)).toBe('ok');
    expect(at(17_000_000, 600_000)).toBe('warn');
    expect(at(21_999_999, 0)).toBe('warn');
    expect(at(20_000_000, 2_000_000)).toBe('stop');
  });
});
