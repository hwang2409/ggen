// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('makes the new episode primary and renders one read-only sample action', async () => {
    const api = installFakeApi({ production: 'episode' });
    api.projects[0] = { ...api.projects[0], isSample: true };
    renderAt('/', api);

    expect(await screen.findByRole('button', { name: 'Start a new episode' })).toHaveClass('primary');
    expect(screen.getAllByRole('button', { name: 'Open sample episode' })).toHaveLength(1);
    expect(screen.queryByRole('link', { name: /Ninety Days a Wife/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rename Ninety Days/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Archive Ninety Days/ })).not.toBeInTheDocument();
  });

  it('says a new project’s logline once when its title is still the logline', async () => {
    const api = installFakeApi();
    const logline = 'A night-shift florist discovers every bouquet predicts a customer’s death.';
    api.projects[0] = { ...api.projects[0], title: logline, logline };
    renderAt('/', api);
    const row = within(await screen.findByRole('list')).getByRole('link');
    expect(within(row).getAllByText(logline)).toHaveLength(1);
  });

  it('titles an unrenamed project by its script, keeps the logline under it, and shows its first approved keyframe', async () => {
    const api = installFakeApi({ production: 'board' });
    const { logline } = api.projects[0];
    api.projects[0] = { ...api.projects[0], title: logline };
    renderAt('/', api);
    const row = within(await screen.findByRole('list')).getByRole('link');
    expect(within(row).getByText('The Signature')).toHaveAttribute('title', 'The Signature');
    expect(within(row).getByText(logline)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename The Signature' })).toBeInTheDocument();
    const shot1 = api.shots.find((shot) => shot.projectId === ninetyDaysId && shot.ordinal === 1)!;
    expect(shot1.approvedKeyframeAssetId).not.toBeNull();
    const still = row.querySelector('.frame img');
    expect(still).toHaveAttribute('src', `/api/assets/${shot1.approvedKeyframeAssetId}`);
    expect(still).toHaveAttribute('loading', 'lazy');
    expect(still).toHaveAttribute('alt', '');
  });

  it('keeps a renamed title over the script title, and the empty frame when nothing is approved', async () => {
    renderAt('/', installFakeApi());
    const row = within(await screen.findByRole('list')).getByRole('link');
    expect(within(row).getByText('Ninety Days a Wife')).toBeInTheDocument();
    expect(within(row).queryByText('The Signature')).not.toBeInTheDocument();
    expect(row.querySelector('.frame')).toHaveClass('empty');
    expect(row.querySelector('.frame img')).toBeNull();
  });

  // each pair shares a title; the label grows only as far as the rendered text needs: seconds, milliseconds, then an id tail
  const twinCases: { scenario: string; created: [string, string]; quiet: Record<string, 'seconds' | 'millis' | 'id'> }[] = [
    { scenario: 'different seconds', created: ['2026-12-27T10:58:08.000Z', '2026-12-27T10:58:21.271Z'], quiet: { UTC: 'seconds', 'America/New_York': 'seconds' } },
    { scenario: 'same displayed second', created: ['2026-12-27T10:58:21.271Z', '2026-12-27T10:58:21.999Z'], quiet: { UTC: 'millis', 'America/New_York': 'millis' } },
    { scenario: 'same displayed millisecond', created: ['2026-12-27T10:58:29.4621Z', '2026-12-27T10:58:29.4624Z'], quiet: { UTC: 'id', 'America/New_York': 'id' } },
    { scenario: 'exact timestamp (a double submit)', created: ['2026-12-27T10:58:29.462Z', '2026-12-27T10:58:29.462Z'], quiet: { UTC: 'id', 'America/New_York': 'id' } },
    // New York prints both as Nov 1, 01:30:00.123 across the fall-back fold
    { scenario: 'DST fold: distinct instants, same local label', created: ['2026-11-01T05:30:00.123Z', '2026-11-01T06:30:00.123Z'], quiet: { UTC: 'seconds', 'America/New_York': 'id' } },
    // the label has no year
    { scenario: 'a year apart: same visible label', created: ['2025-12-27T10:58:21.271Z', '2026-12-27T10:58:21.271Z'], quiet: { UTC: 'id', 'America/New_York': 'id' } },
  ];
  const zones = ['UTC', 'America/New_York'];
  const formOf = (stamp: string) => (stamp.includes(' · ') ? 'id' : stamp.includes('.') ? 'millis' : 'seconds');

  describe.each(zones)('rows with the same title in %s', (zone) => {
    const savedZone = process.env.TZ;
    beforeEach(() => { process.env.TZ = zone; });
    afterEach(() => { process.env.TZ = savedZone; });

    it.each(twinCases)('$scenario: unique, quiet labels in the row and in every action name', async ({ created, quiet }) => {
      const api = installFakeApi();
      const title = 'A street magician must expose her twin before midnight or lose the last memory of their mother.';
      const copy = (n: number, createdAt: string, status: 'active' | 'archived') =>
        ({ ...api.projects[0], id: `00000000-0000-4000-8000-0000000${status === 'active' ? 1 : 2}000${n}`, title, logline: title, status, createdAt, updatedAt: createdAt });
      api.projects.push(...created.map((at, n) => copy(n, at, 'active')), ...created.map((at, n) => copy(n, at, 'archived')),
        { ...api.projects[0], id: '00000000-0000-4000-8000-000000030000', title: 'Quiet archived', logline: 'Quiet archived', status: 'archived' });
      renderAt('/', api);
      const twinRows = async () => {
        const rows = within(await screen.findByRole('list')).getAllByRole('listitem').filter((row) => within(row).queryByText(/^created /));
        expect(rows).toHaveLength(2);
        const stamps = rows.map((row) => within(row).getByText(/^created /).textContent!.replace(/^created /, ''));
        expect(new Set(stamps).size, `visible labels ${JSON.stringify(stamps)}`).toBe(2);
        expect(stamps.map(formOf)).toEqual([quiet[zone], quiet[zone]]);
        return { rows, stamps };
      };

      const active = await twinRows();
      const activeNames = active.rows.flatMap((row, i) => {
        fireEvent.click(within(row).getByRole('button', { name: /^Archive / }));
        const actions = ['Rename', 'Archive'].map((verb) => within(row).getByRole('button', { name: `${verb} ${title} (created ${active.stamps[i]})` }).getAttribute('aria-label')!);
        return [...actions, within(row).getByRole('group').getAttribute('aria-label')!];
      });
      expect(new Set(activeNames).size, `action names ${JSON.stringify(activeNames)}`).toBe(6);
      // a unique title keeps its plain name and no created line
      expect(screen.getByRole('button', { name: 'Archive Ninety Days a Wife' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /^Archived/ }));
      const archived = await twinRows();
      const archivedNames = archived.rows.flatMap((row, i) => ['Rename', 'Restore']
        .map((verb) => within(row).getByRole('button', { name: `${verb} ${title} (created ${archived.stamps[i]})` }).getAttribute('aria-label')!));
      expect(new Set(archivedNames).size, `action names ${JSON.stringify(archivedNames)}`).toBe(4);
      expect(screen.getByRole('button', { name: 'Restore Quiet archived' })).toBeInTheDocument();
    });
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
    // The heading can render before the effect that moves focus to Undo.
    const undo = await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Undo' });
      expect(button).toHaveFocus();
      return button;
    });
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
    expect(screen.getByText(/^A project holds one episode/)).toHaveTextContent(/its series guide \(characters, places and look; also called a production bible\), script/);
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
    fireEvent.click(screen.getByRole('button', { name: /Start a new episode/ }));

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
    expect(screen.getByRole('radio', { name: /free local preview/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: '45 s' })).toBeChecked();
    fireEvent.change(screen.getByLabelText(/Logline/), { target: { value: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.' } });
    fireEvent.click(screen.getByRole('button', { name: 'revenge' }));
    expect(screen.getByRole('button', { name: 'revenge' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Start a new episode/ }));

    await waitFor(() => expect(window.location.pathname).toMatch(/^\/projects\/[^/]+\/story$/));
    expect(await screen.findByRole('link', { name: /story/, current: 'page' })).toBeInTheDocument();
    // the mode badge names the mode in plain words, not the internal 'mock'
    expect(document.querySelector('.topbar .mode')).toHaveTextContent(/^free local preview$/);
    expect(api.projects).toEqual([expect.objectContaining({ providerMode: 'mock', targetSeconds: 45, tropes: ['revenge'] })]);
  });
  it('sets the paid provider apart and switches to it only after one explicit confirm', async () => {
    const api = renderAt('/', installFakeApi({ seed: false }));
    await screen.findByRole('heading', { name: 'No projects yet' });
    const fal = screen.getByRole('radio', { name: /^paid AI \(fal\.ai\)/ });
    // the provider name is explained as paid AI generation; paid stays explicit
    expect(fal).toHaveAccessibleName(/^paid AI \(fal\.ai\) · paid\s*AI writing, frames and clips from fal\.ai, a paid service\. Spends from the \$22 plan;/);
    fireEvent.click(fal);
    expect(fal).not.toBeChecked();
    expect(screen.getByRole('radio', { name: /free local preview/ })).toBeChecked();
    const confirm = screen.getByRole('group', { name: 'Confirm paid provider' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep free local preview' }));
    expect(screen.queryByRole('group', { name: 'Confirm paid provider' })).toBeNull();
    expect(fal).not.toBeChecked();

    fireEvent.click(fal);
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm paid provider' })).getByRole('button', { name: 'Use paid AI (fal.ai)' }));
    expect(fal).toBeChecked();
    fireEvent.change(screen.getByLabelText(/Logline/), { target: { value: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.' } });
    fireEvent.click(screen.getByRole('button', { name: /Start a new episode/ }));
    await waitFor(() => expect(api.projects).toEqual([expect.objectContaining({ providerMode: 'fal' })]));
  });
});
