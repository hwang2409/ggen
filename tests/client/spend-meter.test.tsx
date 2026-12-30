// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';
import type { SpendSummary } from '../../src/client/data/fixtures';
import { ledgerPopoverId, SpendMeter, usd } from '../../src/client/ui/SpendMeter';
import { ProjectSpendStage, type Project } from '../../src/shared';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import type { SpendLineItem } from '../../src/shared/schema/spend';
import { ninetyDaysProjectSpend, noProjectSpend, type ProjectSpendReads, type SpendVariant } from '../support/ninetyDaysProduction';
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

// the paused fixtures end on paid run 6's captions overrun; the time is local, so only its shape is fixed
const pausedWords = /^.*Paid generation is paused\. The captions call \(gemini-3\.8-flash\) at \d\d:\d\d was charged \$0\.0310 against a \$0\.0274 reservation, \$0\.0036 over\. No new paid call starts until you resume\. Free local preview actions and assembly still work\.Resume paid generation…$/;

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
    expect(meter).toHaveAccessibleName(/near the planned cap/);
  });

  it('turns red at exactly $22 and says paid actions are off', async () => {
    const meter = await meterAt('stop'); // $21.50 settled + $0.50 reserved
    expect(meter).toHaveAttribute('data-level', 'stop');
    expect(meter).toHaveAccessibleName(/planned cap reached, paid actions are off/);
    expect(popoverOf(meter)).toHaveTextContent('Paid actions are off; free local preview actions and assembly still work.');
  });

  it('names the server safety pause under the cap and keeps the true cap, remaining, and hard stop', async () => {
    const meter = await meterAt('paused'); // $5.38 settled, nothing reserved, paid paused after a provider overcharge
    expect(meter).toHaveTextContent('$5.38 / $22 planned');
    expect(meter).toHaveAttribute('data-level', 'stop');
    expect(meter).toHaveAccessibleName('Spend $5.38 of $22 planned, paid generation paused. Show details');
    const popover = popoverOf(meter);
    const value = (term: string) => within(popover).getByText(new RegExp(`^${term}`)).closest('div')!.querySelector('dd');
    expect(value('Settled')).toHaveTextContent('$5.38');
    expect(value('Reserved')).toHaveTextContent('$0.00');
    expect(value('Left before the planned cap')).toHaveTextContent('$16.62');
    expect(value('Hard cap')).toHaveTextContent('$25.00');
    expect(popover).toHaveTextContent(pausedWords);
    expect(popover).not.toHaveTextContent(/planned cap reached/i);
  });

  it('keeps the configured $22 and $25 caps after an overcharge takes spend past both, and shows nothing left', async () => {
    const meter = await meterAt('overcharged'); // $25.40 settled, nothing reserved, paid paused
    expect(meter).toHaveTextContent('$25.40 / $22 planned');
    expect(meter).toHaveAccessibleName('Spend $25.40 of $22 planned, paid generation paused. Show details');
    const popover = popoverOf(meter);
    const value = (term: string) => within(popover).getByText(new RegExp(`^${term}`)).closest('div')!.querySelector('dd');
    expect(value('Settled')).toHaveTextContent('$25.40');
    expect(value('Left before the planned cap')).toHaveTextContent('$0.00');
    expect(value('Hard cap')).toHaveTextContent('$25.00');
    expect(popover).toHaveTextContent(pausedWords);
  });

  describe('resume after an overrun pause', () => {
    // the fixture ends on paid run 6's captions call: reserved $0.027406, charged $0.030977
    const resumeButton = (popover: HTMLElement) => within(popover).getByRole('button', { name: 'Resume paid generation…', hidden: true });
    const resumes = (api: FakeApi) => api.writes().filter((w) => w === 'POST /api/spend/resume');

    it('asks before it resumes, restates the overrun and the fixed estimate, and never resumes on its own', async () => {
      const api = installFakeApi({ spend: 'paused' });
      render(<App />);
      const popover = popoverOf(await screen.findByRole('button', { name: /^Spend .*paused/ }));
      expect(resumes(api), 'opening the ledger resumes nothing').toEqual([]);
      fireEvent.click(resumeButton(popover));
      const confirm = within(popover).getByRole('group', { name: 'Resume paid generation?', hidden: true });
      expect(confirm).toHaveTextContent('The captions call (gemini-3.8-flash) went $0.0036 over its reservation. That estimate was fixed after this call: writing calls now reserve from the prompt they send. If any call costs more than its reservation, paid generation pauses again.');
      const cancel = within(confirm).getByRole('button', { name: 'Cancel', hidden: true });
      expect(within(confirm).getByRole('button', { name: 'Resume paid generation', hidden: true })).toHaveFocus();
      fireEvent.click(cancel);
      expect(resumes(api), 'cancel resumes nothing').toEqual([]);
      await waitFor(() => expect(resumeButton(popover)).toHaveFocus());
      fireEvent.click(resumeButton(popover));
      fireEvent.click(within(popover).getByRole('button', { name: 'Resume paid generation', hidden: true }));
      const meter = await screen.findByRole('button', { name: 'Spend $5.38 of $22 planned. Show details' });
      expect(meter).toHaveAttribute('data-level', 'ok');
      expect(resumes(api)).toHaveLength(1);
      expect(popoverOf(meter)).not.toHaveTextContent(/paused/);
    });

    // the open call's time is local, so only its shape is fixed
    it.each([
      ['tied to no job', (api: FakeApi) => api.spend.lineItems.push({ ...api.spend.lineItems[0], id: 'open-keyframe', reservationId: null, jobId: null, state: 'reserved', operation: 'keyframe', model: 'fal-ai/flux-3/klein/edit-image', actualUsdMicros: null }),
        /^A paid call is still open: the keyframe call \(flux-3\/klein\/edit-image\) since \d\d:\d\d, tied to no job\. Resume after it settles or is released\. A call tied to no job never closes on its own; release it in the spend_entries table of the database\. Nothing changed\.$/],
      ['sent to the provider for a job', (api: FakeApi) => {
        const job = api.queueJob('keyframe', ['shot-1']);
        const open = { ...api.spend.lineItems[0], id: 'open-keyframe', reservationId: null, jobId: job.id, state: 'reserved' as const, operation: 'keyframe', model: 'fal-ai/flux-3/klein/edit-image', actualUsdMicros: null };
        // only a settled or released row closes a reservation; this submitted row keeps it open
        api.spend.lineItems.push(open, { ...open, id: 'sent-keyframe', reservationId: open.id, state: 'submitted' });
      }, /^A paid call is still open: the keyframe call \(flux-3\/klein\/edit-image\) since \d\d:\d\d, already sent to the provider, in a queued job of “Ninety Days a Wife”\. Resume after it settles or is released\. Its job is on the board of “Ninety Days a Wife”\. Nothing changed\.$/],
    ] as const)('names the open call (%s), where to look, changes nothing, and keeps the pause when the server refuses', async (_, edit, words) => {
      const api = installFakeApi({ spend: 'paused' });
      edit(api);
      render(<App />);
      const popover = popoverOf(await screen.findByRole('button', { name: /^Spend .*paused/ }));
      fireEvent.click(resumeButton(popover));
      fireEvent.click(within(popover).getByRole('button', { name: 'Resume paid generation', hidden: true }));
      expect(await within(popover).findByRole('alert', { hidden: true })).toHaveTextContent(words);
      expect(screen.getByRole('button', { name: /^Spend .*paid generation paused/ })).toHaveAttribute('data-level', 'stop');
      expect(resumes(api)).toHaveLength(1);
    });

    it('does not claim a fix for a call that has none', async () => {
      const api = installFakeApi({ spend: 'paused' });
      api.spend.paidPausedBy = { ...api.spend.paidPausedBy!, operation: 'clip', kind: 'clip', model: 'fal-ai/wan/v2.7/image-to-video', estimatedUsdMicros: 500_000, actualUsdMicros: 1_250_000 };
      render(<App />);
      const popover = popoverOf(await screen.findByRole('button', { name: /^Spend .*paused/ }));
      expect(popover).toHaveTextContent(/The clip call \(wan\/v2\.7\/image-to-video\) at \d\d:\d\d was charged \$1\.2500 against a \$0\.5000 reservation, \$0\.7500 over\./);
      fireEvent.click(resumeButton(popover));
      expect(within(popover).getByRole('group', { name: 'Resume paid generation?', hidden: true })).toHaveTextContent('No fix to this estimate is recorded, so the same call may overrun again.');
    });
  });

  it('details settled, reserved, remaining to $22, hard stop, and calls by model', async () => {
    const meter = await meterAt();
    const popover = popoverOf(meter);
    expect(popover).toHaveRole('dialog');
    expect(popover).toHaveTextContent('Spend, all projects');
    const value = (term: string, prefix = false) => within(popover).getByText(prefix ? new RegExp(`^${term}`) : term).closest('div')!.querySelector('dd');
    expect(value('Settled')).toHaveTextContent('$3.42');
    expect(value('Reserved', true)).toHaveTextContent('$0.50');
    expect(popover).toHaveTextContent('Reserved (1 open reservation)');
    expect(value('Left before the planned cap')).toHaveTextContent('$18.08');
    expect(value('Planned cap')).toHaveTextContent('$22.00');
    expect(value('Hard cap')).toHaveTextContent('$25.00');
    // plain words for a stranger: which cap stops new work, and what the gap to the hard cap is for
    expect(popover).toHaveTextContent('New paid work stops at the planned cap. The $3 above it, up to the hard cap, only covers calls that cost more than their estimate.');
    expect(popover).not.toHaveTextContent(/tonight|retries/i);
    const rows = within(within(popover).getByRole('table', { hidden: true })).getAllByRole('row', { hidden: true }).slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      'gpt-oss-20b4$0.04',
      'flux-3/klein/text-to-image2$0.02',
      'flux-3/klein/edit-image18$0.16',
      'wan/v2.7/image-to-video6$3.20',
    ]);
  });

  it('edits both caps, keeps the draft on error, and updates the header on save', async () => {
    const api = installFakeApi();
    render(<App />);
    const meter = await screen.findByRole('button', { name: /^Spend / });
    const popover = within(popoverOf(meter));
    fireEvent.click(popover.getByText('Edit spend caps'));
    const planned = popover.getByLabelText('Planned cap (USD)');
    const hard = popover.getByLabelText('Hard cap (USD)');
    expect(planned).toHaveValue('22');
    expect(hard).toHaveValue('25');
    expect(popover.getByText('Current spend: $3.92 (settled + reserved)')).toBeInTheDocument();

    const form = hard.closest('form')!;
    fireEvent.change(hard, { target: { value: '3' } });
    fireEvent.submit(form);
    expect(popover.getByText('The planned cap cannot be higher than the hard cap.')).toHaveAttribute('role', 'alert');
    expect(api.writes()).toEqual([]);

    fireEvent.change(planned, { target: { value: '2' } });
    fireEvent.submit(form);
    expect(await popover.findByText('The hard cap cannot be lower than settled plus reserved spend.')).toHaveAttribute('role', 'alert');
    expect(hard).toHaveValue('3');
    expect(meter).toHaveTextContent('$3.92 / $22 planned');

    fireEvent.change(planned, { target: { value: '8.12' } });
    fireEvent.change(hard, { target: { value: '10.50' } });
    fireEvent.submit(form);
    expect(await popover.findByText('Spend caps saved.')).toHaveAttribute('role', 'status');
    expect(api.writes()).toEqual(['PATCH /api/spend/settings', 'PATCH /api/spend/settings']);
    expect(api.spend).toMatchObject({ plannedCapUsdMicros: 8_120_000, hardCapUsdMicros: 10_500_000 });
    expect(meter).toHaveTextContent('$3.92 / $8.12 planned');
  });

  const enterCaps = async (planned: string, hard: string) => {
    const api = installFakeApi();
    render(<App />);
    const popover = within(popoverOf(await screen.findByRole('button', { name: /^Spend / })));
    fireEvent.click(popover.getByText('Edit spend caps'));
    fireEvent.change(popover.getByLabelText('Planned cap (USD)'), { target: { value: planned } });
    fireEvent.change(popover.getByLabelText('Hard cap (USD)'), { target: { value: hard } });
    fireEvent.click(popover.getByText('Save caps'));
    return { api, popover };
  };

  it.each([
    ['22', 22_000_000],
    ['22.5', 22_500_000],
    ['$22.50', 22_500_000],
    ['1,000', 1_000_000_000],
    ['1,000.25', 1_000_250_000],
    ['12,500.50', 12_500_500_000],
  ])('saves a planned cap of %j as %i micros', async (input, micros) => {
    const { api, popover } = await enterCaps(input, '20000');
    await popover.findByText('Spend caps saved.');
    expect(api.spend.plannedCapUsdMicros).toBe(micros);
  });

  it.each(['1,00', '22,5', '', '-22', '22.501', '.50', '22.'])('rejects a planned cap of %j inline', async (input) => {
    const { api, popover } = await enterCaps(input, '25');
    expect(api.writes()).toEqual([]);
    expect(popover.getByText('Enter both caps above $0, using a period for cents (up to two digits), like $1,000.25.')).toHaveAttribute('role', 'alert');
  });

  it('says in one quiet line how much of the total is not tied to any project, only when there is some', async () => {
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
    const at = (settled: number, reserved: number) => spendLevel({ settledUsdMicros: settled, reservedUsdMicros: reserved, openReservations: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, paidDisabled: false, pausedBy: null, callsByModel: [], unattributedUsdMicros: 0 });
    expect(at(17_599_999, 0)).toBe('ok');
    expect(at(17_000_000, 600_000)).toBe('warn');
    expect(at(21_999_999, 0)).toBe('warn');
    expect(at(20_000_000, 2_000_000)).toBe('stop');
  });

  describe('inside a project', () => {
    // the popover opens on the view across projects, and switches to the open project's two reads; every amount is the server's
    const projectPopover = async (edit?: (api: FakeApi) => void) => {
      const api = installFakeApi();
      edit?.(api);
      window.history.replaceState(null, '', `/projects/${ninetyDaysId}/story`);
      render(<App />);
      await screen.findByRole('navigation', { name: 'Stages' });
      const popover = popoverOf(await screen.findByRole('button', { name: /^Spend / }));
      expect(popover).toHaveTextContent('Spend, all projects');
      fireEvent.click(within(popover).getByRole('radio', { name: 'This project', hidden: true }));
      await within(popover).findByRole('heading', { name: 'Spend on this project', hidden: true });
      return { api, popover };
    };
    const stageRows = (popover: HTMLElement) =>
      within(within(popover).getByRole('table', { hidden: true })).getAllByRole('row', { hidden: true }).slice(1).map((row) => row.textContent);

    it('shows settled and reserved by stage and the maximum to finish the missing items', async () => {
      const { api, popover } = await projectPopover();
      expect(api.requests).toEqual(expect.arrayContaining([`GET /api/projects/${ninetyDaysId}/spend`, `GET /api/projects/${ninetyDaysId}/finish-estimate?episode=1`]));
      expect(stageRows(popover)).toEqual([
        'Story$0.04$0.00', 'References$0.02$0.00', 'Keyframes$0.16$0.00', 'Clips$3.20$0.50', 'Assembly$0.00$0.00', 'Total$3.42$0.50',
      ]);
      expect(popover).toHaveTextContent('Finish missing workup to $2.50 for 5 items');
      expect(popover).toHaveTextContent('5 clips. The most it can reserve');
      // the running job's item is not in the maximum; its count and open reservation are shown on their own
      expect(popover).toHaveTextContent('In flight1 item, $0.50 reserved');
      expect(popover).toHaveTextContent('1 clip is already queued or generating, so it is not in the maximum.');
      fireEvent.click(within(popover).getByRole('radio', { name: 'All projects', hidden: true }));
      expect(popover).toHaveTextContent('Spend, all projects');
    });

    it.each([
      ['the ninety days ledger', () => ninetyDaysProjectSpend()],
      ['a project with nothing spent', () => noProjectSpend(ninetyDaysId)],
    ] as const)('adds up %s by stage in micros to the server totals, and rounds only after summing', async (_, fixture: () => ProjectSpendReads) => {
      const reads = fixture();
      const byStage = ProjectSpendStage.options.map((stage) => {
        const buckets = reads.spent.buckets.filter((b) => b.stage === stage);
        return { stage, settled: buckets.reduce((n, b) => n + b.settledUsdMicros, 0), reserved: buckets.reduce((n, b) => n + b.reservedUsdMicros, 0) };
      });
      // integer micros, before any formatting
      expect(byStage.reduce((n, s) => n + s.settled, 0)).toBe(reads.spent.settledUsdMicros);
      expect(byStage.reduce((n, s) => n + s.reserved, 0)).toBe(reads.spent.reservedUsdMicros);
      const { popover } = await projectPopover((api) => { api.projectSpend[ninetyDaysId] = reads; });
      const title = (stage: string) => stage[0].toUpperCase() + stage.slice(1);
      expect(stageRows(popover)).toEqual([
        ...byStage.map((s) => `${title(s.stage)}${usd(s.settled)}${usd(s.reserved)}`),
        `Total${usd(reads.spent.settledUsdMicros)}${usd(reads.spent.reservedUsdMicros)}`,
      ]);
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
        api.failNext(/finish-estimate\?episode=1$/);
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

    describe('after a project switch', () => {
      const tonight: SpendSummary = { settledUsdMicros: 0, reservedUsdMicros: 0, openReservations: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, paidDisabled: false, pausedBy: null, callsByModel: [], unattributedUsdMicros: 0 };
      // the popover text at every commit of the meter's props, read before effects run: a frame the user could see
      const frames: string[] = [];
      const Frames = () => { useLayoutEffect(() => { frames.push(document.getElementById(ledgerPopoverId)?.textContent ?? ''); }); return null; };
      const meterFor = (project: Project) => <><SpendMeter spend={tonight} project={project} episode={1} onSpend={() => undefined} /><Frames /></>;
      const ninetyDaysMoney = '$3.42';

      /** A second project whose own server total is $7.77 settled. */
      const twoProjects = () => {
        const api = installFakeApi();
        const first = api.projects[0];
        const second: Project = { ...first, id: 'project-two', title: 'Second project', latestEpisode: { id: crypto.randomUUID(), number: 1 } };
        api.projects.push(second);
        api.episodes.push({ ...api.episodes[0], ...second.latestEpisode, projectId: second.id });
        const reads = noProjectSpend(second.id);
        reads.spent.settledUsdMicros = 7_770_000;
        api.projectSpend[second.id] = reads;
        return { first, second };
      };

      /** Holds each fetch whose URL contains `part` until `release`; a held response fails after 10 s instead of hanging the test. */
      const hold = (part: string) => {
        const serve = globalThis.fetch;
        const gates: { release: () => void }[] = [];
        let open = false;
        vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
          if (open || !input.includes(part)) return serve(input, init);
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`the held response for ${input} was not released within 10 s`)), 10_000);
            gates.push({ release: () => { clearTimeout(timer); resolve(serve(input, init)); } });
          });
        });
        return { held: () => gates.length, release: () => { open = true; gates.splice(0).forEach((g) => g.release()); } };
      };
      const showProject = (popover: HTMLElement) => fireEvent.click(within(popover).getByRole('radio', { name: 'This project', hidden: true }));
      const totalRow = (popover: HTMLElement) => stageRows(popover).at(-1);

      it('never shows the first project\'s ready amounts, not even for one frame, while the second loads', async () => {
        const { first, second } = twoProjects();
        const { rerender } = render(meterFor(first));
        const popover = document.getElementById(ledgerPopoverId)!;
        showProject(popover);
        await waitFor(() => expect(totalRow(popover)).toBe('Total$3.42$0.50'));
        const held = hold(second.id);
        try {
          frames.length = 0;
          rerender(meterFor(second));
          expect(frames.length, 'the switch committed at least once').toBeGreaterThan(0);
          for (const frame of frames) expect(frame, 'a frame after the switch').not.toContain(ninetyDaysMoney);
          expect(popover).toHaveTextContent('Loading project spend');
          expect(held.held()).toBe(2);
        } finally { held.release(); }
        await waitFor(() => expect(totalRow(popover)).toBe('Total$7.77$0.00'));
      });

      it('ignores the first project\'s response when it arrives after the switch', async () => {
        const { first, second } = twoProjects();
        const held = hold(first.id);
        try {
          const { rerender } = render(meterFor(first));
          const popover = document.getElementById(ledgerPopoverId)!;
          showProject(popover);
          await waitFor(() => expect(held.held()).toBe(2));
          rerender(meterFor(second));
          await waitFor(() => expect(totalRow(popover)).toBe('Total$7.77$0.00'));
          held.release();
          // let the late responses resolve and any state they set render
          await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
          expect(totalRow(popover)).toBe('Total$7.77$0.00');
          expect(popover).not.toHaveTextContent(ninetyDaysMoney);
        } finally { held.release(); }
      });
    });

    it('has no project view outside a project', async () => {
      const popover = popoverOf(await meterAt());
      expect(within(popover).queryByRole('radio', { hidden: true })).toBeNull();
    });
  });
});
