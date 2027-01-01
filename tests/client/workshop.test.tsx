// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { jobKind } from '../support/fakeServer';
import { ninetyDaysId } from '../support/ninetyDays';
import { shotId } from '../support/ninetyDaysProduction';

// Each test gets a fresh app module and a fresh fake server, so nothing carries over between tests.
// The fake server stands in for /api, generation jobs included: each job poll moves it one step (queued, running, done).
const renderAt = async (path: string, api = installFakeApi()) => {
  window.history.replaceState(null, '', path.replace('/projects/ninety-days/', `/projects/${ninetyDaysId}/`));
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  return api;
};
// fake timers (below) run the 1 s job polls at once, and Testing Library advances them (it reads `jest` to find them),
// so this budget is fake time: 200 checks 50 ms apart, the same under any CI load
const slow = { timeout: 10_000 };
/** Accessible name of a button with its estimate inside the label ("Regenerate" + "up to $0.01"). */
const priced = (label: string, estimate: string) => new RegExp(`^${label.replace(/[&]/g, '\\$&')}\\s*${estimate.replace('$', '\\$').replace('.', '\\.')}$`);
const fal = 'up to $0.01'; // the fake prices one fal call at falCallUsdMicros
// a free local preview action shows its price in plain words, never the internal 'mock'
const mock = '$0 · free';
/** The toolbar line under the document title: "v3 · draft". */
const toolbarState = (text: string) => screen.findByText(text, { selector: 'h1 + span' }, slow);
const doc = () => screen.findByRole('article', {}, slow);
/** The running-job banner under the toolbar, found by its marker text. */
const jobBanner = async (marker: string) => (await screen.findByText(marker, {}, slow)).closest('[role="status"]') as HTMLElement;
const versions = (rail: string) => within(screen.getByRole('navigation', { name: 'Story outline' })).getByRole('heading', { name: `${rail} versions` }).parentElement!;
/** The impact confirmation, found by its sentence (jsdom keeps a native <dialog> out of the accessibility tree). */
const impactSheet = async () => (await screen.findByText(/^This approval will make/, {}, slow)).closest('dialog')!;


beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('story workshop', () => {
  it('offers a compact document control and keeps continuity in a sheet trigger', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    const picker = screen.getByRole('combobox', { name: 'Document' });
    expect(picker).toHaveValue('script');
    fireEvent.change(picker, { target: { value: 'shot_list' } });
    expect(await doc()).toHaveAccessibleName('Shot list v1');
    expect(screen.getByRole('button', { name: 'Continuity' })).toBeInTheDocument();
  });

  it('shows a loading state, then opens the first document waiting for approval with hook and cliffhanger tagged', async () => {
    vi.useRealTimers(); // fake time flushes the load in one step; real time lets the DOM observer see the loading paint
    await renderAt('/projects/ninety-days/story');
    expect(await screen.findByText('Loading the story…')).toHaveAttribute('role', 'status');
    const script = await doc();
    expect(script).toHaveAccessibleName('Episode script v2');
    expect(within(within(script).getByRole('region', { name: 'Hook' })).getByText('hook')).toHaveClass('tag');
    expect(within(within(script).getByRole('region', { name: 'Cliffhanger' })).getByText('cliffhanger')).toHaveClass('tag', 'fill');
    const outline = screen.getByRole('navigation', { name: 'Story outline' });
    expect(within(outline).getByRole('button', { name: /Shots/ })).toHaveTextContent('v1 stale');
    // no version above the shot list was approved after it was written, so the rail names no cause it cannot know
    expect(within(outline).getByText('source changed', { exact: true })).toBeInTheDocument();
  });

  it('saves edits as a new version that survives leaving the screen, and keeps the old version', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 02 action' }), { target: { value: 'She signs without reading.' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
    expect(screen.getByText(/v2 · draft · unsaved edits/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save v3' }));
    expect(await toolbarState('v3 · draft')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: /cast/ }));
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(screen.getByRole('link', { name: /story/ }));
    expect(await screen.findByRole('textbox', { name: 'Beat 02 action' }, slow)).toHaveValue('She signs without reading.');
    expect(within(versions('Episode')).getByRole('button', { name: /v2 · draft/ })).toBeInTheDocument();
    expect(within(versions('Episode')).getByRole('button', { name: /v3 · draft/ })).toBeInTheDocument();
    // stored on the server as a new version; the shot list made from v1 stays stale
    expect(api.documents.filter((d) => d.kind === 'script').map((d) => `v${d.version} ${d.status}`)).toEqual(['v1 approved', 'v2 draft', 'v3 draft']);
    expect(api.documents.find((d) => d.kind === 'shot_list')?.status).toBe('stale');
  });

  it('compares an old version and restores it as a new version without deleting history', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    const episodeVersions = versions('Episode');
    fireEvent.click(within(episodeVersions).getByRole('button', { name: /v1 · approved/ }));
    const panel = await screen.findByRole('region', { name: 'Version v1' }, slow);
    expect(panel).toHaveTextContent(/approved · from series guide v3 · \d\d:\d\d/);
    const before = api.requests.length;
    fireEvent.click(within(panel).getByRole('button', { name: 'Compare with latest' }));
    const changes = within(panel).getByRole('list', { name: 'Changes from v1 to v2' });
    expect(within(changes).getAllByRole('heading').map((h) => h.textContent)).toEqual(['Beat 03']);
    expect(changes).toHaveTextContent('Girls like her never do, darling');
    // each column names its version, status, source and time once, above the rows; a cell keeps only the short name
    expect(within(panel).getAllByText(/^v1 · approved · from series guide v3 · \d\d:\d\d$/)).toHaveLength(1);
    expect(within(panel).getAllByText(/^v2 latest · draft · from series guide v\d · \d\d:\d\d$/)).toHaveLength(1);
    expect(changes, 'no cell repeats the version line').not.toHaveTextContent('from series guide');
    expect(within(changes).getByText('v2 latest')).toBeInTheDocument();
    expect(within(panel).getByText(/^\d+ unchanged fields$/)).toBeInTheDocument();
    expect(api.writes(before)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Restore this version' }));
    expect(await toolbarState('v3 · draft')).toBeInTheDocument();
    expect(within(versions('Episode')).getByRole('button', { name: /v1 · approved/ })).toHaveFocus();
    expect(within(versions('Episode')).getByRole('button', { name: /v3 · draft/ })).toBeInTheDocument();
    expect(api.documents.filter((d) => d.kind === 'script').map((d) => d.version)).toEqual([1, 2, 3]);

    // v3 is a copy of v1, so comparing them says so plainly
    fireEvent.click(within(versions('Episode')).getByRole('button', { name: /v1 · approved/ }));
    fireEvent.click(within(await screen.findByRole('region', { name: 'Version v1' }, slow)).getByRole('button', { name: 'Compare with latest' }));
    expect(screen.getByText('No changes: v1 and v3 have the same content.')).toBeInTheDocument();
  });

  it('below 1280 px picks old versions from the toolbar and returns focus there after a restore', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 1279px)', addEventListener: () => {}, removeEventListener: () => {} }));
    await renderAt('/projects/ninety-days/story');
    await doc();
    const picker = screen.getByRole('combobox', { name: 'Episode script version' });
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['v2 · draft · latest', 'v1 · approved']);
    fireEvent.change(picker, { target: { value: '1' } });
    fireEvent.click(within(await screen.findByRole('region', { name: 'Version v1' }, slow)).getByRole('button', { name: 'Compare with latest' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore this version' }));
    expect(await toolbarState('v3 · draft')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Episode script version' })).toHaveFocus();
  });

  it('refuses to approve with an invalid field and focuses it with a fix', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    const line = screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' });
    expect(line).toHaveAttribute('aria-invalid', 'true');
    expect(line).toHaveFocus();
    expect(line).toHaveAccessibleDescription(/This line is 105 characters. Keep it under 84/);
    expect(screen.getByText(/1 field needs fixing/)).toBeInTheDocument();

    fireEvent.change(line, { target: { value: 'She won’t last a week.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    expect(await toolbarState('v3 · approved')).toBeInTheDocument();
  });

  it('shows the regenerate estimate before anything is queued, and asks before dropping unsaved edits', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    expect(await screen.findByRole('button', { name: priced('Regenerate', fal) })).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Premise' }), { target: { value: 'A pastry chef marries for money.' } });
    fireEvent.click(screen.getByRole('button', { name: priced('Regenerate', fal) }));

    const confirm = screen.getByRole('alert');
    expect(confirm).toHaveTextContent('Regenerating replaces your unsaved edits.');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox', { name: 'Premise' })).toHaveValue('A pastry chef marries for money.');
    expect(screen.queryByRole('button', { name: /v4 ·/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: priced('Regenerate', fal) }));
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: priced('Discard and regenerate', fal) }));
    const running = await jobBanner('Writing series guide v4');
    expect(running).toHaveTextContent(/Writing series guide v4\s*(queued|generating) · 0:00 elapsed · up to \$0\.01$/);
    // the job's own status from GET /api/jobs/:id, never a made-up percent or a reservation the server did not report
    await waitFor(() => expect(running).toHaveTextContent(/Writing series guide v4\s*generating · 0:0\d elapsed · up to \$0\.01$/), slow);
    expect(running).not.toHaveTextContent(/reserved|%/);
    expect(await toolbarState('v4 · draft')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Premise' })).not.toHaveValue('A pastry chef marries for money.');
    // a draft changes nothing downstream; the server marks the script stale only when a new bible is approved
    expect(within(screen.getByRole('navigation', { name: 'Story outline' })).getByRole('button', { name: /Episode/ })).toHaveTextContent('v2 draft');
  });

  it('keeps stale output visible and says why, with rewrite blocked until its source is approved', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    expect(await doc()).toHaveAccessibleName('Shot list v1');
    expect(screen.getByRole('textbox', { name: 'Shot 01 action' })).toHaveValue('Mara pipes sugar roses, flour to the wrists.');
    expect(screen.getByText(/Source changed\./).parentElement).toHaveTextContent('The episode script changed after this version was written. v1 stays as it is; nothing regenerates on its own. Approve episode script v2 to rewrite from it.');
    expect(screen.getByRole('button', { name: /^Rewrite from v2/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Keep v1 and approve' })).toBeEnabled();
  });

  it('adds and removes bible props, validates the description, and saves the prop fields', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add prop' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Prop 1 name' }), { target: { value: 'Watch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v4' }));
    const description = screen.getByRole('textbox', { name: 'Prop 1 description' });
    expect(description).toHaveFocus();
    expect(description).toHaveAccessibleDescription(/The prop description is empty/);
    fireEvent.change(description, { target: { value: 'Cream dial on a steel case.' } });
    const appearance = screen.getByRole('textbox', { name: 'Prop 1 neutral appearance' });
    expect(appearance).toHaveValue('');
    fireEvent.change(appearance, { target: { value: 'Cream dial, steel case, stopped hands.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add prop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove prop 2' }));
    expect(screen.queryByRole('textbox', { name: 'Prop 2 name' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save v4' }));
    expect(await toolbarState('v4 · draft')).toBeInTheDocument();
    expect(api.documents.find((d) => d.kind === 'bible' && d.version === 4)?.content).toMatchObject({
      props: [{ name: 'Watch', slug: 'prop-1', description: 'Cream dial on a steel case.', neutralAppearance: 'Cream dial, steel case, stopped hands.' }],
    });
    expect(screen.getByRole('textbox', { name: 'Prop 1 neutral appearance' })).toHaveValue('Cream dial, steel case, stopped hands.');
    // the slug is an internal id: generated on add, never shown as a field
    expect(screen.queryByRole('textbox', { name: /slug/i })).not.toBeInTheDocument();
  }, 20_000);

  it('shows and edits the one line the viewer reads, even when it lives in the shot dialogue', async () => {
    const api = installFakeApi();
    const list = api.documents.find((d) => d.kind === 'shot_list');
    if (list?.kind !== 'shot_list') throw new Error('Missing shot list');
    const line = 'Mara: I never sign anything twice, Julian. Not for you, not for the debt, not ever.';
    Object.assign(list.content.shots[2], { subtitle: undefined, dialogue: line });
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    await doc();
    const shot = within(screen.getByRole('group', { name: 'Shot 03' }));
    const field = shot.getAllByRole('textbox').find((box) => (box as HTMLTextAreaElement).value === line);
    expect(field, 'the burned-in dialogue is shown in the shot editor').toBeDefined();
    expect(shot.getByText(`${line.length} / 84`)).toBeInTheDocument();

    fireEvent.change(field!, { target: { value: `${line} Never.` } });
    expect(shot.getByText(`${line.length + 7} / 84`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(field).toHaveAccessibleDescription(`This line is ${line.length + 7} characters. Keep it under 84 so it fits two lines at 720 px.`);
    fireEvent.change(field!, { target: { value: 'Mara: Not twice.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(await toolbarState('v2 · draft')).toBeInTheDocument();
    const saved = api.documents.find((d) => d.kind === 'shot_list' && d.version === 2);
    if (saved?.kind !== 'shot_list') throw new Error('Missing saved shot list');
    expect(saved.content.shots[2]).toMatchObject({ dialogue: 'Mara: Not twice.' });
    expect(saved.content.shots[2].subtitle).toBeUndefined();
  });

  it('toggles a prop per shot and saves only the selected tags', async () => {
    const api = installFakeApi();
    const bible = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved');
    if (bible?.kind !== 'bible') throw new Error('Missing approved bible');
    bible.content.props = [{ name: 'Watch', slug: 'watch', description: 'Cream dial on a steel case.' }];
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    const toggle = (name: string) => within(screen.getByRole('group', { name })).getByRole('button', { name: `${name}: Watch prop` });
    expect(within(screen.getByRole('group', { name: 'Shot 01' })).getByRole('group', { name: 'Props in frame' })).toBeInTheDocument();
    const first = toggle('Shot 01');
    expect(first).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle('Shot 02'));
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(await toolbarState('v2 · draft')).toBeInTheDocument();
    const saved = api.documents.find((d) => d.kind === 'shot_list' && d.version === 2);
    if (saved?.kind !== 'shot_list') throw new Error('Missing saved shot list');
    expect(saved.content.shots.map((shot) => shot.propSlugs)).toEqual(saved.content.shots.map((_, i) => i === 1 ? ['watch'] : []));
  });

  it('shows the before and after for a changing prop and saves edits to both', async () => {
    const api = installFakeApi();
    const bible = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved');
    const list = api.documents.find((d) => d.kind === 'shot_list');
    if (bible?.kind !== 'bible' || list?.kind !== 'shot_list') throw new Error('Missing story documents');
    bible.content.props = [{ slug: 'lamp', name: 'Lamp', description: 'A brass lantern.' }];
    Object.assign(list.content.shots[0], { propSlugs: ['lamp'], propStates: [{ slug: 'lamp', state: 'off', endState: 'on' }] });
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    const row = within(screen.getByRole('group', { name: 'Shot 01' }));
    const before = row.getByRole('textbox', { name: 'Shot 01: Lamp state' });
    const after = row.getByRole('textbox', { name: 'Shot 01: Lamp end state' });
    expect(before).toHaveValue('off');
    expect(after).toHaveValue('on');
    fireEvent.change(before, { target: { value: '' } });
    expect(row.getByRole('textbox', { name: 'Shot 01: Lamp end state' })).toHaveValue('on');
    const requestCount = api.requests.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(before).toHaveAccessibleDescription('Write the before state, or clear after.');
    expect(before).toHaveFocus();
    expect(api.requests).toHaveLength(requestCount);
    fireEvent.change(after, { target: { value: '' } });
    expect(row.queryByRole('textbox', { name: 'Shot 01: Lamp end state' })).not.toBeInTheDocument();
    fireEvent.change(before, { target: { value: 'unlit' } });
    fireEvent.change(row.getByRole('textbox', { name: 'Shot 01: Lamp end state' }), { target: { value: 'on' } });
    const toggle = row.getByRole('button', { name: 'Shot 01: Lamp prop' });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(row.getByRole('textbox', { name: 'Shot 01: Lamp state' })).toHaveValue('');
    expect(row.queryByRole('textbox', { name: 'Shot 01: Lamp end state' })).not.toBeInTheDocument();
    fireEvent.change(row.getByRole('textbox', { name: 'Shot 01: Lamp state' }), { target: { value: 'unlit' } });
    fireEvent.change(row.getByRole('textbox', { name: 'Shot 01: Lamp end state' }), { target: { value: 'glowing amber' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(await toolbarState('v2 · draft')).toBeInTheDocument();
    const saved = api.documents.find((d) => d.kind === 'shot_list' && d.version === 2);
    if (saved?.kind !== 'shot_list') throw new Error('Missing saved shot list');
    expect(saved.content.shots[0].propStates).toEqual([{ slug: 'lamp', state: 'unlit', endState: 'glowing amber' }]);
  });

  it('points a too-long or fractional clip at its duration field', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    await doc();
    const duration = screen.getByRole('spinbutton', { name: 'Shot 01 duration in seconds' });
    fireEvent.change(duration, { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(duration).toHaveFocus();
    expect(duration).toHaveAccessibleDescription('Clips are 2–5 s in v0. Split the beat into two shots or shorten it.');
    fireEvent.change(duration, { target: { value: '3.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(duration).toHaveAccessibleDescription('Clips are whole seconds in v0. Round it to 2, 3, 4, or 5 s.');
  });

  it('shows a load error with one recovery action', async () => {
    const api = installFakeApi();
    api.failNext(/GET .*\/documents\?episode=1$/);
    await renderAt('/projects/ninety-days/story', api);
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('The story did not load.');
    expect(alert).toHaveTextContent('Nothing was charged');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await doc()).toHaveAccessibleName('Episode script v2');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a failed job with what it may have cost, a priced retry, and the current version kept', async () => {
    const api = installFakeApi();
    api.failNextJob('The provider timed out after 60 s');
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    fireEvent.click(screen.getByRole('button', { name: priced('Regenerate', fal) }));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('The series guide was not written.');
    expect(alert).toHaveTextContent('The provider timed out after 60 s. It may have been charged up to $0.01; the ledger settles it. v3 is unchanged.');
    expect(await doc()).toHaveAccessibleName('Series guide v3');
    expect(within(await doc()).getByRole('heading', { level: 2, name: 'Series guide' })).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: priced('Try again', fal) }));
    expect(await toolbarState('v4 · draft')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.writes().filter((r) => r.endsWith('/generate'))).toHaveLength(2);
  });

  it('says nothing was charged when the job was never queued', async () => {
    const api = installFakeApi();
    api.failNext(/^POST .*\/generate$/);
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    fireEvent.click(screen.getByRole('button', { name: priced('Regenerate', fal) }));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('The local server did not answer. Nothing was charged. v3 is unchanged.');
    expect(api.jobs).toHaveLength(0);
  });

  it.each([
    ['a blockedReason', (api: ReturnType<typeof installFakeApi>) => { api.blockedReason = 'fal provider not available'; }, 'fal provider not available'],
    ['a call past the spend cap', (api: ReturnType<typeof installFakeApi>) => { api.capReached = true; }, `up to $0.01 would pass the spend cap`],
  ])('turns paid writing off for %s, with the server\'s reason and no bypass', async (_, setUp, reason) => {
    const api = installFakeApi();
    setUp(api);
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    await doc();
    expect(screen.getByRole('button', { name: /Regenerate/ })).toBeDisabled();
    expect(screen.getByText(`The server will not queue this: ${reason}.`)).toBeInTheDocument();
    // saving and approving cost nothing and stay open; no other control queues a job
    expect(screen.queryAllByRole('button').filter((b) => /regenerate|write|try again/i.test(b.textContent ?? '') && !b.hasAttribute('disabled'))).toEqual([]);
    expect(api.writes()).toEqual([]);
  });

  it('picks a queued pipeline bible job up after reload and follows it without queuing another', async () => {
    const api = installFakeApi();
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    const job = api.queueJob('bible', ['bible'], startedAt);
    Object.assign(job, { type: 'pipeline', input: { action: 'bible', intent: 'default', itemIds: [] } });
    await renderAt('/projects/ninety-days/story', api);
    const running = await jobBanner('Writing series guide v4');
    expect(running).toHaveTextContent(/Writing series guide v4\s*(queued|generating) · 1:0\d elapsed · up to \$0\.01$/);
    expect(screen.getByRole('button', { name: /^Regenerate/ })).toBeDisabled();
    await waitFor(() => expect(api.requests).toContain(`GET /api/jobs/${job.id}`), slow);
    expect(api.writes()).toEqual([]);
  });

  const resumedDocumentJob = (kind: 'bible' | 'script' | 'shot_list', linksVisibleDocument: boolean) => {
    const api = installFakeApi();
    const previous = api.documents.filter((document) => document.kind === kind).sort((a, b) => b.version - a.version)[0];
    const startedAt = new Date(Date.now() - 1_000).toISOString();
    const job = api.queueJob(kind, [kind], startedAt);
    const document = {
      ...previous,
      id: `00000000-0000-4000-8000-0000000000${kind === 'bible' ? '01' : kind === 'script' ? '02' : '03'}`,
      version: previous.version + 1,
      status: 'draft' as const,
      createdAt: new Date(Date.now()).toISOString(),
      updatedAt: new Date(Date.now()).toISOString(),
    };
    api.documents.push(document);
    Object.assign(job, {
      type: 'pipeline',
      input: { action: kind === 'shot_list' ? 'shot-list' : kind, intent: 'default', itemIds: [] },
      result: { items: { [`document:${kind}:initial`]: { documentId: linksVisibleDocument ? document.id : '00000000-0000-4000-8000-000000000099' } } },
    });
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      if (input !== `/api/jobs/${job.id}`) return fetch(input, init);
      api.requests.push(`GET ${input}`);
      return Promise.resolve(new Response(JSON.stringify(job), { headers: { 'content-type': 'application/json' } }));
    });
    return { api, job };
  };

  it.each([
    ['bible', 'series guide'],
    ['script', 'episode script'],
    ['shot_list', 'shot list'],
  ] as const)('keeps a resumed %s job visible when an unrelated same-kind draft was created after it started', async (kind, noun) => {
    const { api, job } = resumedDocumentJob(kind, false);

    await renderAt('/projects/ninety-days/story', api);
    await waitFor(() => expect(api.requests).toContain(`GET /api/jobs/${job.id}`), slow);

    expect(screen.getByRole('button', { name: `Approve ${noun}` })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Writing ${noun}`))).toBeInTheDocument();
  });

  it.each([
    ['bible', 'series guide'],
    ['script', 'episode script'],
    ['shot_list', 'shot list'],
  ] as const)('hides a resumed %s job when its exact result document arrives', async (kind, noun) => {
    const { api, job } = resumedDocumentJob(kind, true);

    await renderAt('/projects/ninety-days/story', api);
    await waitFor(() => expect(api.requests).toContain(`GET /api/jobs/${job.id}`), slow);

    expect(screen.getByRole('button', { name: `Approve ${noun}` })).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`Writing ${noun}`))).not.toBeInTheDocument();
  });

  it('picks a running pipeline character-reference job up after reload and resumes polling', async () => {
    const api = installFakeApi();
    const character = api.characters[0];
    const job = api.holdJob(api.queueJob('character_ref', [character.id]));
    Object.assign(job, {
      type: 'pipeline', status: 'running', phase: 'generating',
      input: { action: 'character-references', intent: 'default', itemIds: [character.id] },
    });
    await renderAt('/projects/ninety-days/cast', api);
    const card = await screen.findByRole('article', { name: character.name }, slow);
    // the card renders on the first ready paint; the resume effect marks it running one render later
    expect(await within(card).findByRole('status', {}, slow)).toHaveTextContent(/generating v\d+generating · 0:0\d elapsed/);
    await waitFor(() => expect(api.requests).toContain(`GET /api/jobs/${job.id}`), slow);
    expect(api.writes()).toEqual([]);
  });

  it('asks before leaving with unsaved edits, and cancel keeps them', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 02 action' }), { target: { value: 'She signs without reading.' } });
    fireEvent.click(screen.getByRole('link', { name: /cast/ }));
    expect(confirm).toHaveBeenCalledWith('Leave without saving your edits to the episode script v2? They are not stored anywhere yet.');
    expect(screen.getByRole('textbox', { name: 'Beat 02 action' })).toHaveValue('She signs without reading.');
    expect(window.location.pathname).toBe(`/projects/${ninetyDaysId}/story`);
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('link', { name: /cast/ }));
    expect(await screen.findByRole('heading', { name: 'Cast references' }, slow)).toBeInTheDocument();
  });

  it('asks before browser back/forward with unsaved edits, and cancel keeps the route and the edit', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const story = `/projects/${ninetyDaysId}/story`;
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 02 action' }), { target: { value: 'She signs without reading.' } });
    // what the back button does: the URL moves first, then popstate fires
    window.history.pushState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(confirm).toHaveBeenCalledWith('Leave without saving your edits to the episode script v2? They are not stored anywhere yet.');
    expect(window.location.pathname).toBe(story);
    expect(screen.getByRole('textbox', { name: 'Beat 02 action' })).toHaveValue('She signs without reading.');

    confirm.mockReturnValue(true);
    window.history.pushState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(await screen.findByRole('link', { name: /Ninety Days a Wife/ }, slow)).toBeInTheDocument();
  });

  it('leaves without asking the moment a save lands', async () => {
    vi.useRealTimers(); // the passive-effect gap only exists when React schedules its own work
    await renderAt('/projects/ninety-days/story');
    await doc();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v3' }));
    // click in the same task the saved state reaches the DOM, as a fast user could
    let observer: MutationObserver | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        deadline = setTimeout(() => reject(new Error('the saved state "v3 · draft" never reached the toolbar within 10 s')), 10_000);
        observer = new MutationObserver(() => {
          if (document.querySelector('h1 + span')?.textContent !== 'v3 · draft') return;
          fireEvent.click(screen.getByRole('link', { name: /cast/ }));
          resolve();
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      });
    } finally {
      observer?.disconnect();
      clearTimeout(deadline);
    }
    expect(confirm).not.toHaveBeenCalled();
    expect(await screen.findByRole('heading', { name: 'Cast references' }, slow)).toBeInTheDocument();
  }, 20_000);

  it('saves with one server write; stale marking is left to the server', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Premise' }), { target: { value: 'A pastry chef marries for money.' } });
    const before = api.requests.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save v4' }));
    expect(await toolbarState('v4 · draft')).toBeInTheDocument();
    expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`]);
  });

  it('says a saved-but-unapproved version was stored, and its retry approves without saving again', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
    api.failNext(/\/status$/);
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('Saved as v3, but not approved.');
    expect(alert).not.toHaveTextContent(/not saved/);
    expect(await toolbarState('v3 · draft')).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Approve v3' }));
    expect(await toolbarState('v3 · approved')).toBeInTheDocument();
    expect(api.documents.filter((d) => d.kind === 'script').map((d) => `v${d.version} ${d.status}`)).toEqual(['v1 draft', 'v2 draft', 'v3 approved']);
  });
});

// these render and edit the whole shot list; under a full parallel suite they take several seconds
describe('story structure edits', { timeout: 20_000 }, () => {
  const groups = (name: RegExp) => screen.getAllByRole('group', { name }).map((g) => g.getAttribute('aria-label'));
  const openShots = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    expect(await doc()).toHaveAccessibleName('Shot list v1');
  };

  it('removes a shot and numbers the rest by position, marks none of them edited, says what the length rules need, and names the retired shot before approving', async () => {
    const api = await renderAt('/projects/ninety-days/story', installFakeApi({ production: 'board' }));
    await doc();
    await openShots();
    const total = (await doc()).querySelectorAll('[id$="-durationSeconds"]').length;
    expect(total).toBe(10);
    const fourth = (screen.getByRole('textbox', { name: 'Shot 04 action' }) as HTMLTextAreaElement).value;
    fireEvent.click(screen.getByRole('button', { name: 'Remove shot 03' }));
    expect(groups(/^Shot \d\d$/), 'the numbers are positions, with no gap')
      .toEqual(['Shot 01', 'Shot 02', 'Shot 03', 'Shot 04', 'Shot 05', 'Shot 06', 'Shot 07', 'Shot 08', 'Shot 09']);
    expect(screen.getByRole('textbox', { name: 'Shot 03 action' })).toHaveValue(fourth);
    expect(screen.getByRole('textbox', { name: 'Shot 03 action' })).toHaveFocus();
    expect(within(await doc()).queryAllByText('edited'), 'a shot that only moved up is not edited').toEqual([]);
    expect(screen.getByRole('list', { name: 'Shot list length' })).toHaveTextContent(/^\d+ s under the 45 s target\. Lengthen a shot or add one to match it\.$/);

    const before = api.requests.length;
    fireEvent.click(screen.getByRole('button', { name: 'Approve shot list' }));
    const sheet = (await screen.findByText(/^This approval will/, {}, slow)).closest('dialog')!;
    expect(sheet, 'the sheet names the shot that leaves').toHaveTextContent(/take shot 03 out of the episode \(kept in history\)/);
    fireEvent.click(within(sheet).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText(/^This approval will/)).not.toBeInTheDocument());
    expect(api.writes(before)).toEqual([]);
  });

  it('adds a shot after another: it takes the next number, the shots after it move up one, and only its action must be written before saving', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    await openShots();
    const sixth = (screen.getByRole('textbox', { name: 'Shot 06 action' }) as HTMLTextAreaElement).value;
    fireEvent.click(screen.getByRole('button', { name: 'Add a shot after shot 05' }));
    expect(groups(/^Shot \d\d$/)).toEqual(['Shot 01', 'Shot 02', 'Shot 03', 'Shot 04', 'Shot 05', 'Shot 06', 'Shot 07', 'Shot 08', 'Shot 09', 'Shot 10', 'Shot 11']);
    expect(screen.getByRole('textbox', { name: 'Shot 06 action' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Shot 06 action' })).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Shot 07 action' })).toHaveValue(sixth);

    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(screen.getByRole('textbox', { name: 'Shot 06 action' }), 'an empty new shot cannot be saved').toHaveFocus();
    expect(api.documents.filter((d) => d.kind === 'shot_list')).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Shot 06 action' }), 'the empty action says what to write').toHaveAttribute('placeholder', 'Describe what happens in this shot');
    expect(within(await doc()).getAllByText('edited'), 'only the new shot is marked; the shots after it only moved').toHaveLength(1);
    const side = (name: string) => screen.getByRole('group', { name }).querySelector('.row-side')!;
    expect(side('Shot 06').firstElementChild, 'the new shot\'s actions sit on its first line, where every row has them, above its mark').toHaveAccessibleName('Add a shot after shot 06');
    expect(side('Shot 05').firstElementChild).toHaveAccessibleName('Add a shot after shot 05');
    fireEvent.change(screen.getByRole('textbox', { name: 'Shot 06 action' }), { target: { value: 'Mara pockets the pen.' } });
    // the user never opens the prompts: the image prompt follows the action, the motion prompt is the writer's default
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(await toolbarState('v2 · draft')).toBeInTheDocument();
    const saved = api.documents.find((d) => d.kind === 'shot_list' && d.version === 2) as Extract<typeof api.documents[number], { kind: 'shot_list' }>;
    expect(saved.content.shots.map((shot) => shot.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(saved.content.shots[5]).toMatchObject({ action: 'Mara pockets the pen.', imagePrompt: 'Mara pockets the pen.', motionPrompt: 'subtle push-in, restrained movement, preserve identity and composition', continuityNotes: 'Continues from the previous shot.', durationSeconds: 4 });
    // a typical length (the list's median), so one normal line is readable; a number in the note would go wrong on a renumber
    expect(saved.content.shots[6].action).toBe(sixth);
  });

  it('keeps the shot list at its fewest shots and says why', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    await openShots();
    for (const n of ['10', '09', '08', '07']) fireEvent.click(screen.getByRole('button', { name: `Remove shot ${n}` }));
    expect(groups(/^Shot \d\d$/)).toHaveLength(6);
    for (const n of ['01', '02', '03', '04', '05', '06']) expect(screen.getByRole('button', { name: `Remove shot ${n}` })).toBeDisabled();
    expect(screen.getByRole('list', { name: 'Shot list length' })).toHaveTextContent('6 shots is the fewest a shot list can have. Add a shot before you remove another.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a shot after shot 06' }));
    expect(screen.getByRole('button', { name: 'Remove shot 01' })).toBeEnabled();
  });

  it('removes and adds beats in the episode script', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    const fourth = (screen.getByRole('textbox', { name: 'Beat 04 action' }) as HTMLTextAreaElement).value;
    const beats = (await doc()).querySelectorAll('[id^="doc-beats-"][id$="-visual"]').length;
    fireEvent.click(screen.getByRole('button', { name: 'Remove beat 03' }));
    expect(screen.getByRole('textbox', { name: 'Beat 03 action' })).toHaveValue(fourth);
    expect(screen.getByRole('textbox', { name: 'Beat 03 action' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Add a beat after beat 01' }));
    expect(screen.getByRole('textbox', { name: 'Beat 02 action' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Beat 02 action' })).toHaveFocus();
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 02 action' }), { target: { value: 'She reads the clause twice.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v3' }));
    expect(await toolbarState('v3 · draft')).toBeInTheDocument();
    const saved = api.documents.find((d) => d.kind === 'script' && d.version === 3) as Extract<typeof api.documents[number], { kind: 'script' }>;
    expect(saved.content.beats).toHaveLength(beats);
    expect(saved.content.beats[1].visual).toBe('She reads the clause twice.');
    expect(saved.content.beats[3].visual).toBe(fourth);
  });

  it('shows an old version as text with no edit controls until it is restored', async () => {
    await renderAt('/projects/ninety-days/story');
    await doc();
    fireEvent.click(within(versions('Episode')).getByRole('button', { name: /v1 · approved/ }));
    await screen.findByRole('region', { name: 'Version v1' }, slow);
    const old = await doc();
    expect(within(old).queryByRole('button', { name: /^(Remove|Add a) beat/ })).toBeNull();
    expect(within(old).getByRole('textbox', { name: 'Beat 01 action' })).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    fireEvent.click(within(versions('Guide')).getByRole('button', { name: /^v1 ·/ }));
    await screen.findByRole('region', { name: 'Version v1' }, slow);
    expect(within(await doc()).queryByRole('button', { name: /^(Add prop|Remove prop)/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restore this version' }));
    expect(await toolbarState('v4 · draft')).toBeInTheDocument();
    expect(within(await doc()).getByRole('button', { name: 'Add prop' })).toBeEnabled();
    expect(within(await doc()).getByRole('textbox', { name: 'Premise' })).not.toHaveAttribute('readonly');
  });

  it('keeps an old approval in the history and names the approval that made a document stale, with one rewrite action', async () => {
    const api = installFakeApi();
    const kindOf = (kind: string, version: number) => api.documents.find((d) => d.kind === kind && d.version === version)!;
    const shotList = kindOf('shot_list', 1);
    const guideApprovedAt = new Date(Date.parse(shotList.createdAt) + 60 * 60_000).toISOString();
    const v3ApprovedAt = kindOf('bible', 3).approvedAt!;
    // the server's rules after guide v4 is approved: v3 goes back to draft, every script and shot list goes stale
    kindOf('bible', 3).status = 'draft';
    api.documents.push({ ...kindOf('bible', 3), id: '00000000-0000-4000-8000-0000000000f4', version: 4, status: 'approved', approvedAt: guideApprovedAt, createdAt: guideApprovedAt, updatedAt: guideApprovedAt });
    for (const d of api.documents) if (d.kind !== 'bible') d.status = 'stale';
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    expect(within(versions('Guide')).getByRole('button', { name: /^v3 · approved, replaced by v4/ }), 'v3 keeps its own approval time')
      .toHaveTextContent(`v3 · approved, replaced by v4${clock(v3ApprovedAt)}`);
    const outline = screen.getByRole('navigation', { name: 'Story outline' });
    expect(within(outline).getAllByText('source changed — guide v4 approved')).toHaveLength(2);

    await openShots();
    expect(screen.getByText(/Source changed\./).parentElement).toHaveTextContent(/^Source changed\. Series guide v4 was approved after this version was written\./);
    expect(screen.getByRole('button', { name: /^Rewrite from v2/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Regenerate/ }), 'one regenerate action, in the stale banner').toBeNull();
  });
});

describe('after a guide change', () => {
  /** The server's state once a new guide is approved: every script and shot list is stale. */
  const guideChanged = (api: FakeApi) => { for (const d of api.documents) if (d.kind !== 'bible') d.status = 'stale'; return api; };
  const jobsOf = (api: FakeApi, kind: string) => api.jobs.filter((j) => jobKind(j) === kind);
  const chain = () => screen.findByRole('button', { name: /^Rewrite script and shots from guide v3/ }, slow);

  it('rewrites the script and the shot list in one click in the free preview', async () => {
    const api = guideChanged(installFakeApi());
    api.projects[0] = { ...api.projects[0], providerMode: 'mock' };
    await renderAt('/projects/ninety-days/story', api);
    const button = await chain();
    expect(button).toHaveAccessibleName(priced('Rewrite script and shots from guide v3', mock));
    fireEvent.click(button);
    await waitFor(() => expect(jobsOf(api, 'shot_list')).toHaveLength(1), slow);
    expect(jobsOf(api, 'script')).toHaveLength(1);
    await waitFor(async () => expect(await doc()).toHaveAccessibleName('Shot list v2'), slow);
    expect(api.documents.find((d) => d.kind === 'script' && d.version === 3)?.status, 'the new script is approved so the shots can be written from it').toBe('approved');
    expect(screen.getByText(/^Script v3 was written and approved on the way,/), 'the shot list says the script was approved on the way').toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open script v3' }));
    expect(await doc()).toHaveAccessibleName('Episode script v3');
  });

  it('stops on the script approval when it stales more work, then goes on to the shot list once confirmed', async () => {
    // a cast-only guide change leaves the shots without that cast current: approving the new script stales them, so it asks
    const api = guideChanged(installFakeApi({ production: 'board' }));
    api.projects[0] = { ...api.projects[0], providerMode: 'mock' };
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(await chain());
    const sheet = (await screen.findByText(/^Approving script v3 will/, {}, slow)).closest('dialog')!;
    expect(sheet).toHaveTextContent('Then the rewrite you started goes on: the shot list is written from script v3.');
    expect(jobsOf(api, 'shot_list'), 'nothing more runs before the confirm').toHaveLength(0);
    fireEvent.click(within(sheet).getByText('Confirm approval'));
    await waitFor(() => expect(jobsOf(api, 'shot_list')).toHaveLength(1), slow);
    expect(await screen.findByText(/^Script v3 was written and approved on the way,/, {}, slow)).toBeInTheDocument();
  });

  /** The user's own shot list on top of the writer's v1: shot 03's line changed and shot 05 taken out. */
  const handEdited = (api: FakeApi) => {
    const first = api.documents.find((d) => d.kind === 'shot_list')! as Extract<FakeApi['documents'][number], { kind: 'shot_list' }>;
    const shots = first.content.shots.filter((_, index) => index !== 4).map((shot, index) => ({ ...(index === 2 ? { ...shot, subtitle: 'You knew all along.' } : shot), ordinal: index + 1 }));
    api.documents.push({ ...first, id: '00000000-0000-4000-8000-00000000e002', version: first.version + 1, content: { shots } });
    return api;
  };

  it('asks before it replaces hand edits to the shot list, names them, and sends nothing until a choice', async () => {
    const api = guideChanged(handEdited(installFakeApi()));
    api.projects[0] = { ...api.projects[0], providerMode: 'mock' };
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(await chain());
    const sheet = (await screen.findByText(/^Rewriting from guide v3 writes a new script/, {}, slow)).closest('dialog')!;
    expect(sheet, 'the confirmation sheet').toHaveAttribute('aria-label', 'Replace your shot list edits?');
    expect(sheet).toHaveTextContent('Your edits will be replaced: shot 03 changed, 1 shot taken out.');
    expect(sheet).toHaveTextContent('They stay in shot list v2, in its history.');
    expect(api.writes().filter((w) => w.endsWith('/generate')), 'nothing is queued before the choice').toEqual([]);
    fireEvent.click(within(sheet).getByRole('button', { name: priced('Rewrite anyway', mock), hidden: true }));
    await waitFor(() => expect(jobsOf(api, 'shot_list')).toHaveLength(1), slow);
    expect(jobsOf(api, 'script')).toHaveLength(1);
    expect(await screen.findByText(/^Script v3 was written and approved on the way,/, {}, slow)).toBeInTheDocument();
  });

  it('rewrites only the script from the same sheet, and the shot list keeps the edits', async () => {
    const api = guideChanged(handEdited(installFakeApi()));
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(await chain());
    const sheet = (await screen.findByText(/^Rewriting from guide v3 writes a new script/, {}, slow)).closest('dialog')!;
    expect(sheet, 'the confirmation sheet').toHaveAttribute('aria-label', 'Replace your shot list edits?');
    expect(within(sheet).getByRole('button', { name: /^Rewrite anyway\s*about \$0\.05$/, hidden: true }), 'the paid chain shows its price in the sheet').toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: priced('Script only', fal), hidden: true }));
    await waitFor(() => expect(jobsOf(api, 'script')).toHaveLength(1), slow);
    expect(jobsOf(api, 'shot_list'), 'the edited shot list is not rewritten').toHaveLength(0);
  });

  it('prices the paid chain as one estimate, and refuses the shot list when its new estimate would pass the cap: nothing is sent for it', async () => {
    const api = guideChanged(installFakeApi());
    // the cap is reached by the time the script is approved: the shot list's own estimate is refused
    const handle = api.handle;
    api.handle = ((method: string, path: string, body: unknown) => {
      const response = handle(method, path, body);
      if (method === 'PATCH' && /\/documents\/[^/]+\/status$/.test(path)) api.capReached = true;
      return response;
    }) as typeof api.handle;
    await renderAt('/projects/ninety-days/story', api);
    const button = await chain();
    expect(button, 'the script call plus the server\'s shot list part').toHaveAccessibleName(/^Rewrite script and shots from guide v3\s*about \$0\.05$/);
    expect(screen.getByText(/^About \$0\.05: the script now, then the shot list, which is priced again after the new script is approved/)).toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByText('The shot list was not rewritten.', {}, slow)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Script v3 is written and approved. The shot list was priced again and refused: up to $0.01 would pass the spend cap. Nothing was queued or charged.');
    expect(jobsOf(api, 'script')).toHaveLength(1);
    expect(jobsOf(api, 'shot_list'), 'no shot list request on the old estimate').toHaveLength(0);
    expect(api.requests.filter((r) => r.endsWith('/generate')), 'one generate request: the script').toHaveLength(1);
  });

  it('never starts the paid chain without its price: when the shot list part does not load, only "Script only" runs', async () => {
    const api = guideChanged(installFakeApi());
    api.failNext(/writing-estimate\?episode=1$/);
    await renderAt('/projects/ninety-days/story', api);
    const button = await chain();
    expect(button, 'no price, no paid chain').toBeDisabled();
    expect(button).toHaveAccessibleName(/^Rewrite script and shots from guide v3$/);
    expect(screen.getByText('The shot list price did not load, so script and shots cannot be rewritten in one click. Script only is priced on its own.')).toBeInTheDocument();
    fireEvent.click(button);
    expect(api.writes().filter((w) => w.endsWith('/generate'))).toEqual([]);
    const scriptOnly = screen.getByRole('button', { name: priced('Script only', fal) });
    expect(scriptOnly).toBeEnabled();
    fireEvent.click(scriptOnly);
    await waitFor(() => expect(jobsOf(api, 'script')).toHaveLength(1), slow);
    expect(jobsOf(api, 'shot_list')).toHaveLength(0);
  });

  it('opens the board, not cast, after the shot list is approved when every reference is approved and current', async () => {
    const api = installFakeApi({ production: 'board' });
    const reference = api.assets.find((a) => a.kind === 'character_ref')!;
    api.characters.forEach((c, n) => {
      const own = api.assets.find((a) => a.characterId === c.id && a.kind === 'character_ref') ?? { ...reference, id: `00000000-0000-4000-8000-0000000007a${n}`, characterId: c.id };
      if (!api.assets.includes(own)) api.assets.push(own);
      c.approvedAssetId = own.id;
    });
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(await screen.findByRole('button', { name: /^Shots/ }, slow));
    expect(await screen.findByRole('link', { name: 'Production board' }, slow)).toHaveAttribute('href', `/projects/${ninetyDaysId}/board`);
    cleanup();
    const missing = installFakeApi({ production: 'board' });
    missing.characters[1].approvedAssetId = null;
    await renderAt('/projects/ninety-days/story', missing);
    fireEvent.click(await screen.findByRole('button', { name: /^Shots/ }, slow));
    expect(await screen.findByRole('link', { name: 'Cast references' }, slow)).toHaveAttribute('href', `/projects/${ninetyDaysId}/cast`);
  });
});

describe('approval impact', () => {
  const fixLine = () => fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });

  it('asks before an approval that stales downstream work; cancel writes nothing, confirm approves once and queues nothing', async () => {
    const api = await renderAt('/projects/ninety-days/story', installFakeApi({ production: 'board' }));
    await doc();
    fixLine();
    const before = api.requests.length;
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    const sheet = await impactSheet();
    expect(sheet).toHaveTextContent('This approval will make 1 document, 9 shots, 12 keyframes and 6 clips stale.');
    expect(sheet).toHaveTextContent('Nothing regenerates on its own');
    expect(api.requests.slice(before).filter((r) => r === `POST /api/projects/${ninetyDaysId}/impact`)).toHaveLength(1);
    fireEvent.click(within(sheet).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText(/^This approval will make/)).not.toBeInTheDocument());
    expect(api.writes(before)).toEqual([]);
    expect(screen.getByRole('button', { name: 'Approve episode script' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    fireEvent.click(within(await impactSheet()).getByText('Confirm approval'));
    expect(await toolbarState('v3 · approved')).toBeInTheDocument();
    const v3 = api.documents.find((d) => d.kind === 'script' && d.version === 3)!;
    expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`, `PATCH /api/documents/${v3.id}/status`]);
  });

  it('previews the unsaved edits it will approve, not the stored version', async () => {
    const api = installFakeApi({ production: 'board' });
    const original = api.handle;
    const previews: unknown[] = [];
    api.handle = ((method: string, path: string, body: unknown) => {
      if (path.endsWith('/impact')) previews.push(body);
      return original(method, path, body);
    }) as typeof api.handle;
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    fixLine();
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    await impactSheet();
    expect(previews).toHaveLength(1);
    expect(JSON.stringify(previews[0])).toContain('She won’t last a week.');
  });

  it('keeps the approval lock through the write when Confirm is pressed twice in one tick', async () => {
    vi.useRealTimers(); // the held save below has a real 10 s deadline
    const api = installFakeApi({ production: 'board' });
    const original = api.handle;
    let release: (() => void) | undefined;
    let held: Promise<Response> | undefined;
    api.handle = ((method: string, path: string, body: unknown) => {
      if (held || method !== 'POST' || !path.endsWith('/documents')) return original(method, path, body);
      held = new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the held save was not released within 10 s')), 10_000);
        release = () => { clearTimeout(timer); resolve(original(method, path, body)); };
      });
      return held;
    }) as typeof api.handle;
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    try {
      fixLine();
      const before = api.requests.length;
      fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
      const confirm = within(await impactSheet()).getByText('Confirm approval');
      // a synthetic double click: both land before React re-renders and disables Confirm
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(held).toBeDefined());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), 'the editor must stay locked while the confirmed save runs').toBeDisabled();
      await act(async () => { release!(); await held; });
      expect(await toolbarState('v3 · approved')).toBeInTheDocument();
      const v3 = api.documents.find((d) => d.kind === 'script' && d.version === 3)!;
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`, `PATCH /api/documents/${v3.id}/status`]);
    } finally {
      release?.();
      await held?.catch(() => undefined);
    }
  });

  it('refuses a confirmed approval that another approval overtook, and says so', async () => {
    const api = await renderAt('/projects/ninety-days/story', installFakeApi({ production: 'board' }));
    await doc();
    fixLine();
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    const sheet = await impactSheet();
    // another tab approves script v2 while the sheet is open
    for (const d of api.documents) if (d.kind === 'script') d.status = d.version === 2 ? 'approved' : 'draft';
    fireEvent.click(within(sheet).getByText('Confirm approval'));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('Saved as v3, but not approved: it changed elsewhere meanwhile.');
    expect(alert).toHaveTextContent('The impact you confirmed is out of date. Approve again to see the new impact.');
    expect(api.documents.find((d) => d.kind === 'script' && d.version === 3)?.status).toBe('draft');
    expect(api.documents.find((d) => d.kind === 'script' && d.version === 2)?.status).toBe('approved');
  });
});

describe('a new paid project', () => {
  it('does not start its guide on its own', async () => {
    const api = installFakeApi();
    api.documents.length = 0;
    api.jobs.length = 0;
    await renderAt('/projects/ninety-days/story', api);
    await screen.findByRole('navigation', { name: 'Story outline' }, slow);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(api.writes().filter((r) => r.endsWith('/generate')), 'a paid guide waits for its priced click').toEqual([]);
    expect(screen.getByRole('button', { name: priced('Write series guide', fal) })).toBeEnabled();
  });
});

describe('mock project from logline to approved cast', () => {
  it('reaches an approved shot list and approved cast references at $0', async () => {
    const api = await renderAt('/', installFakeApi({ seed: false }));
    await screen.findByRole('heading', { name: 'No projects yet' });
    fireEvent.change(screen.getByLabelText(/Logline/), { target: { value: 'A night nurse discovers the patient in bed four is the husband who faked his own death last spring.' } });
    fireEvent.click(screen.getByRole('button', { name: /Start a new episode/ }));

    // a new free project starts writing its $0 guide on its own: no "Write series guide" click
    const approveGuide = await screen.findByRole('button', { name: priced('Approve & write episode script', mock) }, slow);
    expect(screen.queryByRole('button', { name: /^Write series guide/ })).toBeNull();
    expect(api.writes().filter((r) => r.endsWith('/generate')), 'one guide job, queued by opening the story').toHaveLength(1);
    // the cast tab waits for approval; a direct cast link shows the empty state
    expect(within(screen.getByRole('navigation', { name: 'Stages' })).getByRole('link', { name: 'cast' })).toHaveAttribute('aria-disabled', 'true');
    const { navigate } = await import('../../src/client/route');
    act(() => navigate(`/projects/${api.projects[0].id}/cast`));
    expect(await screen.findByRole('heading', { name: 'No cast yet' }, slow)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Open story workshop' }));
    fireEvent.click(await screen.findByRole('button', { name: priced('Approve & write episode script', mock) }, slow));
    expect(approveGuide, 'the story remounted').not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Episode script v1'), slow);
    fireEvent.click(await screen.findByRole('button', { name: priced('Approve & write shot list', mock) }, slow));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve shot list' }, slow));
    fireEvent.click(await screen.findByRole('link', { name: /Cast references/ }, slow));

    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    expect(screen.getByText('0 of 2 approved')).toBeInTheDocument();
    // one reference job runs per project, so the second waits for the first
    fireEvent.click(screen.getAllByRole('button', { name: priced('Generate v1', mock) })[0]);
    expect(screen.getAllByText('generating v1')).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole('button', { name: priced('Generate v1', mock) })).toBeEnabled(), slow);
    fireEvent.click(screen.getByRole('button', { name: priced('Generate v1', mock) }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Approve v1/ })).toHaveLength(2), slow);
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve v1' })[0]);
    await waitFor(() => expect(screen.getByText('1 of 2 approved')).toBeInTheDocument(), slow);
    fireEvent.click(screen.getByRole('button', { name: 'Approve v1' }));
    await waitFor(() => expect(screen.getByText('2 of 2 approved')).toBeInTheDocument(), slow);
    expect(screen.getByRole('link', { name: /Production board/ })).toHaveClass('primary');
    expect(api.documents.map((d) => `${d.kind} v${d.version} ${d.status}`)).toEqual(['bible v1 approved', 'script v1 approved', 'shot_list v1 approved']);
    // every version and reference came from a server job, one POST each
    expect(api.writes().filter((r) => r.endsWith('/generate'))).toHaveLength(5);
  }, 20_000);
});

describe('one shot from the board', () => {
  const story = `/projects/${ninetyDaysId}/story?shot=${shotId(8)}`;
  const board = `/projects/${ninetyDaysId}/board?shot=${shotId(8)}`;
  const shot = (n: string) => screen.getByRole('group', { name: `Shot ${n}` });

  it('opens the shot list at that shot from its inspector, collapses the others, and goes back to its inspector', async () => {
    await renderAt(board, installFakeApi({ production: 'board' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Edit in shot list' }, slow));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    expect(window.location.pathname + window.location.search).toBe(story);
    // shot 08 is open, prompts included, and has focus; the other nine are one line each
    expect(within(shot('08')).getByRole('textbox', { name: 'Shot 08 action' })).toBeInTheDocument();
    expect(within(shot('08')).getByText('Image and motion prompts').closest('details')).toHaveAttribute('open');
    // the focus moves in an effect after the shot list renders
    await waitFor(() => expect(shot('08')).toHaveFocus(), slow);
    expect(screen.queryByRole('textbox', { name: 'Shot 03 action' })).toBeNull();
    expect(within(shot('03')).getByRole('button')).toHaveTextContent('Pen over the signature line; a drop of ink.4 s');

    fireEvent.click(screen.getByRole('link', { name: 'Back to shot 08' }));
    const heading = await screen.findByRole('heading', { name: 'Shot 08' }, slow);
    await waitFor(() => expect(heading).toHaveFocus(), slow);
    expect(window.location.pathname + window.location.search).toBe(board);
  });

  it('keeps the focus on a reload, opens other shots on demand, and leaves it from the outline', async () => {
    await renderAt(story, installFakeApi({ production: 'board' }));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    // the focus moves in an effect after the shot list renders
    await waitFor(() => expect(shot('08')).toHaveFocus(), slow);
    fireEvent.click(within(shot('03')).getByRole('button'));
    expect(screen.getByRole('textbox', { name: 'Shot 03 action' })).toHaveFocus();
    expect(screen.queryByRole('textbox', { name: 'Shot 05 action' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show all 10 shots' }));
    expect(screen.getByRole('textbox', { name: 'Shot 05 action' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to shot 08' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse other shots' }));
    expect(screen.queryByRole('textbox', { name: 'Shot 05 action' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
    expect(window.location.search).toBe('');
    fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
    expect(screen.getByRole('textbox', { name: 'Shot 05 action' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Back to shot/ })).toBeNull();
  });

  type Api = ReturnType<typeof installFakeApi>;
  const latestList = (api: Api) => api.documents.filter((d) => d.kind === 'shot_list').sort((a, b) => b.version - a.version)[0] as Extract<Api['documents'][number], { kind: 'shot_list' }>;
  // the focus follows the URL and the latest shot list on every render: on load, and after a write refreshes the data
  it.each<{ name: string; id: string; seed?: (api: Api) => void; act?: () => Promise<void>; focused: boolean }>([
    { name: 'a shot the latest list has, on load', id: shotId(8), focused: true },
    { name: 'an unknown shot id, on load', id: 'no-such-shot', focused: false },
    {
      // the shot row stays, marked stale, after a new shot list drops its ordinal
      name: 'a stale shot row the latest list dropped, on load', id: shotId(8), focused: false,
      seed: (api) => { const list = latestList(api); list.content = { ...list.content, shots: list.content.shots.filter((s) => s.ordinal !== 8) }; },
    },
    {
      // an approved 24 s script makes the mock writer return six shots, so the regenerated v2 has no shot 08
      name: 'a regeneration that drops the shot, while open', id: shotId(8), focused: false,
      seed: (api) => {
        const script = api.documents.filter((d) => d.kind === 'script').sort((a, b) => b.version - a.version)[0] as Extract<Api['documents'][number], { kind: 'script' }>;
        Object.assign(script, { status: 'approved', content: { ...script.content, targetSeconds: 24 } });
      },
      act: async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Regenerate/ }));
        expect(await toolbarState('v2 · draft')).toBeInTheDocument();
      },
    },
    {
      name: 'a saved new version that keeps the shot, while open', id: shotId(8), focused: true,
      act: async () => {
        fireEvent.change(screen.getByRole('textbox', { name: 'Shot 08 action' }), { target: { value: 'The ledger, open at her name.' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
        expect(await toolbarState('v2 · draft')).toBeInTheDocument();
      },
    },
  ])('$name', async ({ id, seed, act, focused }) => {
    const api = installFakeApi({ production: 'board' });
    seed?.(api);
    await renderAt(`/projects/${ninetyDaysId}/story?shot=${id}`, api);
    await doc();
    await act?.();
    if (focused) {
      expect(screen.getByRole('link', { name: 'Back to shot 08' })).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: 'Shot 03 action' })).toBeNull();
      expect(window.location.search).toBe(`?shot=${id}`);
    } else {
      // the normal workshop: no way back to a shot, every shot open, and a reload opens the same
      expect(screen.queryByRole('link', { name: /Back to shot/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
      // a shot id with nothing to focus leaves the URL in an effect after the render
      await waitFor(() => expect(window.location.search).toBe(''), slow);
      fireEvent.click(screen.getByRole('button', { name: /^Shots/ }));
      expect(screen.getByRole('textbox', { name: 'Shot 03 action' })).toBeInTheDocument();
    }
  });

  it('saves as before, and a failed save opens the collapsed shot with the issue', async () => {
    const api = await renderAt(story, installFakeApi({ production: 'board' }));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 10 shots' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Shot 03 action' }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Collapse other shots' }));
    expect(screen.queryByRole('textbox', { name: 'Shot 03 action' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(screen.getByRole('textbox', { name: 'Shot 03 action' })).toHaveFocus();
    expect(api.writes()).toEqual([]);

    fireEvent.change(screen.getByRole('textbox', { name: 'Shot 03 action' }), { target: { value: 'Pen over the line.' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Shot 08 action' }), { target: { value: 'The ledger, open at her name.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save v2' }));
    expect(await toolbarState('v2 · draft')).toBeInTheDocument();
    expect(api.writes()).toEqual([`POST /api/projects/${ninetyDaysId}/documents`]);
    expect(api.documents.find((d) => d.kind === 'shot_list' && d.version === 2)?.content).toMatchObject({ shots: expect.arrayContaining([expect.objectContaining({ ordinal: 8, action: 'The ledger, open at her name.' })]) });
    // still one shot in view, with the way back
    expect(screen.queryByRole('textbox', { name: 'Shot 05 action' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to shot 08' })).toBeInTheDocument();
  });

  it('asks before leaving unsaved shot edits, by the back link or the browser, and cancel keeps the shot in the URL', async () => {
    await renderAt(story, installFakeApi({ production: 'board' }));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.change(screen.getByRole('textbox', { name: 'Shot 08 action' }), { target: { value: 'The ledger, open at her name.' } });
    const warning = 'Leave without saving your edits to the shot list v1? They are not stored anywhere yet.';

    fireEvent.click(screen.getByRole('link', { name: 'Back to shot 08' }));
    expect(confirm).toHaveBeenLastCalledWith(warning);
    expect(window.location.pathname + window.location.search).toBe(story);

    // the browser's back button, to the board this link came from: the URL moves first, then popstate fires
    window.history.pushState(null, '', board);
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname + window.location.search).toBe(story);
    expect(screen.getByRole('textbox', { name: 'Shot 08 action' })).toHaveValue('The ledger, open at her name.');

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('link', { name: 'Back to shot 08' }));
    expect(await screen.findByRole('heading', { name: 'Shot 08' }, slow)).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe(board);
  });
});

describe('first 3 seconds checkpoint', () => {
  const checkpoint = () => screen.findByRole('region', { name: 'First 3 seconds' }, slow);
  const row = (label: string) => within(screen.getByRole('region', { name: 'First 3 seconds' })).getByRole('button', { name: new RegExp(`^${label}`) });

  it('shows the opening of the episode from the current documents, jumps to each owning field, and never blocks approval', async () => {
    const api = await renderAt('/projects/ninety-days/story');
    await doc();
    const lines = await checkpoint();
    expect(within(lines).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'OpeningJulian slides a contract across the marble. His signet ring clicks on stone.',
      'LineJulian: Sign, and your father’s debt is gone.',
      'ConflictClose on Mara, flour to the wrists, piping sugar roses. A man’s voice behind her names the terms: ninety days, then she disappears.',
      'PromiseThe father’s debt · beat 01 · open · +2 more',
      // shot list v1 times the opening, stale or not: its first shot runs 4 s
      'Second 3Shot 01 · 0–4 s. The first cut comes after second 3.',
    ]);

    fireEvent.click(row('Conflict'));
    expect(screen.getByRole('textbox', { name: 'Hook' })).toHaveFocus();
    // an edit shows at once, as a plain warning, and approval still goes through
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 01 line, Julian' }), { target: { value: '' } });
    expect(row('Line')).toHaveTextContent('No line or caption. With the sound off, the picture is all.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    expect(await toolbarState('v3 · approved')).toBeInTheDocument();
    expect(api.documents.find((d) => d.kind === 'script' && d.version === 3)?.status).toBe('approved');
    expect(row('Line')).toHaveTextContent('No line or caption.');

    fireEvent.click(row('Second 3'));
    expect(await doc()).toHaveAccessibleName('Shot list v1');
    const duration = screen.getByRole('spinbutton', { name: 'Shot 01 duration in seconds' });
    expect(duration).toHaveFocus();
    fireEvent.change(duration, { target: { value: '3' } });
    expect(row('Second 3')).toHaveTextContent(/^Second 3Shot 01 · 0–3 s, cuts on second 3$/);
    expect(row('Line')).toHaveTextContent('01 · Ninety days. Then you disappear.');
  });

  it('moves the one-shot view to the shot a line comes from', async () => {
    await renderAt(`/projects/${ninetyDaysId}/story?shot=${shotId(8)}`, installFakeApi({ production: 'board' }));
    await waitFor(() => expect(screen.getByRole('article')).toHaveAccessibleName('Shot list v1'), slow);
    expect(screen.queryByRole('textbox', { name: 'Shot 01 action' })).toBeNull();
    fireEvent.click((await checkpoint()) && row('Opening'));
    expect(screen.getByRole('textbox', { name: 'Shot 01 action' })).toHaveFocus();
    expect(window.location.search).toBe(`?shot=${shotId(1)}`);
    expect(screen.getByRole('link', { name: 'Back to shot 01' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Shot 08 action' })).toBeNull();
  });
  it('labels a free project\'s story as a placeholder, priced from the server\'s AI writing estimate, and a paid one not', async () => {
    const placeholder = () => screen.queryByRole('note', { name: 'Placeholder story' });
    await renderAt('/projects/ninety-days/story');
    await doc();
    expect(placeholder()).toBeNull();
    cleanup();
    const api = installFakeApi();
    api.projects[0].providerMode = 'mock';
    const handle = api.handle;
    api.handle = ((method: string, path: string, body: unknown) => path.endsWith('/writing-estimate?episode=1')
      ? Promise.resolve(Response.json({ projectId: ninetyDaysId, maxReservationUsdMicros: 123_000, model: 'openrouter/router', byKind: { bible: 41_000, script: 41_000, shot_list: 41_000 } }))
      : handle(method, path, body)) as typeof api.handle;
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    expect(screen.getByRole('note', { name: 'Placeholder story' })).toHaveTextContent('Placeholder story, written without AI, for trying the workflow. Use AI writing for a real script.');
    expect(screen.getByRole('button', { name: /^Switch to AI writing\s*about \$0\.12 per episode$/ })).toBeInTheDocument();
    for (const rail of [/^Guide/, /^Shots/]) {
      fireEvent.click(screen.getByRole('button', { name: rail }));
      await waitFor(() => expect(placeholder(), 'every story document carries the label').toBeInTheDocument());
    }
  });
  it('shows every stage tab in every state: reached ones link, the rest are disabled with the reason, and an approval opens them', async () => {
    const api = installFakeApi();
    let reached: 'cast' | 'board' = 'cast';
    const handle = api.handle;
    api.handle = ((method: string, path: string, body: unknown) => path === `/api/projects/${ninetyDaysId}/episodes`
      ? Promise.resolve(handle(method, path, body)).then(async (r) => Response.json((await r.json() as object[]).map((episode) => ({ ...episode, reached }))))
      : handle(method, path, body)) as typeof api.handle;
    await renderAt('/projects/ninety-days/story', api);
    await doc();
    const stages = screen.getByRole('navigation', { name: 'Stages' });
    expect(within(stages).getByRole('link', { name: /cast/ })).toHaveAttribute('href', `/projects/${ninetyDaysId}/cast`);
    const production = within(stages).getByRole('link', { name: /production/ });
    expect(production).toHaveAttribute('aria-disabled', 'true');
    expect(production).not.toHaveAttribute('href');
    expect(production).toHaveAccessibleDescription('after the shot list is approved');
    expect(within(stages).getByRole('link', { name: /review/ })).toHaveAccessibleDescription('after every clip is approved');

    reached = 'board';
    fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
    await waitFor(() => expect(within(stages).getByRole('link', { name: /production/ })).toHaveAttribute('href', `/projects/${ninetyDaysId}/board`), slow);
    expect(within(stages).getByRole('link', { name: /review/ })).toHaveAttribute('aria-disabled', 'true');
  });
});

