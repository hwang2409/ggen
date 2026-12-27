// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';

// The board and review read `?production=` (board state) and `?fixture=` (spend) until the API lands.
// Date is pinned so fixture jobs hold still; tests move it forward to let a job finish. Timers stay real.
const start = new Date('2026-12-28T09:00:00Z').getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start); });
afterEach(() => { cleanup(); vi.useRealTimers(); window.history.replaceState(null, '', '/'); });

const open = (path: string) => {
  window.history.replaceState(null, '', path);
  return render(<App />);
};
const card = (n: string) => screen.getByRole('button', { name: new RegExp(`^Shot ${n},`) });
const inspector = () => screen.getByRole('complementary');
// the next poll (1.5 s) reads the jobs again
const later = (ms: number) => act(() => { vi.setSystemTime(Date.now() + ms); });
const poll = { timeout: 4000 };

describe('production board', () => {
  it('shows queued, generating, and downloading cards with a job row that never invents a percent', async () => {
    open('/projects/ninety-days/board?production=long-job');
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('Generate 5 clips');
    expect(job).toHaveTextContent('now: shot 07 downloading, shot 08 generating');
    expect(within(job).getByText('items').nextSibling).toHaveTextContent('1 of 5');
    expect(within(job).getByText('elapsed').nextSibling).toHaveTextContent('3:41');
    expect(within(job).getByText('reserved').nextSibling).toHaveTextContent('$1.80');
    expect(job.textContent).not.toMatch(/%/);
    // the solid fill is the real fraction of finished items: 1 of 5
    expect(job.querySelector('.job-track i')).toHaveStyle({ width: '20%' });

    expect(card('09')).toHaveAccessibleName(/queued 4 of 5, \$0.50 reserved/);
    expect(card('08')).toHaveAccessibleName(/clip · 0:11, \$0.50 reserved/);
    expect(card('07')).toHaveAccessibleName(/downloading, \$0.40 reserved/);
    expect(card('06')).toHaveAccessibleName(/clip v1/);
    expect(screen.getByRole('button', { name: /Generating 5 clips/ })).toBeDisabled();
  });

  it('marks a stale shot as source changed and keeps its old keyframe on the card', async () => {
    open('/projects/ninety-days/board');
    await screen.findByRole('region', { name: 'Running job' });
    expect(card('10')).toHaveAccessibleName(/source changed, redo · \$0.01/);
    expect(within(card('10')).getByRole('img')).toHaveAccessibleName(/Shot 10 keyframe v1/);
  });

  it('names a partial batch failure, keeps finished clips, and retries only the failure', async () => {
    open('/projects/ninety-days/board?production=partial');
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('3 of 4 clips finished. Shot 09 failed.');
    expect(banner).toHaveTextContent('It was not charged: $0.50 was released. The 3 finished clips are kept.');
    expect(card('09')).toHaveAccessibleName(/clip failed, attempt 1 · \$0.00/);
    expect(card('08')).toHaveAccessibleName(/clip v1/);

    fireEvent.click(within(banner).getByRole('button', { name: /Retry 1 failed clip/ }));
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('Generate 1 clip');
    expect(job).toHaveTextContent('shot 09 generating');
  });

  it('explains a provider error in the inspector: cause, maybe charged, one recovery action', async () => {
    open('/projects/ninety-days/board?production=provider-error&shot=shot-08');
    const panel = await screen.findByRole('complementary');
    const error = within(panel).getByRole('alert');
    expect(error).toHaveTextContent('fal did not return the clip');
    expect(error).toHaveTextContent('It may have been charged. $0.50 stays reserved until fal confirms');
    expect(error).toHaveTextContent('Keyframe v2 and your prompts are unchanged.');
    expect(within(panel).getByRole('button', { name: /Retry clip/ })).toBeEnabled();
    expect(card('08')).toHaveAccessibleName(/clip failed, \$0.50 held/);
  });

  it('locks paid actions at the planned $22 with the server’s reason while assembly stays available', async () => {
    open('/projects/ninety-days/board?fixture=stop&production=partial&shot=shot-09');
    const stop = (await screen.findByText(/Planned spend reached/, { selector: '.what' })).closest<HTMLElement>('[role="status"]')!;
    expect(stop).toHaveTextContent('Planned spend reached: $22.00 of $22. Paid generation is off.');
    expect(screen.getByRole('button', { name: /Retry 1 failed clip/ })).toBeDisabled();
    expect(within(inspector()).getByRole('button', { name: /Retry clip/ })).toBeDisabled();
    // the estimate's blockedReason is the lock reason the inspector shows
    expect(await within(inspector()).findByText('Planned spend would pass $22.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /[Mm]ock[- ]preview/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Assemble/ })).toBeEnabled();
  });

  it('counts reservations toward the stop: settled alone under the cap still locks', async () => {
    open('/projects/ninety-days/board?fixture=stop&production=provider-error');
    await screen.findByText(/Planned spend reached/, { selector: '.what' });
    expect(card('10')).toHaveAccessibleName(/source changed, paid stop/);
    // loaded after the behavior assertions so the test reaches them on a base without the module
    const modulePath = '../../src/client/screens/production/model';
    const { paidLock } = (await import(/* @vite-ignore */ modulePath)) as typeof import('../../src/client/screens/production/model');
    const spend = (settled: number, reserved: number) => ({ settledUsdMicros: settled, reservedUsdMicros: reserved, runningJobs: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, callsByModel: [] });
    expect(paidLock(spend(21_500_000, 0), 'fal', 400_000)).toBeNull();
    expect(paidLock(spend(21_500_000, 500_000), 'fal', 9_000)).toMatch(/Paid generation is off/);
    expect(paidLock(spend(21_500_000, 200_000), 'fal', 400_000)).toMatch(/Needs up to \$0.40; \$0.30 is left/);
    expect(paidLock(spend(22_000_000, 0), 'mock', 0)).toBeNull();
  });

  it('shows the call count and maximum reservation before a bulk action starts', async () => {
    open('/projects/ninety-days/board?production=provider-error');
    const bulk = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    fireEvent.click(bulk);
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    // the confirm is a native popover; jsdom does not toggle it, so read it through the button's popovertarget
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    expect(confirm).toHaveTextContent('1 call · flux-3 klein · 1K');
    // the prices come from the estimate call, which answers before anything can start
    await waitFor(() => expect(confirm).toHaveTextContent('104.0 s$0.01'));
    fireEvent.click(within(confirm).getByRole('button', { name: 'Reserve up to $0.01 and start', hidden: true }));
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Redo 1 keyframe');
  });

  it('keeps every clip version when a shot is retried, and can switch back', async () => {
    open('/projects/ninety-days/board?production=provider-error&shot=shot-02');
    const panel = await screen.findByRole('complementary');
    fireEvent.click(within(panel).getByRole('button', { name: /New clip 5.0 s/ }));
    await screen.findByRole('region', { name: 'Running job' });
    later(10_000);
    await waitFor(() => expect(within(inspector()).getByText('clip v3').parentElement).toHaveTextContent('in use'), poll);
    expect(within(inspector()).getByRole('button', { name: 'Use clip v2' })).toBeInTheDocument();
    fireEvent.click(within(inspector()).getByRole('button', { name: 'Use clip v1' }));
    await waitFor(() => expect(within(inspector()).getByText('clip v1').parentElement).toHaveTextContent('in use'));
    expect(within(inspector()).getByRole('button', { name: 'Use clip v3' })).toBeInTheDocument();
  });

  it('names the shots without a clip when assembly is refused, with one recovery action', async () => {
    open('/projects/ninety-days/board?production=partial');
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble/ }));
    const alert = await screen.findByText(/Assembly needs a clip for every shot/);
    expect(alert).toHaveTextContent('Assembly needs a clip for every shot. Shot 09 has none.');
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open shot 09' }));
    expect(await screen.findByRole('heading', { name: 'Shot 09' })).toBeInTheDocument();
  });

  it('assembles once every shot has a clip, and a second click joins the running job', async () => {
    open('/projects/ninety-days/board?production=episode');
    const assemble = await screen.findByRole('button', { name: /^Assemble/ });
    fireEvent.click(assemble);
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Assembling episode · ffmpeg · $0');
    expect(screen.getAllByRole('region', { name: 'Running job' })).toHaveLength(1);
  });

  it('saves an unsaved prompt when the inspector closes', async () => {
    const view = open('/projects/ninety-days/board?shot=shot-07');
    const motion = await screen.findByLabelText('Motion prompt');
    fireEvent.change(motion, { target: { value: 'static, no push-in' } });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    fireEvent.click(card('07'));
    expect(await screen.findByLabelText('Motion prompt')).toHaveValue('static, no push-in');
    view.unmount();
  });

  it('closes the inspector with Esc and steps shots with arrow keys', async () => {
    open('/projects/ninety-days/board?shot=shot-07');
    expect(await screen.findByRole('heading', { name: 'Shot 07' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(await screen.findByRole('heading', { name: 'Shot 08' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('explains an empty board and points at the shot list', async () => {
    open('/projects/ninety-days/board?production=empty');
    expect(await screen.findByRole('heading', { name: 'No shots yet' })).toBeInTheDocument();
    expect(screen.getByText(/Your shot list is drafted \(10 shots, 44.0 s\)/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Review shot list/ })).toHaveAttribute('href', '/projects/ninety-days/story');
  });

  it('shows a load error with one recovery action', async () => {
    open('/projects/ninety-days/board?production=load-error');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Production did not load.');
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

  it('plays the episode MP4 with keyboard-usable controls', async () => {
    open('/projects/ninety-days/review?production=episode');
    const video = await screen.findByLabelText('Ninety Days a Wife, episode 1');
    expect(video.getAttribute('src')).toMatch(/\.mp4$/);
    expect(screen.getByText('0:44.0', { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Pause (Space)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pause (Space)' }));
    expect(screen.getByRole('button', { name: 'Play (Space)' })).toBeInTheDocument();
    // subtitles are burned into the MP4; the sidecar .srt downloads next to the player
    expect(screen.getByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('download', 'episode-1-v1.srt');
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect((video as HTMLVideoElement).currentTime).toBe(3); // shot 02 starts after the 3 s hook
  });

  it('opens a shot’s inspector from its time segment', async () => {
    open('/projects/ninety-days/review?production=episode');
    fireEvent.click(await screen.findByRole('button', { name: /^Shot 07, 0:26.0 to 0:30.0/ }));
    expect(window.location.pathname + window.location.search).toBe('/projects/ninety-days/board?shot=shot-07');
    expect(await screen.findByRole('heading', { name: 'Shot 07' })).toBeInTheDocument();
  });

  it('shows provenance and cost per shot', async () => {
    open('/projects/ninety-days/review?production=episode');
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')[2]).toHaveTextContent('02v2 1 retrywan 2.7 i2v$1.00');
    expect(screen.getByText('this episode $5.04')).toBeInTheDocument();
  });

  it('explains a missing episode and points at production', async () => {
    open('/projects/ninety-days/review');
    expect(await screen.findByRole('heading', { name: 'No episode yet' })).toBeInTheDocument();
    expect(screen.getByText(/5 of 10 shots have a clip/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open production/ })).toHaveAttribute('href', '/projects/ninety-days/board');
  });
});
