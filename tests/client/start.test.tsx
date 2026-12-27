// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import App from '../../src/client/App';

// The app reads `?fixture=` to pick the fixture studio until the API lands.
// StrictMode as in main.tsx: its double effect run must not hide a load error behind a second request
const renderAt = (path: string) => {
  window.history.replaceState(null, '', path);
  return render(<StrictMode><App /></StrictMode>);
};

afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

describe('start screen', () => {
  it('lists recent projects as links into the story stage', async () => {
    renderAt('/');
    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('link');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveAccessibleName(/Ninety Days a Wife/);
    expect(rows[0]).toHaveAttribute('href', '/projects/ninety-days/story');
    expect(within(rows[3]).getByText('story · shot list source changed')).toBeInTheDocument();
    expect(screen.getByText(/hard stop \$25/)).toBeInTheDocument();
  });

  it('shows one empty-state action that fills the logline', async () => {
    renderAt('/?fixture=empty');
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use this logline' }));
    expect((screen.getByLabelText(/Logline/) as HTMLTextAreaElement).value).toContain('90-day marriage contract');
  });

  it('shows a load error with one recovery action that reloads', async () => {
    renderAt('/?fixture=error');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Projects did not load.');
    expect(alert).toHaveTextContent('Nothing was charged');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('points a too-short logline error at the field and keeps the input', async () => {
    renderAt('/?fixture=empty');
    await screen.findByRole('heading', { name: 'No projects yet' });
    const logline = screen.getByLabelText(/Logline/);
    fireEvent.change(logline, { target: { value: 'Rich guy marries girl.' } });
    fireEvent.click(screen.getByRole('button', { name: /Create project/ }));

    expect(logline).toHaveAttribute('aria-invalid', 'true');
    expect(logline).toHaveAccessibleDescription(/Too short to write a hook from/);
    expect(logline).toHaveFocus();
    expect(logline).toHaveValue('Rich guy marries girl.');
    expect(window.location.pathname).toBe('/');
  });

  it('creates a mock project by default and opens its story stage', async () => {
    renderAt('/?fixture=empty');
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
  });
});
