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
  it('lists projects as links into their furthest stage, with progress and outstanding work', async () => {
    renderAt('/', installFakeApi({ production: 'board' }));
    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('link');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAccessibleName(/Ninety Days a Wife/);
    // a truncated title or logline shows in full on hover, as in the project header; the link keeps its name
    expect(within(rows[0]).getByText('Ninety Days a Wife')).toHaveAttribute('title', 'Ninety Days a Wife');
    expect(rows[0]).toHaveAttribute('href', `/projects/${ninetyDaysId}/board`);
    expect(rows[0]).toHaveTextContent(/3 production · 5\/10 clips/);
    expect(within(rows[0]).getByText('3 to review')).toBeInTheDocument();
    expect(within(rows[0]).getByText('1 stale')).toBeInTheDocument();
    expect(within(rows[0]).getByText('45 s')).toBeInTheDocument();
    // the top-right meter owns spend; the list no longer repeats it
    expect(within(screen.getByRole('region', { name: 'Projects' })).queryByText(/hard stop/)).not.toBeInTheDocument();
  });

  it('says a new project’s logline once when its title is still the logline', async () => {
    const api = installFakeApi();
    const logline = 'A night-shift florist discovers every bouquet predicts a customer’s death.';
    api.projects[0] = { ...api.projects[0], title: logline, logline };
    renderAt('/', api);
    const row = within(await screen.findByRole('list')).getByRole('link');
    expect(within(row).getAllByText(logline)).toHaveLength(1);
  });

  it('tells rows with the same title apart by when each was made, in the row and in its action names', async () => {
    const api = installFakeApi();
    const title = 'A street magician must expose her twin before midnight or lose the last memory of their mother.';
    const copy = (n: number, createdAt: string) => ({ ...api.projects[0], id: `00000000-0000-4000-8000-00000000010${n}`, title, logline: title, createdAt, updatedAt: createdAt });
    // one apart by seconds, two in the same second, two at the same millisecond (a double submit)
    api.projects.push(copy(1, '2026-12-27T10:58:08.000Z'), copy(2, '2026-12-27T10:58:21.271Z'), copy(3, '2026-12-27T10:58:21.999Z'),
      copy(4, '2026-12-27T10:58:29.462Z'), copy(5, '2026-12-27T10:58:29.462Z'));
    renderAt('/', api);
    const rows = within(await screen.findByRole('list')).getAllByRole('listitem').filter((row) => within(row).queryByText(/^created /));
    expect(rows).toHaveLength(5);
    const stamps = rows.map((row) => within(row).getByText(/^created /).textContent!.replace(/^created /, ''));
    expect(new Set(stamps).size).toBe(5);
    // a duplicate alone in its second keeps the quiet seconds stamp; only collisions grow
    expect(stamps.filter((stamp) => !stamp.includes('.'))).toHaveLength(1);
    expect(stamps.filter((stamp) => stamp.includes(' · '))).toHaveLength(2);
    const names = rows.flatMap((row, i) => {
      fireEvent.click(within(row).getByRole('button', { name: /^Archive / }));
      const actions = ['Rename', 'Archive'].map((verb) => within(row).getByRole('button', { name: `${verb} ${title} (created ${stamps[i]})` }).getAttribute('aria-label')!);
      return [...actions, within(row).getByRole('group').getAttribute('aria-label')!];
    });
    expect(names).toHaveLength(15);
    expect(new Set(names).size).toBe(15);
    // a unique title keeps its plain name
    expect(screen.getByRole('button', { name: 'Archive Ninety Days a Wife' })).toBeInTheDocument();
  });

  it('still lists and opens projects when the progress read fails', async () => {
    const api = installFakeApi();
    api.failNext(/\/api\/projects\/summaries$/);
    renderAt('/', api);
    const row = within(await screen.findByRole('list')).getByRole('link');
    expect(row).toHaveAttribute('href', `/projects/${ninetyDaysId}/story`);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renames a project inline and keeps focus on the row', async () => {
    const api = renderAt('/', installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Rename Ninety Days a Wife' }));
    const title = screen.getByLabelText('Project title');
    expect(title).toHaveFocus();
    fireEvent.change(title, { target: { value: '  Contract Bride  ' } });
    fireEvent.submit(title);
    expect(await screen.findByRole('link', { name: /Contract Bride/ })).toBeInTheDocument();
    expect(api.requests).toContain(`PATCH /api/projects/${ninetyDaysId}`);
    expect(api.projects[0].title).toBe('Contract Bride');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Contract Bride' })).toHaveFocus());
  });

  it('cancels a rename with Escape and refuses an empty title without a request', async () => {
    const api = renderAt('/', installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Rename Ninety Days a Wife' }));
    const title = screen.getByLabelText('Project title');
    fireEvent.change(title, { target: { value: '   ' } });
    fireEvent.submit(title);
    expect(title).toHaveAccessibleDescription('Give the project a title.');
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(screen.getByRole('link', { name: /Ninety Days a Wife/ })).toBeInTheDocument();
    expect(api.writes()).toEqual([]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Ninety Days a Wife' })).toHaveFocus());
  });

  it('archives only after a confirmation, can undo, and restores from the archived list', async () => {
    const api = renderAt('/', installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Ninety Days a Wife' }));
    const confirm = screen.getByRole('group', { name: 'Archive Ninety Days a Wife?' });
    expect(api.writes()).toEqual([]);
    // the confirm and cancel controls name what they do, out of the row's context
    const [archiveProject, cancelArchive] = within(confirm).getAllByRole('button');
    expect(archiveProject).toHaveFocus();
    expect(archiveProject).toHaveAccessibleName('Archive project');
    expect(cancelArchive).toHaveAccessibleName('Cancel archive');
    fireEvent.click(cancelArchive);
    expect(screen.queryByRole('group', { name: /Archive Ninety/ })).not.toBeInTheDocument();
    // focus returns after the next frame to the Archive action that opened the confirmation, not to Rename
    await waitFor(() => expect(screen.getByRole('button', { name: 'Archive Ninety Days a Wife' })).toHaveFocus());

    fireEvent.click(screen.getByRole('button', { name: 'Archive Ninety Days a Wife' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Archive Ninety Days a Wife?' })).getAllByRole('button')[0]);
    expect(await screen.findByRole('heading', { name: 'No active projects' })).toBeInTheDocument();
    expect(api.projects[0].status).toBe('archived');
    expect(screen.getByRole('button', { name: /Archived 1/ })).toBeInTheDocument();
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect(undo).toHaveFocus();
    fireEvent.click(undo);
    expect(await screen.findByRole('link', { name: /Ninety Days a Wife/ })).toBeInTheDocument();
    expect(api.projects[0].status).toBe('active');

    api.projects[0] = { ...api.projects[0], status: 'archived' };
    fireEvent.click(screen.getByRole('button', { name: /Archived/ }));
    // the store changed under the page; the filter still reads the loaded list
    expect(await screen.findByRole('heading', { name: 'No archived projects' })).toBeInTheDocument();
  });

  it('shows archived projects behind the filter and restores one', async () => {
    const api = installFakeApi();
    api.projects[0] = { ...api.projects[0], status: 'archived' };
    renderAt('/', api);
    expect(await screen.findByRole('heading', { name: 'No active projects' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show archived' }));
    expect(screen.getByRole('button', { name: /Archived 1/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(screen.getByRole('list')).getByRole('button', { name: 'Restore Ninety Days a Wife' }));
    expect(await screen.findByRole('heading', { name: 'No archived projects' })).toBeInTheDocument();
    expect(api.projects[0].status).toBe('active');
    fireEvent.click(screen.getByRole('button', { name: 'Show active' }));
    expect(screen.getByRole('link', { name: /Ninety Days a Wife/ })).toBeInTheDocument();
  });

  it('shows one empty-state action that fills the logline', async () => {
    renderAt('/', installFakeApi({ seed: false }));
    expect(await screen.findByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    // first-run copy explains its one production term
    expect(screen.getByText(/^A project holds one episode/)).toHaveTextContent(/its series bible \(characters, places and look\), script/);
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
    // announced as an error, not read as helper text
    expect(screen.getByRole('alert')).toHaveTextContent(/Too short to write a hook from/);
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
  it('sets the paid provider apart and switches to it only after one explicit confirm', async () => {
    const api = renderAt('/', installFakeApi({ seed: false }));
    await screen.findByRole('heading', { name: 'No projects yet' });
    const fal = screen.getByRole('radio', { name: /^fal/ });
    // the provider name is explained as paid AI generation; paid stays explicit
    expect(fal).toHaveAccessibleName(/^fal · paid\s*AI writing, frames and clips from fal\.ai, a paid service\. Spends from the \$22 plan;/);
    fireEvent.click(fal);
    expect(fal).not.toBeChecked();
    expect(screen.getByRole('radio', { name: /mock/ })).toBeChecked();
    const confirm = screen.getByRole('group', { name: 'Confirm paid provider' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep mock' }));
    expect(screen.queryByRole('group', { name: 'Confirm paid provider' })).toBeNull();
    expect(fal).not.toBeChecked();

    fireEvent.click(fal);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm paid provider' })).getByRole('button', { name: 'Use fal · paid' }));
    expect(fal).toBeChecked();
    fireEvent.change(screen.getByLabelText(/Logline/), { target: { value: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.' } });
    fireEvent.click(screen.getByRole('button', { name: /Create project/ }));
    await waitFor(() => expect(api.projects).toEqual([expect.objectContaining({ providerMode: 'fal' })]));
  });
});
