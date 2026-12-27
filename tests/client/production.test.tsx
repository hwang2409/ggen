// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';
import { episodeId, shotId, type ProductionVariant, type SpendVariant } from '../support/ninetyDaysProduction';

// The board and review read the fake /api server (tests/support/fakeApi.ts). Keyframe and clip generation has no
// route yet, so it runs through the $0 stand-in; `?generate=slow|fail` holds it running or fails it once.
// Date is pinned so stand-in jobs hold still; tests move it forward to let a job finish. Timers stay real.
const start = new Date('2026-12-28T09:00:00Z').getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const board = `/projects/${ninetyDaysId}/board`;
const review = `/projects/${ninetyDaysId}/review`;
const open = async (path: string, production: ProductionVariant = 'board', spend: SpendVariant = 'normal', before?: (api: FakeApi) => void): Promise<FakeApi> => {
  const api = installFakeApi({ production, spend });
  before?.(api);
  window.history.replaceState(null, '', path);
  vi.resetModules(); // a fresh App: the stand-in keeps its work per page load
  const { default: App } = await import('../../src/client/App');
  render(<App />);
  return api;
};
const card = (n: string) => screen.getByRole('button', { name: new RegExp(`^Shot ${n},`) });
const inspector = () => screen.getByRole('complementary');
const later = (ms: number) => act(() => { vi.setSystemTime(Date.now() + ms); });
// the next poll (1.5 s) reads the jobs again
const poll = { timeout: 4000 };
// the confirm's start button stays disabled until the estimate answers; a click before that starts nothing
const startFrom = async (confirm: HTMLElement, name: string) => {
  const button = await within(confirm).findByRole('button', { name, hidden: true });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
const writes = (api: FakeApi, pattern: RegExp) => api.requests.filter((r) => pattern.test(r));

describe('production board', () => {
  it('shows queued and generating cards at $0 with a job row that never invents a percent', async () => {
    await open(`${board}?generate=slow`);
    // shots 06–08 have an approved keyframe and no clip
    fireEvent.click(await screen.findByRole('button', { name: /Generate 3 missing clips/ }));
    const confirm = document.getElementById(screen.getByRole('button', { name: /Generate 3 missing clips/ }).getAttribute('popovertarget')!)!;
    await startFrom(confirm, 'Start 3 mock clips');
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('Generate 3 clips');
    expect(within(job).getByText('items').nextSibling).toHaveTextContent('0 of 3');
    expect(within(job).getByText('reserved').nextSibling).toHaveTextContent('$0.00');
    expect(job.textContent).not.toMatch(/%/);
    expect(job.querySelector('.job-track i')).toHaveStyle({ width: '0%' });
    expect(card('06')).toHaveAccessibleName(/clip · 0:00, \$0/);
    expect(card('08')).toHaveAccessibleName(/queued 3 of 3, \$0/);
    expect(card('08')).not.toHaveAccessibleName(/reserved/);
  });

  it('marks a stale shot as source changed and keeps its old keyframe on the card', async () => {
    await open(board);
    await screen.findByRole('list', { name: 'Shots in timeline order' });
    expect(card('10')).toHaveAccessibleName(/source changed, redo · \$0/);
    expect(within(card('10')).getByRole('img')).toHaveAccessibleName(/Shot 10 keyframe v1/);
    expect(within(card('10')).getByRole('img')).toHaveAttribute('src', expect.stringMatching(/^\/api\/assets\//));
  });

  it('names a partial batch failure, keeps finished clips, and retries only the failure', async () => {
    await open(`${board}?generate=fail`);
    fireEvent.click(await screen.findByRole('button', { name: /Generate 3 missing clips/ }));
    const confirm = document.getElementById(screen.getByRole('button', { name: /Generate 3 missing clips/ }).getAttribute('popovertarget')!)!;
    await startFrom(confirm, 'Start 3 mock clips');
    await screen.findByRole('region', { name: 'Running job' });
    later(10_000);
    const banner = await screen.findByText(/2 of 3 clips finished/, {}, poll);
    expect(banner.closest('[role="alert"]')).toHaveTextContent('2 of 3 clips finished. Shot 08 failed.');
    expect(banner.closest('[role="alert"]')).toHaveTextContent('Nothing was charged. It was not charged: $0.00 was released. The 2 finished clips are kept.');
    expect(card('08')).toHaveAccessibleName(/clip failed, attempt 1 · \$0.00/);
    expect(card('07')).toHaveAccessibleName(/clip v1/);

    fireEvent.click(within(banner.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: /Retry 1 failed clip/ }));
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('Generate 1 clip');
    expect(job).toHaveTextContent('shot 08');
  });

  it('keeps $0 stand-in work and assembly open at the planned $22, since neither spends anything', async () => {
    await open(`${board}?shot=${shotId(9)}`, 'board', 'stop');
    expect(await screen.findByRole('button', { name: /^Spend \$22.00 of \$22 planned, planned stop reached/ })).toBeInTheDocument();
    expect(within(await screen.findByRole('complementary')).getByRole('button', { name: /Use keyframe v1|Draw keyframe/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Redo 1 stale keyframe/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Assemble/ })).toBeEnabled();
    expect(screen.queryByText(/Planned spend reached/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /[Mm]ock[- ]preview/ })).not.toBeInTheDocument();
  });

  it('counts reservations toward the stop: settled alone under the cap still locks paid work', async () => {
    // loaded after nothing else: paidLock is the one rule paid actions use once the estimate route prices them
    const { paidLock } = await import('../../src/client/screens/production/model');
    const spend = (settled: number, reserved: number) => ({ settledUsdMicros: settled, reservedUsdMicros: reserved, runningJobs: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, callsByModel: [] });
    expect(paidLock(spend(21_500_000, 0), 'fal', 400_000)).toBeNull();
    expect(paidLock(spend(21_500_000, 500_000), 'fal', 9_000)).toMatch(/Paid generation is off/);
    expect(paidLock(spend(21_500_000, 200_000), 'fal', 400_000)).toMatch(/Needs up to \$0.40; \$0.30 is left/);
    expect(paidLock(spend(22_000_000, 0), 'mock', 0)).toBeNull();
  });

  it('shows the call count and the $0 price before a bulk action starts', async () => {
    await open(board);
    const bulk = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    fireEvent.click(bulk);
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    // the confirm is a native popover; jsdom does not toggle it, so read it through the button's popovertarget
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    expect(confirm).toHaveTextContent('1 call');
    await waitFor(() => expect(confirm).toHaveTextContent('105.0 s$0.00'));
    expect(confirm).toHaveTextContent('Mock work costs nothing and makes no network calls.');
    await startFrom(confirm, 'Start 1 mock keyframe');
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Redo 1 keyframe');
  });

  it('points a shot at another stored version with one server write, and keeps every version', async () => {
    const api = await open(`${board}?shot=${shotId(2)}`);
    const panel = await screen.findByRole('complementary');
    expect(within(panel).getByText('clip v2').parentElement).toHaveTextContent('in use');
    fireEvent.click(within(panel).getByRole('button', { name: 'Use clip v1' }));
    await waitFor(() => expect(within(inspector()).getByText('clip v1').parentElement).toHaveTextContent('in use'));
    expect(writes(api, /^PATCH /)).toEqual([`PATCH /api/shots/${shotId(2)}/approved-clip`]);
    expect(within(inspector()).getByRole('button', { name: 'Use clip v2' })).toBeInTheDocument();
  });

  it('names the shots without a clip when assembly is refused, with one recovery action', async () => {
    await open(board);
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble/ }));
    const alert = await screen.findByText(/Assembly needs a clip for every shot/);
    expect(alert).toHaveTextContent('Assembly needs a clip for every shot. Shots 06, 07, 08, 09, 10 have none.');
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open shot 06' }));
    expect(await screen.findByRole('heading', { name: 'Shot 06' })).toBeInTheDocument();
  });

  it('assembles once every shot has a clip, and the running job shows once', async () => {
    const api = await open(board, 'ready');
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble/ }));
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Assembling episode · ffmpeg · $0');
    expect(screen.getAllByRole('region', { name: 'Running job' })).toHaveLength(1);
    expect(writes(api, /^POST .*assemble$/)).toHaveLength(1);
    api.finishJobs();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument(), poll);
  });

  it('saves an unsaved prompt when the inspector closes', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    const motion = await screen.findByLabelText('Motion prompt');
    fireEvent.change(motion, { target: { value: 'static, no push-in' } });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    fireEvent.click(card('07'));
    expect(await screen.findByLabelText('Motion prompt')).toHaveValue('static, no push-in');
  });

  it('closes the inspector with Esc and steps shots with arrow keys', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    expect(await screen.findByRole('heading', { name: 'Shot 07' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(await screen.findByRole('heading', { name: 'Shot 08' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('explains an empty board and points at the shot list', async () => {
    await open(board, 'empty');
    expect(await screen.findByRole('heading', { name: 'No shots yet' })).toBeInTheDocument();
    expect(screen.getByText(/Your shot list is stale \(10 shots, 44.0 s\)/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Review shot list/ })).toHaveAttribute('href', `/projects/${ninetyDaysId}/story`);
  });

  it('shows a load error with one recovery action', async () => {
    await open(board, 'board', 'normal', (api) => api.failNext(/^GET \/api\/projects\/[^/]+\/shots$/));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Production did not load.');
    expect(alert).toHaveTextContent('The local server did not answer');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Shots in timeline order' })).toBeInTheDocument();
  });
});

describe('episode review', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('plays the stored episode MP4 with keyboard-usable controls', async () => {
    await open(review, 'episode');
    const video = await screen.findByLabelText('Ninety Days a Wife, episode 1');
    expect(video).toHaveAttribute('src', `/api/assets/${episodeId}`);
    expect(screen.getByText('0:44.0', { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause (Space)' }));
    expect(screen.getByRole('button', { name: 'Play (Space)' })).toBeInTheDocument();
    // subtitles are burned into the MP4; the sidecar .srt downloads next to the player
    expect(screen.getByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('download', 'episode-1-v1.srt');
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect((video as HTMLVideoElement).currentTime).toBe(4); // shot 02 starts after the 4 s hook
  });

  it('opens a shot’s inspector from its time segment', async () => {
    await open(review, 'episode');
    fireEvent.click(await screen.findByRole('button', { name: /^Shot 07, 0:26.0 to 0:31.0/ }));
    expect(window.location.pathname + window.location.search).toBe(`${board}?shot=${shotId(7)}`);
    expect(await screen.findByRole('heading', { name: 'Shot 07' }, poll)).toBeInTheDocument();
  });

  it('shows provenance and cost per shot', async () => {
    await open(review, 'episode');
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')[2]).toHaveTextContent('02v2 1 retrymock push-in$0.00');
    // the model column names what made the work: these keyframes are mock cards, not a paid model
    expect(within(table).getByText('12 keyframes').closest('tr')).toHaveTextContent('—12 keyframesmock card$0.00');
  });

  it('rebuilds the edit with one server write and plays the new cut', async () => {
    const api = await open(review, 'episode');
    const rebuild = await screen.findByRole('button', { name: /Rebuild edit/ });
    fireEvent.click(rebuild);
    fireEvent.click(rebuild);
    await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
    api.finishJobs();
    await waitFor(() => expect(screen.getByLabelText('Ninety Days a Wife, episode 1')).not.toHaveAttribute('src', `/api/assets/${episodeId}`), poll);
  });

  it('explains a missing episode and points at production', async () => {
    await open(review);
    expect(await screen.findByRole('heading', { name: 'No episode yet' })).toBeInTheDocument();
    expect(screen.getByText(/5 of 10 shots have a clip/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open production/ })).toHaveAttribute('href', board);
  });
});
