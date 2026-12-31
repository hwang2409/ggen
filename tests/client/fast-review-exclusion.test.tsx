// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';
import { shotId } from '../support/ninetyDaysProduction';

// A running batch approval owns every write on its screen: nothing else is sent until it ends. Cast approves item by item and
// reads the server again before each; the board approves its whole batch in one write, or none of it. Either way a choice made
// any other way since the batch began is never overwritten.
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const slow = { timeout: 4000 };
const julian = (api: FakeApi) => api.characters.find((c) => c.name === 'Julian Vance')!;
const celeste = (api: FakeApi) => api.characters.find((c) => c.name === 'Celeste Vance')!;
const shot3 = (api: FakeApi) => api.shots.find((s) => s.id === shotId(3))!;
const keyframeOf = (api: FakeApi, shot: string, version: number) => api.assets.find((a) => a.shotId === shot && a.kind === 'keyframe' && a.version === version)!;

type Row = {
  screen: string;
  server: () => FakeApi;
  path: string;
  batch: string;
  /** The approval route of each batch item, in batch order. */
  routes: (api: FakeApi) => string[];
  /** Every control that would write or change the version the batch is about to approve for item 2. */
  competing: () => HTMLElement[];
  /** Approves item 2 with an older version outside this screen (another tab), while item 1 is held. */
  approveElsewhere: (api: FakeApi) => void;
  /** Item 2's approved version on the server now. */
  secondApproved: (api: FakeApi) => string | null;
  /** The item at which the failure case stops (1-based), and the retry's label. */
  failAt: number;
  retry: string;
  /** The batch's entry once item 1 is approved. */
  rest: string;
};

const rows: Row[] = [
  {
    screen: 'cast',
    server: () => {
      const api = installFakeApi();
      api.projects[0].providerMode = 'mock';
      const ref = api.assets.find((a) => a.characterId === julian(api).id)!;
      api.assets.push({ ...ref, id: '00000000-0000-4000-8000-000000009997', characterId: celeste(api).id, version: 1 });
      api.assets.push({ ...ref, id: '00000000-0000-4000-8000-000000009998', characterId: celeste(api).id, version: 2 });
      return api;
    },
    path: `/projects/${ninetyDaysId}/cast`,
    batch: 'Approve 2 references',
    routes: (api) => [julian(api), celeste(api)].map((c) => `/api/characters/${c.id}/approved-asset`),
    competing: () => within(screen.getByRole('article', { name: 'Celeste Vance' })).getAllByRole('button'),
    approveElsewhere: (api) => { celeste(api).approvedAssetId = '00000000-0000-4000-8000-000000009997'; },
    secondApproved: (api) => celeste(api).approvedAssetId,
    failAt: 2,
    retry: 'Approve 1 remaining',
    rest: 'Approve 1 reference',
  },
];

/** Records every PATCH the client sends, and holds the first one to `route` until `release` is called. */
const holdFirst = (route: string) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const serve = globalThis.fetch;
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.method !== 'PATCH') return serve(input, init);
    sent.push(input);
    if (input === route && sent.length === 1) await held;
    return serve(input, init);
  });
  return { sent, release: () => release() };
};

const open = async (row: Pick<Row, 'path' | 'batch'>, enter?: string) => {
  window.history.replaceState(null, '', row.path);
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  if (enter) fireEvent.click(await screen.findByRole('button', { name: enter }, slow));
  return screen.findByRole('button', { name: row.batch }, slow);
};

describe.each(rows)('mock fast review on $screen', (row) => {
  it('refuses every competing write and a second batch while it runs', async () => {
    const api = row.server();
    const [first, second] = row.routes(api);
    const { sent, release } = holdFirst(first);
    const batch = await open(row);
    const controls = row.competing();
    fireEvent.click(batch);
    await waitFor(() => expect(sent).toEqual([first]), slow);
    fireEvent.click(batch);
    for (const control of controls) {
      expect(control, `${control.getAttribute('aria-label') ?? control.textContent} waits for the batch`).toBeDisabled();
      fireEvent.click(control);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent, 'nothing else is sent while the batch runs').toEqual([first]);
    release();
    await waitFor(() => expect(sent).toEqual(row.routes(api)), slow);
    expect(sent.filter((r) => r === second)).toHaveLength(1);
  });

  it('skips an item approved elsewhere before its turn', async () => {
    const api = row.server();
    const routes = row.routes(api);
    const { sent, release } = holdFirst(routes[0]);
    fireEvent.click(await open(row));
    await waitFor(() => expect(sent).toEqual([routes[0]]), slow);
    row.approveElsewhere(api);
    release();
    const done = await screen.findByRole('status', {}, slow);
    expect(sent, 'the batch never approves over the choice made meanwhile').toEqual(routes.filter((r) => r !== routes[1]));
    expect(done).toHaveTextContent(`Approved ${routes.length - 1} of ${routes.length}`);
  });

  it('stops at the first failure with "approved k-1 of M", and the retry sends only the rest', async () => {
    const api = row.server();
    const routes = row.routes(api);
    api.failNext(new RegExp(`PATCH ${routes[row.failAt - 1]}`));
    fireEvent.click(await open(row));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent(`Approved ${row.failAt - 1} of ${routes.length}`);
    const before = api.requests.length;
    fireEvent.click(within(alert).getByRole('button', { name: row.retry }));
    await waitFor(() => expect(api.writes(before)).toEqual(routes.slice(row.failAt - 1).map((r) => `PATCH ${r}`)), slow);
  });

  it('stops at an item approved elsewhere between its check and its write, and keeps that choice', async () => {
    const api = row.server();
    const routes = row.routes(api);
    const serve = globalThis.fetch;
    let kept: string | null = null;
    // another tab approves item 2 after the batch's fresh read and just before its PATCH lands
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' && input === routes[1]) { row.approveElsewhere(api); kept = row.secondApproved(api); }
      return serve(input, init);
    });
    fireEvent.click(await open(row));
    await screen.findByText(/^Approved \d/, {}, slow);
    expect(kept).not.toBeNull();
    expect(row.secondApproved(api), 'the choice made elsewhere is kept').toBe(kept);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(`Approved 1 of ${routes.length}`);
    expect(alert).toHaveTextContent('was not approved: it was changed elsewhere meanwhile.');
    expect(api.writes(), 'the batch stops at the refused item').toEqual(routes.slice(0, 2).map((r) => `PATCH ${r}`));
    const before = api.requests.length;
    // the refresh shows item 2 approved, so the retry offers only the items after it
    const rest = routes.length - 2;
    if (rest === 0) return expect(within(alert).queryByRole('button')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: `Approve ${rest} remaining` }));
    await waitFor(() => expect(api.writes(before)).toEqual(routes.slice(2).map((r) => `PATCH ${r}`)), slow);
  });

  it('sends nothing more once its screen is left, and a return finds the screen unlocked', async () => {
    const api = row.server();
    const [first] = row.routes(api);
    const { sent, release } = holdFirst(first);
    fireEvent.click(await open(row));
    await waitFor(() => expect(sent).toEqual([first]), slow);
    // the back button: the URL moves first, then popstate fires
    window.history.pushState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await screen.findByRole('link', { name: /Ninety Days a Wife/ }, slow);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent, 'the abandoned batch sends no later item').toEqual([first]);

    window.history.pushState(null, '', row.path);
    window.dispatchEvent(new PopStateEvent('popstate'));
    const rest = await screen.findByRole('button', { name: row.rest }, slow);
    expect(rest, 'a fresh owner is not locked by the old batch').toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toEqual([first]);
  });
});

describe('mock fast review on the board', () => {
  // keyframes drawn for every shot, none approved, no clips; shot 01 keeps its approved v1 (chosen after every version was drawn); shot 03 has v1 and a newer v2
  const server = () => {
    const api = installFakeApi({ production: 'board' });
    api.projects[0].providerMode = 'mock';
    api.assets = api.assets.filter((a) => a.kind !== 'clip');
    for (const shot of api.shots) Object.assign(shot, { approvedKeyframeAssetId: null, approvedClipAssetId: null, staleAt: null });
    Object.assign(api.shots[0], { approvedKeyframeAssetId: keyframeOf(api, shotId(1), 1).id, updatedAt: '2026-12-28T08:50:00.000Z' });
    api.assets.push({ ...keyframeOf(api, shotId(3), 1), id: '00000000-0000-4000-8000-000000009996', version: 2, createdAt: '2026-12-28T08:45:00.000Z' });
    return api;
  };
  // the inspector is open on shot 03, so its history rows sit beside the running batch
  const board = { path: `/projects/${ninetyDaysId}/board?shot=${shotId(3)}`, batch: 'Approve 9 keyframes$0' };
  const route = `/api/projects/${ninetyDaysId}/approved-shot-assets`;
  const unapproved = (api: FakeApi) => api.shots.slice(1).filter((s) => s.approvedKeyframeAssetId === null).length;

  it('refuses every competing write and a second batch while its one write runs', async () => {
    const api = server();
    const { sent, release } = holdFirst(route);
    const batch = await open(board, 'Review 9 keyframes');
    const controls = [
      screen.getByRole('button', { name: 'Use keyframe v1' }),
      screen.getByRole('button', { name: /^New keyframe/ }),
      screen.getByRole('button', { name: /^Approve keyframe v2/ }),
      // the sheet's own controls: a pick changed mid-batch would not match what is being approved
      ...screen.getAllByRole('checkbox'),
      ...['Select none', 'Cancel'].map((name) => within(screen.getByRole('region', { name: 'Review keyframes' })).getByRole('button', { name })),
    ];
    fireEvent.click(batch);
    await waitFor(() => expect(sent).toEqual([route]), slow);
    fireEvent.click(batch);
    for (const control of controls) {
      expect(control, `${control.getAttribute('aria-label') ?? control.textContent} waits for the batch`).toBeDisabled();
      fireEvent.click(control);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent, 'nothing else is sent while the batch runs').toEqual([route]);
    release();
    await screen.findByText(/^Approved 9 keyframes/, {}, slow);
    expect(sent).toEqual([route]);
    expect(unapproved(api)).toBe(0);
  });

  it('approves nothing when one shot was approved elsewhere before the write lands, and keeps that choice', async () => {
    const api = server();
    const serve = globalThis.fetch;
    const elsewhere = keyframeOf(api, shotId(3), 1).id;
    // another tab approves shot 03 v1 after the preview and just before the batch write lands
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' && input === route) Object.assign(shot3(api), { approvedKeyframeAssetId: elsewhere, updatedAt: '2026-12-28T08:50:00.000Z' });
      return serve(input, init);
    });
    fireEvent.click(await open(board, 'Review 9 keyframes'));
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('Nothing in that batch was approved.');
    expect(alert).toHaveTextContent('a shot in it was changed elsewhere meanwhile');
    expect(shot3(api).approvedKeyframeAssetId, 'the choice made elsewhere is kept').toBe(elsewhere);
    expect(unapproved(api), 'every other shot of the batch stays unapproved').toBe(8);
    expect(api.writes()).toEqual([`PATCH ${route}`]);
    // the refresh offers the rest again, as one batch
    expect(await screen.findByRole('button', { name: 'Review 8 keyframes' }, slow)).toBeEnabled();
  });

  it('a return after leaving mid-write finds the screen unlocked', async () => {
    const api = server();
    const { sent, release } = holdFirst(route);
    fireEvent.click(await open(board, 'Review 9 keyframes'));
    await waitFor(() => expect(sent).toEqual([route]), slow);
    window.history.pushState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await screen.findByRole('link', { name: /Ninety Days a Wife/ }, slow);
    release();
    await waitFor(() => expect(unapproved(api)).toBe(0), slow);
    window.history.pushState(null, '', `/projects/${ninetyDaysId}/board`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    const next = await screen.findByRole('button', { name: /^Generate 10 missing clips/ }, slow);
    await waitFor(() => expect(next).toBeEnabled(), slow);
    expect(next, 'a fresh owner is not locked by the old batch').toBeEnabled();
    expect(sent).toEqual([route]);
  });
});
