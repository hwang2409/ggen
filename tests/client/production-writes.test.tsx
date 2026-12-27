// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createProductionApi, type ProductionApi } from '../../src/client/data/production';
import { createProductionStandIn } from '../../src/client/data/productionStandIn';
import { installFakeApi } from '../support/fakeApi';
import { ninetyDaysId, ninetyDaysProject as project } from '../support/ninetyDays';
import { shotId, type ProductionVariant } from '../support/ninetyDaysProduction';
import { BoardScreen } from '../../src/client/screens/production/BoardScreen';
import { ReviewScreen } from '../../src/client/screens/production/ReviewScreen';

// Every production write goes through one owner: one write per click, the write's result is the truth,
// and a failed reload after a committed write never turns into a second write.
const start = new Date('2026-12-28T09:00:00Z').getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const fixture = (variant: ProductionVariant, { fail = false } = {}) => {
  installFakeApi({ production: variant });
  const api = createProductionApi(ninetyDaysId, createProductionStandIn({ itemMs: 1_500, fail }));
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
const board = (api: ProductionApi, path = `/projects/${ninetyDaysId}/board`) => {
  window.history.replaceState(null, '', path);
  return render(<BoardScreen project={project} api={api} onSpend={() => undefined} />);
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
    // a stand-in batch whose last clip (shot 08) failed
    const api = fixture('board', { fail: true });
    await api.load();
    await api.generate({ kind: 'clip', target: { scope: 'missing' } });
    vi.setSystemTime(Date.now() + 10_000);
    vi.mocked(api.generate).mockClear();
    board(api);
    const retry = await screen.findByRole('button', { name: /Retry 1 failed clip/ });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Retry 1 failed clip/ })).not.toBeInTheDocument());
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

  it('names the shot without a clip when a rebuild is refused', async () => {
    const api = fixture('episode');
    window.history.replaceState(null, '', `/projects/${ninetyDaysId}/review`);
    render(<ReviewScreen project={project} api={api} onSpend={() => undefined} />);
    const rebuild = await screen.findByRole('button', { name: /Rebuild edit/ });
    vi.mocked(api.assemble).mockRejectedValueOnce(new ApiError(409, '1 shot has no approved clip.'));
    fireEvent.click(rebuild);
    fireEvent.click(rebuild);
    const alert = await screen.findByRole('alert');
    expect(api.assemble).toHaveBeenCalledTimes(1);
    expect(alert).toHaveTextContent('The edit was not rebuilt.1 shot has no approved clip. Nothing changed.');
  });
});
