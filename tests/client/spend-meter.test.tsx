// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import type { SpendLineItem } from '../../src/shared/schema/spend';
import { ninetyDaysProjectSpend, type SpendVariant } from '../support/ninetyDaysProduction';
import { ninetyDaysId } from '../support/ninetyDays';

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

  it('says in one quiet line how much of tonight is not tied to any project, only when there is some', async () => {
    const quiet = /not tied to any project/;
    expect(popoverOf(await meterAt())).not.toHaveTextContent(quiet);
    cleanup();
    const api = installFakeApi();
    Object.assign(api.spend, { unattributedSettledUsdMicros: 120_000, unattributedReservedUsdMicros: 30_000 });
    render(<App />);
    expect(popoverOf(await screen.findByRole('button', { name: /^Spend / }))).toHaveTextContent('$0.15 of this is not tied to any project.');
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
    const at = (settled: number, reserved: number) => spendLevel({ settledUsdMicros: settled, reservedUsdMicros: reserved, openReservations: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, callsByModel: [], unattributedUsdMicros: 0 });
    expect(at(17_599_999, 0)).toBe('ok');
    expect(at(17_000_000, 600_000)).toBe('warn');
    expect(at(21_999_999, 0)).toBe('warn');
    expect(at(20_000_000, 2_000_000)).toBe('stop');
  });

  describe('inside a project', () => {
    // the popover keeps tonight's view, and switches to the open project's two reads; every amount is the server's
    const projectPopover = async (edit?: (api: FakeApi) => void) => {
      const api = installFakeApi();
      edit?.(api);
      window.history.replaceState(null, '', `/projects/${ninetyDaysId}/story`);
      render(<App />);
      const popover = popoverOf(await screen.findByRole('button', { name: /^Spend / }));
      expect(popover).toHaveTextContent('Spend tonight');
      fireEvent.click(within(popover).getByRole('radio', { name: 'This project', hidden: true }));
      await within(popover).findByRole('heading', { name: 'Spend on this project', hidden: true });
      return { api, popover };
    };
    const stageRows = (popover: HTMLElement) =>
      within(within(popover).getByRole('table', { hidden: true })).getAllByRole('row', { hidden: true }).slice(1).map((row) => row.textContent);

    it('shows settled and reserved by stage and the maximum to finish the missing items', async () => {
      const { api, popover } = await projectPopover();
      expect(api.requests).toEqual(expect.arrayContaining([`GET /api/projects/${ninetyDaysId}/spend`, `GET /api/projects/${ninetyDaysId}/finish-estimate`]));
      expect(stageRows(popover)).toEqual([
        'Story$0.04$0.00', 'References$0.02$0.00', 'Keyframes$0.16$0.00', 'Clips$3.20$0.50', 'Assembly$0.00$0.00', 'Total$3.42$0.50',
      ]);
      expect(popover).toHaveTextContent('Finish missing workup to $2.50 for 5 items');
      expect(popover).toHaveTextContent('5 clips. The most it can reserve');
      // the running job's item is not in the maximum; its count and open reservation are shown on their own
      expect(popover).toHaveTextContent('In flight1 item, $0.50 reserved');
      expect(popover).toHaveTextContent('1 clip is already queued or generating, so it is not in the maximum.');
      fireEvent.click(within(popover).getByRole('radio', { name: 'Tonight', hidden: true }));
      expect(popover).toHaveTextContent('Spend tonight');
    });

    it('renders the server amounts as they are, even when the buckets do not add up to them', async () => {
      // React only groups buckets by stage; the total row is the server's own total, never a sum done here
      const { popover } = await projectPopover((api) => {
        const reads = ninetyDaysProjectSpend();
        reads.spent.settledUsdMicros = 9_990_000;
        api.projectSpend[ninetyDaysId] = reads;
      });
      expect(stageRows(popover).at(-1)).toBe('Total$9.99$0.50');
    });

    it('never shows a partial maximum as exact, and lists why each missing stage has no price', async () => {
      const { popover } = await projectPopover((api) => {
        const reads = ninetyDaysProjectSpend();
        reads.finish = {
          projectId: ninetyDaysId, maxReservationUsdMicros: 90_000, complete: false,
          stages: [
            { stage: 'references', itemCount: 0, inFlightItemCount: 0, inFlightReservationUsdMicros: 0, maxReservationUsdMicros: 0, model: null, unavailableReason: null },
            { stage: 'keyframes', itemCount: 10, inFlightItemCount: 0, inFlightReservationUsdMicros: 0, maxReservationUsdMicros: 90_000, model: 'blackforestlabs/flux-3/klein/edit-image', unavailableReason: null },
            { stage: 'clips', itemCount: 11, inFlightItemCount: 2, inFlightReservationUsdMicros: 1_000_000, maxReservationUsdMicros: null, model: null, unavailableReason: 'clips need approved keyframes' },
          ],
        };
        api.projectSpend[ninetyDaysId] = reads;
      });
      expect(popover).toHaveTextContent('Finish missing workcannot estimate');
      expect(popover).not.toHaveTextContent('up to');
      expect(popover).not.toHaveTextContent('$0.09');
      const reasons = within(popover).getByRole('list', { name: 'Why it cannot be estimated', hidden: true });
      expect(within(reasons).getAllByRole('listitem', { hidden: true }).map((li) => li.textContent)).toEqual(['11 clips: clips need approved keyframes']);
      // a blocked plan still reports the work already running
      expect(popover).toHaveTextContent('In flight2 items, $1.00 reserved');
    });

    it('shows a mock project at $0 and says why', async () => {
      const { popover } = await projectPopover((api) => {
        api.projects[0] = { ...api.projects[0], providerMode: 'mock' };
        delete api.projectSpend[ninetyDaysId];
      });
      expect(stageRows(popover).at(-1)).toBe('Total$0.00$0.00');
      expect(popover).toHaveTextContent('Finish missing worknothing missing');
      expect(popover).not.toHaveTextContent('In flight');
      expect(popover).toHaveTextContent('Mock project: every image, clip, and edit is a local placeholder, so it costs $0.');
    });

    it('says when the project reads fail and reads them again on retry', async () => {
      const { popover } = await (async () => {
        const api = installFakeApi();
        api.failNext(/finish-estimate$/);
        window.history.replaceState(null, '', `/projects/${ninetyDaysId}/story`);
        render(<App />);
        const popover = popoverOf(await screen.findByRole('button', { name: /^Spend / }));
        fireEvent.click(within(popover).getByRole('radio', { name: 'This project', hidden: true }));
        return { popover };
      })();
      expect(await within(popover).findByRole('alert', { hidden: true })).toHaveTextContent('Project spend did not load. The local server did not answer.');
      fireEvent.click(within(popover).getByRole('button', { name: 'Try again', hidden: true }));
      expect(await within(popover).findByRole('table', { hidden: true })).toBeInTheDocument();
    });

    it('has no project view outside a project', async () => {
      const popover = popoverOf(await meterAt());
      expect(within(popover).queryByRole('radio', { hidden: true })).toBeNull();
    });
  });
});
