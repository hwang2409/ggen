// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createProductionApi, type ProductionApi } from '../../src/client/data/production';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId, ninetyDaysProject as project } from '../support/ninetyDays';
import { shotId, type ProductionVariant } from '../support/ninetyDaysProduction';
import { BoardScreen } from '../../src/client/screens/production/BoardScreen';
import { ReviewScreen } from '../../src/client/screens/production/ReviewScreen';

// Every production write goes through one owner: one write per click, the write's result is the truth,
// and a failed reload after a committed write never turns into a second write.
const start = new Date('2026-12-28T09:00:00Z').getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const fixture = (variant: ProductionVariant, before?: (server: FakeApi) => void) => {
  const server = installFakeApi({ production: variant });
  before?.(server);
  const api = createProductionApi(ninetyDaysId, 1);
  // spy on every write and on the reload; the API and the fake server behind them stay real
  const spied: ProductionApi = {
    ...api,
    load: vi.fn(api.load),
    generate: vi.fn(api.generate),
    assemble: vi.fn(api.assemble),
    shotAssetImpact: vi.fn(api.shotAssetImpact),
    useVersion: vi.fn(api.useVersion),
    shotAssetsImpact: vi.fn(api.shotAssetsImpact),
    approveShots: vi.fn(api.approveShots),
  };
  return spied;
};
const board = (api: ProductionApi, path = `/projects/${ninetyDaysId}/board`, providerMode = project.providerMode) => {
  window.history.replaceState(null, '', path);
  return render(<BoardScreen project={{ ...project, providerMode }} api={api} spend={null} onSpend={() => undefined} />);
};
const board_ = `/projects/${ninetyDaysId}/board`;
/** The shots of each batch approval sent, in order: one write per batch. */
const batches = (api: ProductionApi) => vi.mocked(api.approveShots).mock.calls.map(([request]) => request.shots.map((s) => s.shotId));
/** Enters the contact sheet's review mode (every ready version picked) and returns its one confirmation, which names the count and $0. */
const enterReview = async (n: number, noun: string) => {
  fireEvent.click(await screen.findByRole('button', { name: `Review ${n} ${noun}` }));
  return screen.getByRole('button', { name: new RegExp(`^Approve ${n} ${noun}\\s*\\$0$`) });
};
/**
 * Keyframes drawn for every shot and none approved, no clips, except shot 01: it is done (keyframe v1 and its clip approved), and the
 * user approved v1 after a newer v2 was drawn, so v2 is not newer than that choice and is never offered again.
 */
const keyframesReady = (server: FakeApi) => {
  const first = server.shots[0];
  server.assets = server.assets.filter((a) => a.kind !== 'clip' || a.shotId === first.id);
  for (const shot of server.shots) Object.assign(shot, { approvedKeyframeAssetId: null, approvedClipAssetId: null, staleAt: null });
  const v1 = server.assets.find((a) => a.shotId === first.id && a.kind === 'keyframe')!;
  const clip = server.assets.find((a) => a.shotId === first.id && a.kind === 'clip')!;
  server.assets.push({ ...v1, id: '00000000-0000-4000-8000-000000009997', version: 2, createdAt: '2026-12-28T08:45:00.000Z' });
  Object.assign(first, { approvedKeyframeAssetId: v1.id, approvedClipAssetId: clip.id, updatedAt: '2026-12-28T08:46:00.000Z' });
};

describe('production writes', () => {
  it('sends one assembly for a double click', async () => {
    const api = fixture('ready');
    board(api);
    const assemble = await screen.findByRole('button', { name: /^Assemble/ });
    fireEvent.click(assemble);
    fireEvent.click(assemble);
    expect(await screen.findByRole('region', { name: 'Running job' })).toBeInTheDocument();
    expect(api.assemble).toHaveBeenCalledTimes(1);
  });

  it('sends one retry for a double click', async () => {
    // a clip job for shot 08 that the provider rejected
    const api = fixture('board', (server) => {
      server.handle('POST', `/api/projects/${ninetyDaysId}/generate`, { kind: 'clip', episode: 1, target: { scope: 'shot', shotId: shotId(8) } });
      server.failItem(shotId(8), false);
    });
    board(api, `/projects/${ninetyDaysId}/board?shot=${shotId(8)}`);
    const retry = await screen.findByRole('button', { name: /Retry clip/ });
    await waitFor(() => expect(retry).toBeEnabled()); // priced by the estimate route first
    vi.setSystemTime(start + 60_000); // the retry is a newer job
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Retry clip/ })).not.toBeInTheDocument());
    expect(api.generate).toHaveBeenCalledTimes(1);
  });

  it('previews downstream clips before approving a replacement keyframe', async () => {
    const api = fixture('board', (server) => {
      keyframesReady(server);
      // The replacement was drawn after the currently approved v1.
      server.shots[0].updatedAt = '2026-12-28T08:44:00.000Z';
    });
    board(api, `${board_}?shot=${shotId(1)}`);
    fireEvent.click(await screen.findByRole('button', { name: /Approve keyframe v2/ }));

    const impactText = 'Approving shot 01 keyframe v2 will make 1 clip stale.';
    const preview = (await screen.findByText(impactText)).closest('dialog')!;
    expect(api.useVersion).not.toHaveBeenCalled();
    fireEvent.click(within(preview).getByText('Cancel'));
    expect(api.useVersion).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Approve keyframe v2/ }));
    fireEvent.click(await screen.findByText('Confirm approval'));
    await waitFor(() => expect(screen.queryByText(impactText)).not.toBeInTheDocument());
    expect(api.useVersion).toHaveBeenCalledTimes(1);
  });

  it('announces the impact check in the inspector and disables approvals until it finishes', async () => {
    const api = fixture('board');
    const preview = api.shotAssetImpact;
    let finishPreview: (() => void) | undefined;
    vi.mocked(preview).mockImplementationOnce((...args) => new Promise((resolve, reject) => {
      finishPreview = () => void preview(...args).then(resolve, reject);
    }));
    board(api, `${board_}?shot=${shotId(7)}`);
    const approve = await screen.findByRole('button', { name: 'Use keyframe v1' });
    fireEvent.click(approve);
    try {
      expect(within(screen.getByRole('complementary')).getByText('Checking approval impact…').closest('[role="status"]')).not.toBeNull();
      expect(approve).toBeDisabled();
      expect(api.useVersion).not.toHaveBeenCalled();
    } finally {
      finishPreview?.();
    }
    await waitFor(() => expect(screen.queryByText('Checking approval impact…')).not.toBeInTheDocument());
    expect(api.useVersion).toHaveBeenCalledTimes(1);
  });

  it('refreshes after a stale-source preview refusal and removes the obsolete approval', async () => {
    let server!: FakeApi;
    const api = fixture('board', (fixture) => { server = fixture; });
    board(api, `${board_}?shot=${shotId(9)}`);
    const approve = await screen.findByRole('button', { name: /Approve keyframe v1/ });
    server.assets.find((a) => a.kind === 'keyframe' && a.shotId === shotId(9))!.staleAt = new Date().toISOString();
    fireEvent.click(approve);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('That approval was not applied.');
    expect(alert).toHaveTextContent('asset source is no longer current');
    expect(screen.queryByRole('button', { name: /Approve keyframe v1/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use keyframe v1' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'History' })).toHaveTextContent('source changed');
    expect(api.load).toHaveBeenCalledTimes(2);
    expect(api.useVersion).not.toHaveBeenCalled();
  });

  it('shows the updated plan after a confirm conflict and requires a second confirmation', async () => {
    const api = fixture('board', (server) => {
      keyframesReady(server);
      server.shots[0].updatedAt = '2026-12-28T08:44:00.000Z';
    });
    board(api, `${board_}?shot=${shotId(1)}`);
    fireEvent.click(await screen.findByRole('button', { name: /Approve keyframe v2/ }));
    const confirm = await screen.findByText('Confirm approval');
    const original = await vi.mocked(api.shotAssetImpact).mock.results[0].value;
    // The clip no longer needs staling. Even an empty updated plan must be confirmed again.
    vi.mocked(api.shotAssetImpact).mockResolvedValueOnce({
      ...original, stale: { ...original.stale, assets: { ...original.stale.assets, clip: { count: 0, ids: [] } } },
    });
    vi.mocked(api.useVersion).mockRejectedValueOnce(new ApiError(409, 'impact changed', 'impact changed'));
    fireEvent.click(confirm);
    expect(await screen.findByText('Approval impact changed. Review the updated plan before confirming.')).toBeInTheDocument();
    expect(screen.getByText('No downstream assets will become stale.')).toBeInTheDocument();
    expect(api.shotAssetImpact).toHaveBeenCalledTimes(2);
    expect(api.useVersion).toHaveBeenCalledTimes(1);

    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByText('Confirm approval')).not.toBeInTheDocument());
    const [first, second] = vi.mocked(api.useVersion).mock.calls;
    expect(first[4]).toEqual(expect.any(String));
    expect(second[4]).toEqual(expect.any(String));
    expect(first[4]).not.toBe(second[4]);
  });

  it('reports a committed write whose reload failed, and its retry only reloads', async () => {
    const api = fixture('board');
    board(api, `/projects/${ninetyDaysId}/board?shot=${shotId(7)}`);
    const use = await screen.findByRole('button', { name: 'Use keyframe v1' });
    vi.mocked(api.load).mockRejectedValueOnce(new Error('connection reset'));
    fireEvent.click(use);

    const alert = await screen.findByText('Now using keyframe v1, but the board could not refresh.');
    expect(alert.closest('[role="alert"]')).toHaveTextContent('connection reset. The change is stored; reloading shows it and writes nothing.');
    expect(screen.queryByText(/did not start|not saved/)).not.toBeInTheDocument();
    expect(api.useVersion).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.queryByText(/could not refresh/)).not.toBeInTheDocument());
    expect(api.useVersion).toHaveBeenCalledTimes(1);
    expect(within(screen.getByRole('complementary')).getByText(/v1 approved/)).toBeInTheDocument();
  });

  it('says nothing changed when the write itself fails', async () => {
    const api = fixture('ready');
    vi.mocked(api.assemble).mockRejectedValueOnce(new Error('ffmpeg is not installed'));
    board(api);
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That did not start.ffmpeg is not installed');
    expect(screen.queryByText(/could not refresh/)).not.toBeInTheDocument();
  });

  it('refreshes after an approval changed conflict without showing an assembly refusal', async () => {
    let server!: FakeApi;
    const api = fixture('board', (fixture) => { server = fixture; });
    board(api, `${board_}?shot=${shotId(7)}`);
    const use = await screen.findByRole('button', { name: 'Use keyframe v1' });
    server.shots.find((s) => s.id === shotId(7))!.approvedKeyframeAssetId = server.assets.find((a) => a.kind === 'keyframe' && a.shotId === shotId(7))!.id;
    fireEvent.click(use);
    expect(await screen.findByRole('alert')).toHaveTextContent(/That approval was not applied\..*approval changed/);
    await waitFor(() => expect(use).not.toBeInTheDocument());
    expect(api.load).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Assembly needs a clip/)).not.toBeInTheDocument();
  });

  it('names the shot without a clip when a rebuild is refused', async () => {
    const api = fixture('episode');
    window.history.replaceState(null, '', `/projects/${ninetyDaysId}/review`);
    render(<ReviewScreen project={project} selection={{ ...project.latestEpisode, stage: 'review', reached: 'review', episodeReady: true, scriptApproved: true, castReady: true, continuityChanged: false }} nextEpisode={null} api={api} spend={null} onSpend={() => undefined} />);
    const rebuild = await screen.findByRole('button', { name: /Rebuild edit/ });
    vi.mocked(api.assemble).mockRejectedValueOnce(new ApiError(409, '1 shot has no approved clip.'));
    fireEvent.click(rebuild);
    fireEvent.click(rebuild);
    const alert = await screen.findByRole('alert');
    expect(api.assemble).toHaveBeenCalledTimes(1);
    expect(alert).toHaveTextContent('The edit was not rebuilt.1 shot has no approved clip. Nothing changed.');
  });

  describe('mock fast review', () => {
    it('approves every ready keyframe in one write, never one the user approved, then hands the board on', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      expect(await screen.findByRole('button', { name: 'Review 9 keyframes' })).toHaveClass('primary');
      const batch = await enterReview(9, 'keyframes');
      expect(batch).toHaveClass('primary');
      expect(screen.getAllByRole('button').filter((b) => b.classList.contains('primary')), 'the confirmation is the one primary').toEqual([batch]);
      fireEvent.click(batch);
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 9 keyframes. Every earlier version is kept.');
      expect(batches(api), 'nothing goes stale, so the one click approves the batch').toEqual([[2, 3, 4, 5, 6, 7, 8, 9, 10].map(shotId)]);
      expect(vi.mocked(api.approveShots).mock.calls[0][0].kind).toBe('keyframe');
      expect(api.useVersion).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: /^(Approve|Review) [0-9]+ keyframe/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox'), 'review mode ends with the batch').not.toBeInTheDocument();
      // the next step is the one primary now
      expect(await screen.findByRole('button', { name: /^Generate 9 missing clips/ })).toHaveClass('primary');
      // the report belongs to the batch: the next write clears it, so it never sits over the clips that follow
      fireEvent.click(screen.getByRole('button', { name: /^Shot 02,/ }));
      const animate = await screen.findByRole('button', { name: /^Animate/ });
      await waitFor(() => expect(animate).toBeEnabled());
      fireEvent.click(animate);
      await waitFor(() => expect(api.generate).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText(/^Approved 9 keyframes/)).not.toBeInTheDocument());
    });

    it('approves nothing when the batch write is refused, and offers the whole batch again', async () => {
      let fake!: FakeApi;
      const api = fixture('board', (server) => {
        fake = server;
        keyframesReady(server);
        server.failNext(/PATCH .*\/approved-shot-assets/);
      });
      board(api, board_, 'mock');
      fireEvent.click(await enterReview(9, 'keyframes'));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Nothing in that batch was approved.');
      expect(fake.shots.slice(1).map((s) => s.approvedKeyframeAssetId), 'no shot of the batch was approved').toEqual(Array(9).fill(null));
      expect(within(alert).queryByRole('button', { name: /remaining/ })).not.toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Review 9 keyframes' })).toBeInTheDocument();
    });

    it('previews the combined impact once, counts a shared cut once, and writes nothing until confirmed', async () => {
      let fake!: FakeApi;
      // a cut exists; the clips of shots 02 and 03 wait for review, so approving either stales the same cut and subtitle file
      const api = fixture('episode', (server) => {
        fake = server;
        for (const n of [2, 3]) server.shots.find((s) => s.id === shotId(n))!.approvedClipAssetId = null;
      });
      board(api, board_, 'mock');
      const batch = await enterReview(2, 'clips');
      const before = fake.requests.length;
      fireEvent.click(batch);
      const union = 'Approving 2 clips will make 1 episode cut and 1 subtitle file stale; the current episode stays playable.';
      const sheet = (await screen.findByText(union)).closest('dialog')!;
      expect(api.shotAssetsImpact).toHaveBeenCalledTimes(1);
      expect(fake.writes(before), 'the preview writes nothing').toEqual([]);
      // Cancel writes nothing and keeps the picks
      fireEvent.click(within(sheet).getByText('Cancel'));
      await waitFor(() => expect(screen.queryByText(union)).not.toBeInTheDocument());
      expect(fake.writes(before)).toEqual([]);
      expect(screen.getByRole('region', { name: 'Review clips' })).toHaveTextContent('2 of 2 clips selected');

      fireEvent.click(batch);
      fireEvent.click((await screen.findByText(union)).closest('dialog')!.querySelector('button.primary')!);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 2 clips.');
      expect(fake.writes(before), 'one write for the batch').toEqual([`PATCH /api/projects/${ninetyDaysId}/approved-shot-assets`]);
      expect(batches(api)).toEqual([[2, 3].map(shotId)]);
      expect(fake.assets.filter((a) => a.kind === 'episode' || a.kind === 'subtitle').every((a) => a.staleAt !== null)).toBe(true);
      expect(api.useVersion).not.toHaveBeenCalled();
    });

    it('shows the new combined plan when it changed after the preview, and writes only after a second confirm', async () => {
      let fake!: FakeApi;
      const api = fixture('episode', (server) => {
        fake = server;
        for (const n of [2, 3]) server.shots.find((s) => s.id === shotId(n))!.approvedClipAssetId = null;
      });
      board(api, board_, 'mock');
      fireEvent.click(await enterReview(2, 'clips'));
      const sheet = (await screen.findByText(/^Approving 2 clips will make 1 episode cut and 1 subtitle file stale/)).closest('dialog')!;
      // another tab cuts a second subtitle file after the preview
      const subtitle = fake.assets.find((a) => a.kind === 'subtitle')!;
      fake.assets.push({ ...subtitle, id: '00000000-0000-4000-8000-000000009994', version: 2 });
      fireEvent.click(within(sheet).getByText('Confirm approval'));
      expect(await within(sheet).findByText('Approval impact changed. Review the updated plan before confirming.')).toBeInTheDocument();
      expect(sheet).toHaveTextContent('Approving 2 clips will make 1 episode cut and 2 subtitle files stale');
      expect(fake.shots.filter((s) => s.approvedClipAssetId === null), 'the refused confirm approved nothing').toHaveLength(2);
      fireEvent.click(within(sheet).getByText('Confirm approval'));
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 2 clips.');
      expect(api.approveShots).toHaveBeenCalledTimes(2);
      expect(api.shotAssetsImpact, 'the refusal carried the new plan').toHaveBeenCalledTimes(1);
      expect(fake.shots.filter((s) => s.approvedClipAssetId === null)).toHaveLength(0);
    });

    it('approves ready clips once every keyframe is approved, and assembly becomes the primary', async () => {
      const api = fixture('ready', (server) => { for (const shot of server.shots) shot.approvedClipAssetId = null; });
      board(api, board_, 'mock');
      expect(await screen.findByRole('button', { name: 'Review 10 clips' })).toHaveClass('primary');
      const batch = await enterReview(10, 'clips');
      expect(batch).toHaveClass('primary');
      expect(screen.getByRole('button', { name: /^Assemble/ })).not.toHaveClass('primary');
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 10 clips.');
      expect(batches(api)).toEqual([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(shotId)]);
      expect(screen.getByRole('button', { name: /^Assemble/ })).toHaveClass('primary');
    });

    it('offers no clip approval while the clip batch runs, then one for the whole batch, and assembly only after it', async () => {
      // every keyframe approved, no clip yet; one mock clip batch for all 10 shots has finished 2 of them
      let fake!: FakeApi;
      const api = fixture('ready', (server) => {
        fake = server;
        const made = server.assets.filter((a) => a.kind === 'clip');
        server.assets = server.assets.filter((a) => a.kind !== 'clip');
        for (const shot of server.shots) shot.approvedClipAssetId = null;
        const job = server.queueJob('clip', server.shots.map((s) => s.id));
        Object.assign(job, { status: 'running', phase: 'generating', progressCurrent: 2 });
        for (const item of job.items.slice(0, 2)) {
          item.state = 'settled';
          server.assets.push(made.find((a) => a.shotId === item.itemKey)!);
        }
      });
      board(api, board_, 'mock');
      // the header counts the job as its row does ("Generate 10 clips", done 2 of 10), not what is left
      expect(await screen.findByRole('button', { name: 'Generating 10 clips' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Running job' })).toHaveTextContent(/Generate 10 clips.*done2 of 10/);
      expect(screen.queryByRole('button', { name: /^(Approve|Review) \d+ (keyframe|clip)/ })).not.toBeInTheDocument();
      const assemble = screen.getByRole('button', { name: /^Assemble/ });
      expect(assemble).toBeDisabled();
      expect(assemble).toHaveAccessibleName(/^Assemble\s*10 clips to go$/);

      fake.finishJobs();
      expect(await screen.findByRole('button', { name: 'Review 10 clips' }, { timeout: 4000 })).toHaveClass('primary');
      const batch = await enterReview(10, 'clips');
      expect(screen.getByRole('button', { name: /^Assemble/ })).toBeDisabled();
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 10 clips.');
      await waitFor(() => expect(screen.getByRole('button', { name: /^Assemble/ })).toBeEnabled());
      expect(screen.getByRole('button', { name: /^Assemble/ })).toHaveClass('primary');
      expect(screen.queryByText(/to go$/)).not.toBeInTheDocument();
    });

    it('stays secondary when another step is the primary', async () => {
      // shots 01–05 have approved keyframes and clips; 06–08 lack a clip, so generating clips leads; shot 09 has a ready keyframe
      const api = fixture('board');
      board(api, board_, 'mock');
      const batch = await screen.findByRole('button', { name: 'Review 1 keyframe' });
      expect(batch).not.toHaveClass('primary');
      expect(screen.getAllByRole('button').filter((b) => b.classList.contains('primary'))).toHaveLength(1);
    });

    it('approves only the picked versions; the rest stay in needs review', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      const batch = await enterReview(9, 'keyframes');
      const picks = screen.getAllByRole('checkbox');
      // only ready cards get a pick, named by the version it approves (07 and 08 have a v2); shot 01 keeps the v1 the user approved
      expect(picks.map((p) => p.getAttribute('aria-label'))).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `Select shot ${String(n).padStart(2, '0')}, keyframe v${n === 7 || n === 8 ? 2 : 1}`));
      expect(picks.every((p) => (p as HTMLInputElement).checked)).toBe(true);
      expect(document.activeElement, 'focus lands on the first pick').toBe(picks[0]);
      const bar = screen.getByRole('region', { name: 'Review keyframes' });
      expect(bar).toHaveTextContent('9 of 9 keyframes selected');

      fireEvent.click(within(bar).getByRole('button', { name: 'Select none' }));
      expect(picks.some((p) => (p as HTMLInputElement).checked)).toBe(false);
      expect(screen.getByRole('button', { name: /^Approve 0 keyframes/ })).toBeDisabled();
      // one toggle: the same button selects all again, so keyboard focus never drops
      fireEvent.click(within(bar).getByRole('button', { name: 'Select all' }));
      expect(bar).toHaveTextContent('9 of 9 keyframes selected');
      expect(within(bar).getByRole('button', { name: 'Select none' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select shot 04, keyframe v1' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select shot 07, keyframe v2' }));
      expect(screen.getByRole('checkbox', { name: 'Select shot 04, keyframe v1' })).not.toBeChecked();
      expect(bar).toHaveTextContent('7 of 9 keyframes selected');
      expect(batch, 'the one confirmation names the picked count and $0').toHaveAccessibleName(/^Approve 7 keyframes\s*\$0$/);

      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 7 keyframes.');
      expect(batches(api)).toEqual([[2, 3, 5, 6, 8, 9, 10].map(shotId)]);
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      for (const n of ['04', '07']) expect(screen.getByRole('button', { name: new RegExp(`^Shot ${n},`) })).toHaveAccessibleName(/keyframe v\d, needs review$/);
      // the two left wait for their own review; animating the approved seven is the next step
      expect(screen.getByRole('button', { name: 'Review 2 keyframes' })).toBeEnabled();
      expect(screen.getByRole('button', { name: /^Generate 7 missing clips/ })).toHaveClass('primary');
    });

    it('cancels review without a write, and focus returns to the review action', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      await enterReview(9, 'keyframes');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Review 9 keyframes' }));
      expect(api.useVersion).not.toHaveBeenCalled();
      expect(api.approveShots).not.toHaveBeenCalled();
    });

    it('drops a pick whose shot got a newer version meanwhile: the new version is unchecked and the batch never approves it', async () => {
      let fake!: FakeApi;
      const api = fixture('board', (server) => { fake = server; keyframesReady(server); });
      board(api, board_, 'mock');
      await enterReview(9, 'keyframes');
      expect(screen.getByRole('checkbox', { name: 'Select shot 05, keyframe v1' })).toBeChecked();
      // a fast mock job from another tab lands keyframe v2 for shot 05; the next refresh (an inspector approval of shot 03) shows it
      const v1 = fake.assets.find((a) => a.shotId === shotId(5) && a.kind === 'keyframe')!;
      fake.assets.push({ ...v1, id: '00000000-0000-4000-8000-000000009995', version: 2, createdAt: '2026-12-28T08:50:00.000Z' });
      fireEvent.click(screen.getByRole('button', { name: /^Shot 03,/ }));
      fireEvent.click(await within(screen.getByRole('complementary')).findByRole('button', { name: /Approve keyframe v1/ }));
      const v2 = await screen.findByRole('checkbox', { name: 'Select shot 05, keyframe v2' });
      expect(v2, 'the user never saw v2, so it is not picked').not.toBeChecked();
      const batch = screen.getByRole('button', { name: /^Approve 7 keyframes\s*\$0$/ });
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 7 keyframes.');
      expect(batches(api)).toEqual([[2, 4, 6, 7, 8, 9, 10].map(shotId)]);
    });

    it('returns focus after Approve to what is left to review', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      await enterReview(9, 'keyframes');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select shot 04, keyframe v1' }));
      fireEvent.click(screen.getByRole('button', { name: /^Approve 8 keyframes/ }));
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 8 keyframes.');
      const rest = screen.getByRole('button', { name: 'Review 1 keyframe' });
      await waitFor(() => expect(document.activeElement, 'focus stays on the review action, not body').toBe(rest));
      expect(batches(api)).toHaveLength(1);
    });

    it('returns focus after approving every pick to the next step, once its estimate lets it take focus', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      fireEvent.click(await enterReview(9, 'keyframes'));
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 9 keyframes.');
      const next = await screen.findByRole('button', { name: /^Generate 9 missing clips/ });
      expect(next).toHaveClass('primary');
      await waitFor(() => expect(document.activeElement, 'focus moves on to the next step, not body').toBe(next));
      expect(batches(api)).toHaveLength(1);
    });

    it('reconciles picks with each refresh: a shot approved meanwhile leaves the sheet, and a new generation ends review', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      await enterReview(9, 'keyframes');
      // the inspector approves shot 05 by itself while the sheet is in review
      fireEvent.click(screen.getByRole('button', { name: /^Shot 05,/ }));
      fireEvent.click(await within(screen.getByRole('complementary')).findByRole('button', { name: /Approve keyframe v1/ }));
      await waitFor(() => expect(screen.queryByRole('checkbox', { name: /shot 05/ })).not.toBeInTheDocument());
      const bar = screen.getByRole('region', { name: 'Review keyframes' });
      expect(bar).toHaveTextContent('8 of 8 keyframes selected');
      // a keyframe generation starts: the sheet is no longer a finished batch, so review mode ends
      fireEvent.click(screen.getByRole('button', { name: /^Shot 06,/ }));
      const redraw = await within(screen.getByRole('complementary')).findByRole('button', { name: /^New keyframe/ });
      await waitFor(() => expect(redraw).toBeEnabled());
      fireEvent.click(redraw);
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Review keyframes' })).not.toBeInTheDocument());
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(vi.mocked(api.useVersion).mock.calls.map(([shot]) => shot)).toEqual([shotId(5)]);
    });

    it('never offers batch approval in fal mode', async () => {
      const api = fixture('board', keyframesReady);
      board(api);
      await screen.findByText(/^10 shots ·/);
      expect(screen.queryByRole('button', { name: /^(Approve|Review)/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });
  });
});
