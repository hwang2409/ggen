// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App';
import { installFakeApi, type FakeApi } from '../support/fakeApi';

// The bench reads and writes /api/concepts on the in-memory fake server (tests/support/fakeServer.ts).
const openBench = async (api: FakeApi) => {
  window.history.replaceState(null, '', '/');
  render(<StrictMode><App /></StrictMode>);
  fireEvent.click(await screen.findByRole('button', { name: 'Compare up to 5 loglines' }));
  return api;
};
const nurse = 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.';
const driver = 'A billionaire heir poses as the new driver for the family who sent her mother to prison last winter.';
const rows = () => within(screen.getAllByRole('list')[0]).getAllByRole('listitem');

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('concept bench', () => {
  it('opens from the start screen with one useful empty-state action', async () => {
    await openBench(installFakeApi());
    expect(await screen.findByRole('heading', { name: 'Nothing on the bench yet' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add logline' }));
    expect(screen.getByRole('textbox', { name: 'Logline' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Back to projects' }));
    expect(screen.getByRole('link', { name: /Ninety Days a Wife/ })).toBeInTheDocument();
  });

  it('saves pasted loglines in one request and compares their facts side by side', async () => {
    const api = await openBench(installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Add logline' }));
    fireEvent.paste(screen.getByRole('textbox', { name: 'Logline' }), { clipboardData: { getData: () => `${nurse}\n\n${driver}\n` } });
    const editors = screen.getAllByRole('group', { name: /^New logline \d/ });
    expect(editors).toHaveLength(2);
    expect(within(editors[1]).getByRole('textbox', { name: 'Logline' })).toHaveValue(driver);
    fireEvent.change(within(editors[0]).getByRole('spinbutton', { name: /Cast/ }), { target: { value: '3' } });
    fireEvent.change(within(editors[0]).getByRole('textbox', { name: /Hook sentence/ }), { target: { value: 'Her dead husband opens his eyes.' } });
    fireEvent.click(within(editors[0]).getByRole('button', { name: 'revenge' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 loglines' }));

    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(api.writes()).toEqual(['POST /api/concepts']);
    const saved = within(screen.getByRole('listitem', { name: nurse }));
    expect(saved.getByText('revenge')).toBeInTheDocument();
    expect(saved.getByText('“Her dead husband opens his eyes.”')).toBeInTheDocument();
    expect(saved.getByText('45 s')).toBeInTheDocument();
    // the estimate is the server's number, labelled as a maximum
    const estimate = api.concepts.find((c) => c.logline === nurse)!.estimatedFirstEpisodeUsdMicros!;
    expect(saved.getByText(`up to $${(estimate / 1_000_000).toFixed(2)}`)).toBeInTheDocument();
    expect(within(screen.getByRole('listitem', { name: driver })).getByText('Add a cast count to estimate')).toBeInTheDocument();
  });

  it('keeps the bench at five rows and says what did not fit', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Add logline' }));
    fireEvent.paste(screen.getByRole('textbox', { name: 'Logline' }), { clipboardData: { getData: () => [nurse, driver, nurse, driver].join('\n') } });
    expect(screen.getAllByRole('group', { name: /^New logline \d/ })).toHaveLength(2);
    expect(screen.getByText('2 pasted lines did not fit. The bench holds 5.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add logline' })).toBeDisabled();
    expect(api.writes()).toEqual([]);
  });

  it('shows draft errors at the field and sends nothing', async () => {
    const api = await openBench(installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Add logline' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Logline' }), { target: { value: 'Rich guy marries girl.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save logline' }));
    expect(screen.getByRole('textbox', { name: 'Logline' })).toHaveAccessibleDescription(/Too short to write a hook from/);
    expect(api.writes()).toEqual([]);
  });

  it('keeps the typed loglines when the server refuses a full bench', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Add logline' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Logline' }), { target: { value: nurse } });
    // another tab filled the bench meanwhile
    api.concepts.push(...api.concepts.slice(0, 2).map((c, i) => ({ ...c, id: `00000000-0000-4000-8000-00000000d00${i}` })));
    fireEvent.click(screen.getByRole('button', { name: 'Save logline' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The loglines were not saved. The bench holds 5 active loglines. Archive one first. Your text is kept.');
    expect(screen.getByRole('textbox', { name: 'Logline' })).toHaveValue(nurse);
    // the rows the other tab added show up, so the bench matches the server
    await waitFor(() => expect(rows()).toHaveLength(5));
  });

  it('reports a committed save whose reload failed, and its retry only reloads', async () => {
    const api = await openBench(installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Add logline' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Logline' }), { target: { value: nurse } });
    api.failNext(/^GET \/api\/concepts\?status=active$/);
    fireEvent.click(screen.getByRole('button', { name: 'Save logline' }));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('The logline was saved, but the bench could not refresh.')).toBeInTheDocument();
    expect(alert).toHaveTextContent('The local server did not answer. The change is stored; reloading shows it and writes nothing.');
    // the saved text is not offered again as unsaved, so nothing invites a second POST
    expect(screen.queryByRole('textbox', { name: 'Logline' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save / })).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.writes()).toEqual(['POST /api/concepts']);
    expect(api.concepts).toHaveLength(1);
  });

  it('reports a committed archive whose reload failed as done', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [first] = api.concepts;
    api.failNext(/^GET \/api\/concepts\?status=active$/);
    fireEvent.click(screen.getByRole('button', { name: `Archive ${first.logline}` }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The concept was archived, but the bench could not refresh.');
    expect(api.writes()).toEqual([`PATCH /api/concepts/${first.id}`]);
  });

  it('keeps the typed loglines when the save does not reach the server', async () => {
    const api = await openBench(installFakeApi());
    fireEvent.click(await screen.findByRole('button', { name: 'Add logline' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Logline' }), { target: { value: nurse } });
    api.failNext(/^POST \/api\/concepts$/);
    fireEvent.click(screen.getByRole('button', { name: 'Save logline' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The loglines were not saved. The local server did not answer. Your text is kept.');
    expect(screen.getByRole('textbox', { name: 'Logline' })).toHaveValue(nurse);
    expect(api.concepts).toHaveLength(0);
  });

  it('promotes exactly one selected concept into a mock project and leaves the others active', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    const promote = screen.getByRole('button', { name: /Promote selected to mock project/ });
    expect(promote).toBeDisabled();
    const [first, second] = api.concepts;
    fireEvent.click(screen.getByRole('radio', { name: `Select ${second.logline}` }));
    fireEvent.click(promote);

    await waitFor(() => expect(window.location.pathname).toMatch(/^\/projects\/[^/]+\/story$/));
    expect(api.writes()).toEqual([`POST /api/concepts/${second.id}/promote`]);
    const project = api.projects.find((p) => p.id === second.promotedProjectId)!;
    expect(project).toEqual(expect.objectContaining({ logline: second.logline, tropes: second.tropes, targetSeconds: 60, providerMode: 'mock' }));
    expect(window.location.pathname).toBe(`/projects/${project.id}/story`);
    expect(first.status).toBe('active');
    expect(api.concepts.filter((c) => c.status === 'promoted')).toHaveLength(1);
  });

  it('says plainly when a promotion fails and shows the bench the server holds', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [first] = api.concepts;
    api.concepts[0] = { ...first, status: 'archived' }; // archived in another tab: the server refuses with 409
    fireEvent.click(screen.getByRole('radio', { name: `Select ${first.logline}` }));
    fireEvent.click(screen.getByRole('button', { name: /Promote selected to mock project/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No project was opened. The server answered 409 (only active concepts can be promoted). Nothing was charged.');
    expect(window.location.pathname).toBe('/');
    expect(api.projects).toHaveLength(1);
    // like every failed write, the bench re-reads: the concept archived elsewhere leaves the active rows
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.queryByRole('radio', { name: `Select ${first.logline}` })).not.toBeInTheDocument();
  });

  it('archives and restores a concept, one write at a time', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [first] = api.concepts;
    fireEvent.click(screen.getByRole('button', { name: `Archive ${first.logline}` }));
    // while the archive is in flight, no competing write can start
    expect(screen.getByRole('button', { name: 'Add logline' })).toBeDisabled();
    for (const other of api.concepts.slice(1)) expect(screen.getByRole('button', { name: `Archive ${other.logline}` })).toBeDisabled();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(api.concepts.find((c) => c.id === first.id)!.status).toBe('archived');

    fireEvent.click(screen.getByRole('button', { name: /Archived 1/ }));
    fireEvent.click(screen.getByRole('button', { name: `Restore ${first.logline}` }));
    await waitFor(() => expect(api.concepts[0].status).toBe('active'));
    expect(await screen.findByText(/No archived concepts/)).toBeInTheDocument();
  });

  it('says plainly when a restore would overfill the bench and changes nothing', async () => {
    const api = await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [first] = api.concepts;
    fireEvent.click(screen.getByRole('button', { name: `Archive ${first.logline}` }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    // another tab filled the bench meanwhile
    api.concepts.push(...[0, 1, 2].map((i) => ({ ...api.concepts[1], id: `00000000-0000-4000-8000-00000000d00${i}` })));
    fireEvent.click(screen.getByRole('button', { name: /Archived 1/ }));
    fireEvent.click(screen.getByRole('button', { name: `Restore ${first.logline}` }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Restore did not go through. The bench holds 5 active loglines. Archive one first. Nothing changed.');
    expect(api.concepts[0].status).toBe('archived');
  });

  it('has no generate or variant action anywhere on the bench', async () => {
    await openBench(installFakeApi({ concepts: true }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Add logline' }));
    for (const button of screen.getAllByRole('button')) expect(button).not.toHaveAccessibleName(/generat|variant/i);
  });
});
