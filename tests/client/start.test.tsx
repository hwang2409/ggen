// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';

// Projects come from /api/projects, served here by the in-memory fake server.
// StrictMode as in main.tsx: its double effect run must not hide a load error behind a second request
const renderAt = (path: string, api: FakeApi) => {
  window.history.replaceState(null, '', path);
  render(<StrictMode><App /></StrictMode>);
  return api;
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('start screen', () => {
  it('lists recent projects as links into the story stage', async () => {
    renderAt('/', installFakeApi());
    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('link');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAccessibleName(/Ninety Days a Wife/);
    expect(rows[0]).toHaveAttribute('href', `/projects/${ninetyDaysId}/story`);
    expect(within(rows[0]).getByText('45 s target')).toBeInTheDocument();
    expect(screen.getByText(/hard stop \$25/)).toBeInTheDocument();
  });

  it('shows one empty-state action that fills the logline', async () => {
    renderAt('/', installFakeApi({ seed: false }));
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use this logline' }));
    expect((screen.getByLabelText(/Logline/) as HTMLTextAreaElement).value).toContain('90-day marriage contract');
  });

  it('shows a load error with one recovery action that reloads', async () => {
    const api = installFakeApi({ seed: false });
    api.failNext(/\/api\/projects$/);
    renderAt('/', api);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Projects did not load.');
    expect(alert).toHaveTextContent('Nothing was charged');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('points a too-short logline error at the field and keeps the input', async () => {
    const api = renderAt('/', installFakeApi({ seed: false }));
    await screen.findByRole('heading', { name: 'No projects yet' });
    const logline = screen.getByLabelText(/Logline/);
    fireEvent.change(logline, { target: { value: 'Rich guy marries girl.' } });
    fireEvent.click(screen.getByRole('button', { name: /Create project/ }));

    expect(logline).toHaveAttribute('aria-invalid', 'true');
    expect(logline).toHaveAccessibleDescription(/Too short to write a hook from/);
    expect(logline).toHaveFocus();
    expect(logline).toHaveValue('Rich guy marries girl.');
    expect(window.location.pathname).toBe('/');
    expect(api.requests).not.toContain('POST /api/projects');
  });

  it('creates a mock project by default and opens its story stage', async () => {
    const api = renderAt('/', installFakeApi({ seed: false }));
    await screen.findByRole('heading', { name: 'No projects yet' });
    expect(screen.getByRole('radio', { name: /mock/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: '45 s' })).toBeChecked();
    fireEvent.change(screen.getByLabelText(/Logline/), { target: { value: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.' } });
    fireEvent.click(screen.getByRole('button', { name: 'revenge' }));
    expect(screen.getByRole('button', { name: 'revenge' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Create project/ }));

    await waitFor(() => expect(window.location.pathname).toMatch(/^\/projects\/[^/]+\/story$/));
    expect(await screen.findByRole('link', { name: /story/, current: 'page' })).toBeInTheDocument();
    expect(screen.getByText('mock')).toBeInTheDocument();
    expect(api.projects).toEqual([expect.objectContaining({ providerMode: 'mock', targetSeconds: 45, tropes: ['revenge'] })]);
  });
});
