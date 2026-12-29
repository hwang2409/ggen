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
  const api = createProductionApi(ninetyDaysId);
  // spy on every write and on the reload; the API and the fake server behind them stay real
  const spied: ProductionApi = {
    ...api,
    load: vi.fn(api.load),
    generate: vi.fn(api.generate),
    assemble: vi.fn(api.assemble),
    useVersion: vi.fn(api.useVersion),
  };
  return spied;
};
const board = (api: ProductionApi, path = `/projects/${ninetyDaysId}/board`, providerMode = project.providerMode) => {
  window.history.replaceState(null, '', path);
  return render(<BoardScreen project={{ ...project, providerMode }} api={api} spend={null} onSpend={() => undefined} />);
};
const board_ = `/projects/${ninetyDaysId}/board`;
/** Keyframes drawn for every shot and none approved, no clips; shot 01 keeps its approved v1 under a newer v2 it never chose. */
const keyframesReady = (server: FakeApi) => {
  server.assets = server.assets.filter((a) => a.kind !== 'clip');
  for (const shot of server.shots) Object.assign(shot, { approvedKeyframeAssetId: null, approvedClipAssetId: null, staleAt: null });
  const first = server.shots[0];
  const v1 = server.assets.find((a) => a.shotId === first.id && a.kind === 'keyframe')!;
  first.approvedKeyframeAssetId = v1.id;
  server.assets.push({ ...v1, id: '00000000-0000-4000-8000-000000009997', version: 2, createdAt: '2026-12-28T08:45:00.000Z' });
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
      server.handle('POST', `/api/projects/${ninetyDaysId}/generate`, { kind: 'clip', target: { scope: 'shot', shotId: shotId(8) } });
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

  it('keeps the missing-clip banner for assembly: another write refused with 409 shows its own cause', async () => {
    const api = fixture('board');
    board(api, `/projects/${ninetyDaysId}/board?shot=${shotId(7)}`);
    const use = await screen.findByRole('button', { name: 'Use keyframe v1' });
    vi.mocked(api.useVersion).mockRejectedValueOnce(new ApiError(409, 'approval changed'));
    fireEvent.click(use);
    expect(await screen.findByRole('alert'), 'the refusal names its own cause').toHaveTextContent('That did not start.approval changed');
    expect(screen.queryByText(/Assembly needs a clip/), 'a refused approval is not an assembly refusal').not.toBeInTheDocument();
  });

  it('names the shot without a clip when a rebuild is refused', async () => {
    const api = fixture('episode');
    window.history.replaceState(null, '', `/projects/${ninetyDaysId}/review`);
    render(<ReviewScreen project={project} api={api} spend={null} onSpend={() => undefined} />);
    const rebuild = await screen.findByRole('button', { name: /Rebuild edit/ });
    vi.mocked(api.assemble).mockRejectedValueOnce(new ApiError(409, '1 shot has no approved clip.'));
    fireEvent.click(rebuild);
    fireEvent.click(rebuild);
    const alert = await screen.findByRole('alert');
    expect(api.assemble).toHaveBeenCalledTimes(1);
    expect(alert).toHaveTextContent('The edit was not rebuilt.1 shot has no approved clip. Nothing changed.');
  });

  describe('mock fast review', () => {
    it('approves each ready keyframe through its own route, never one the user approved, then hands the board on', async () => {
      const api = fixture('board', keyframesReady);
      board(api, board_, 'mock');
      const batch = await screen.findByRole('button', { name: 'Approve 9 keyframes' });
      expect(batch).toHaveClass('primary');
      fireEvent.click(batch);
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 9 keyframes. Every earlier version is kept.');
      expect(vi.mocked(api.useVersion).mock.calls.map(([shot, kind]) => [shot, kind])).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => [shotId(n), 'keyframe']));
      expect(screen.queryByRole('button', { name: /^Approve [0-9]+ keyframe/ })).not.toBeInTheDocument();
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

    it('stops at the first refusal, reports approved N of M with the cause, and retries only the rest', async () => {
      const api = fixture('board', (server) => {
        keyframesReady(server);
        server.failNext(new RegExp(`PATCH .*${shotId(5)}/approved-keyframe`));
      });
      board(api, board_, 'mock');
      fireEvent.click(await screen.findByRole('button', { name: 'Approve 9 keyframes' }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Approved 3 of 9 keyframes.');
      expect(alert).toHaveTextContent('Shot 05 was not approved:');
      expect(api.useVersion).toHaveBeenCalledTimes(4);
      expect(screen.getByRole('button', { name: 'Approve 6 keyframes' })).toBeInTheDocument();
      vi.mocked(api.useVersion).mockClear();
      fireEvent.click(within(alert).getByRole('button', { name: 'Approve 6 remaining' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 6 keyframes.');
      expect(vi.mocked(api.useVersion).mock.calls.map(([shot]) => shot)).toEqual([5, 6, 7, 8, 9, 10].map(shotId));
    });

    it('approves ready clips once every keyframe is approved, and assembly becomes the primary', async () => {
      const api = fixture('ready', (server) => { for (const shot of server.shots) shot.approvedClipAssetId = null; });
      board(api, board_, 'mock');
      const batch = await screen.findByRole('button', { name: 'Approve 10 clips' });
      expect(batch).toHaveClass('primary');
      expect(screen.getByRole('button', { name: /^Assemble/ })).not.toHaveClass('primary');
      fireEvent.click(batch);
      expect(await screen.findByRole('status')).toHaveTextContent('Approved 10 clips.');
      expect(api.useVersion).toHaveBeenCalledTimes(10);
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
      expect(await screen.findByRole('button', { name: 'Generating 8 clips' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Approve \d+ (keyframe|clip)/ })).not.toBeInTheDocument();
      const assemble = screen.getByRole('button', { name: /^Assemble/ });
      expect(assemble).toBeDisabled();
      expect(assemble).toHaveAccessibleName(/^Assemble\s*10 clips to go$/);

      fake.finishJobs();
      const batch = await screen.findByRole('button', { name: 'Approve 10 clips' }, { timeout: 4000 });
      expect(batch).toHaveClass('primary');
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
      const batch = await screen.findByRole('button', { name: 'Approve 1 keyframe' });
      expect(batch).not.toHaveClass('primary');
      expect(screen.getAllByRole('button').filter((b) => b.classList.contains('primary'))).toHaveLength(1);
    });

    it('never offers batch approval in fal mode', async () => {
      const api = fixture('board', keyframesReady);
      board(api);
      await screen.findByText(/^10 shots ·/);
      expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
    });
  });
});
