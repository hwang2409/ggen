// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';

// Fresh app module and fake server per test, so nothing carries over between tests.
const renderAt = async (path: string, api = installFakeApi()) => {
  window.history.replaceState(null, '', path.replace('/projects/ninety-days/', `/projects/${ninetyDaysId}/`));
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  return api;
};
const slow = { timeout: 4000 };
const card = (name: string) => screen.getByRole('article', { name });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('cast & look', () => {
  it('shows a loading state, then the look strip and one card per character', async () => {
    await renderAt('/projects/ninety-days/cast');
    expect(await screen.findByText('Loading the cast…')).toHaveAttribute('role', 'status');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const look = screen.getByRole('region', { name: 'Look' });
    expect(look).toHaveTextContent('9:16 · 720×1280');
    expect(look).toHaveTextContent('cold window key for the Vances');
    expect(screen.getByText('1 of 3 approved')).toBeInTheDocument();
    expect(within(card('Mara Quell')).getByText('approved v3')).toBeInTheDocument();
    expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).toHaveClass('primary');
    expect(within(card('Celeste Vance')).getByText('no reference yet')).toBeInTheDocument();
  });

  it('replaces an approved reference only on request and keeps every version', async () => {
    await renderAt('/projects/ninety-days/cast');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const mara = card('Mara Quell');
    fireEvent.click(within(mara).getByRole('button', { name: 'v1' }));
    fireEvent.click(within(mara).getByRole('button', { name: 'Use v1 instead of v3' }));
    await waitFor(() => expect(within(card('Mara Quell')).getByText('approved v1')).toBeInTheDocument(), slow);
    expect(within(card('Mara Quell')).getAllByRole('button', { name: /^v\d/ }).map((b) => b.textContent)).toEqual(['v1', 'v2', 'v3']);
  });

  it('shows a load error with one recovery action', async () => {
    const api = installFakeApi();
    api.failNext(/\/characters$/);
    await renderAt('/projects/ninety-days/cast', api);
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('The cast did not load.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Cast references' }, slow)).toBeInTheDocument();
  });

  it('shows a failed reference on its card with the possible charge, and the retry adds the version', async () => {
    await renderAt('/projects/ninety-days/cast?generate=fail');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1\s*\$0\.01$/ }));
    expect(within(card('Celeste Vance')).getByRole('status')).toHaveTextContent(/generating v1.*\$0\.01 reserved/);
    const alert = await within(card('Celeste Vance')).findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('Reference v1 was not generated. The provider timed out after 60 s. It may have been charged up to $0.01; the ledger settles it.');
    fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1\s*\$0\.01$/ }));
    await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(within(card('Celeste Vance')).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('locks paid references at the planned stop but still allows approval', async () => {
    await renderAt('/projects/ninety-days/cast?fixture=stop');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    expect(within(card('Celeste Vance')).getByRole('button', { name: /Generate v1/ })).toBeDisabled();
    expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).toBeEnabled();
    expect(screen.getByText(/Planned spend reached. Paid references are off/)).toBeInTheDocument();
  });
});
