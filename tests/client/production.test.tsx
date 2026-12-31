// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId, uid } from '../support/ninetyDays';
import { episodeId, shotId, type ProductionVariant, type SpendVariant } from '../support/ninetyDaysProduction';
import { ShotListShot, type EstimateResponse } from '../../src/shared';
import { rulerTicks } from '../../src/client/screens/production/ReviewScreen';
import { deliveryFailures, deliveryReady } from '../support/deliveryFixtures';

// The board and review read the fake /api server (tests/support/fakeApi.ts), which estimates, reserves, and enqueues
// generation like the real routes; tests move its jobs with `startJobs`, `failItem`, and `finishJobs`. The sample
// project runs in fal mode, so prices are the fake's (mocked fetch: nothing leaves the process). Date is pinned.
const start = new Date('2026-12-28T09:00:00Z').getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const board = `/projects/${ninetyDaysId}/board`;
const review = `/projects/${ninetyDaysId}/review`;
const render$ = async (path: string) => {
  window.history.replaceState(null, '', path);
  vi.resetModules(); // a fresh App, as a page load
  const { default: App } = await import('../../src/client/App');
  const { container } = render(<App />);
  // The loading shell has a spend meter too. Its DOM is replaced when the selected episode mounts.
  // Wait for the workspace (board or review, including its own loading/error states) before querying it.
  await waitFor(() => expect(container.querySelector('[data-stage] main')).toBeInTheDocument());
};
const open = async (path: string, production: ProductionVariant = 'board', spend: SpendVariant = 'normal', before?: (api: FakeApi) => void): Promise<FakeApi> => {
  const api = installFakeApi({ production, spend });
  before?.(api);
  await render$(path);
  return api;
};
/** A browser reload: the page and its memory go, the server (and its jobs) stay. */
const reload = async (path: string) => { cleanup(); await render$(path); };
const card = (n: string) => screen.getByRole('button', { name: new RegExp(`^Shot ${n},`) });
const inspector = () => screen.getByRole('complementary');
// the next poll (1.5 s) reads the jobs again
const poll = { timeout: 4000 };
// the confirm's start button stays disabled until the estimate answers; a click before that starts nothing
const startFrom = async (confirm: HTMLElement, name: string | RegExp) => {
  const button = await within(confirm).findByRole('button', { name, hidden: true });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
const writes = (api: FakeApi, pattern: RegExp) => api.requests.filter((r) => pattern.test(r));
/** Shot 06 as it is before its first keyframe: no versions, nothing approved. */
const withoutKeyframe = (api: FakeApi) => {
  api.assets = api.assets.filter((a) => a.shotId !== shotId(6));
  Object.assign(api.shots.find((s) => s.id === shotId(6))!, { approvedKeyframeAssetId: null, approvedClipAssetId: null });
};
/** A keyframe job for shot 06 that the worker has sent to the provider, as `GET /api/projects/:id/jobs` lists it after a reload. */
const runningKeyframeJob = (api: FakeApi) => {
  const at = new Date(start).toISOString();
  api.jobs.push({
    id: '00000000-0000-4000-8000-000000000990', projectId: ninetyDaysId, episodeId: api.projects[0].latestEpisode.id, type: 'generate:keyframe', provider: 'fal', status: 'running', phase: 'generating',
    progressCurrent: 0, progressTotal: 1, reservedUsdMicros: 9_000, input: { kind: 'keyframe' }, result: null, error: null, attempt: 1,
    heartbeatAt: at, cancelRequestedAt: null, nextAttemptAt: null, items: [{ itemKey: shotId(6), state: 'submitted', providerRequestId: 'req-0106', error: null }],
    createdAt: at, updatedAt: at,
  });
};
/** Every shot without a clip can be animated, so `missing` is one batch: 09's keyframe approved, 10 no longer stale. */
const allAnimatable = (api: FakeApi) => {
  Object.assign(api.shots.find((s) => s.id === shotId(9))!, { approvedKeyframeAssetId: api.assets.find((a) => a.shotId === shotId(9) && a.kind === 'keyframe')!.id });
  Object.assign(api.shots.find((s) => s.id === shotId(10))!, { staleAt: null });
};

describe('read-only sample', () => {
  it('keeps playback usable without production navigation or mutation controls', async () => {
    await open(review, 'episode', 'normal', (api) => { api.projects[0] = { ...api.projects[0], isSample: true }; });

    expect(await screen.findByLabelText('Ninety Days a Wife, episode 1')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /production/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /rebuild/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /generate|assemble|cancel/i })).not.toBeInTheDocument();
  });

  it('says why the sample has no handoff package and where to make one, never asking for a rebuild it cannot do', async () => {
    await open(review, 'episode', 'normal', (api) => { api.projects[0] = { ...api.projects[0], isSample: true }; api.handoffReason = 'the sample episode has no handoff package'; });
    const episode = await screen.findByRole('region', { name: 'Episode' });
    expect(within(episode).getByRole('link', { name: 'Start an episode' }), 'the sample names the next step').toHaveAttribute('href', '/');
    expect(episode).toHaveTextContent('The sample is a read-only preview, so it has no handoff package.');
    expect(episode, 'no rebuild advice on a read-only project').not.toHaveTextContent(/rebuild/i);
    expect(within(episode).queryByRole('button', { name: 'Download handoff package' }), 'no dead disabled export').not.toBeInTheDocument();
    expect(screen.getByText('Handoff').closest('li'), 'a plain note, not a warning').toHaveTextContent(/^Note: Handoff not offered for the sample$/);
  });
});

describe('production board', () => {
  it('shows the keyframe and clip in use on a finished card, and names a newer keyframe that waits for review', async () => {
    // "New keyframe" on finished shot 03: v2 waits; the episode still cuts keyframe v1 and clip v1
    await open(board, 'board', 'normal', (api) => {
      const v1 = api.assets.find((a) => a.shotId === shotId(3) && a.kind === 'keyframe')!;
      api.assets.push({ ...v1, id: '00000000-0000-4000-8000-000000009991', version: 2, createdAt: '2026-12-28T08:50:00.000Z' });
    });
    await screen.findByRole('button', { name: /^Shot 03,/ });
    expect(card('03')).toHaveAccessibleName(/clip v1, keyframe v2 waiting$/);
    expect(within(card('03')).getByRole('img'), 'the frame is the one in use').toHaveAccessibleName(/^Shot 03 keyframe v1:/);
  });

  it('gives every card its full continuity note as its description and hover title, even when two lines cut it short', async () => {
    const note = 'Keep the amber scarf and rose pin visible when they face each other, and match the rain on the window from shot 02 so the cut does not jump.';
    await open(board, 'board', 'normal', (api) => { Object.assign(api.shots.find((s) => s.id === shotId(3))!.content as object, { continuityNotes: note }); });
    await screen.findByRole('button', { name: /^Shot 03,/ });
    expect(card('03')).toHaveAccessibleDescription(note);
    expect(within(card('03')).getByText(note)).toHaveAttribute('title', note);
  });

  it('tags HOOK on the first card and CLIFFHANGER on the last by timeline position, even when the shot numbers have a gap', async () => {
    // what an older approval left: shot 01 and shot 05 removed, the others kept their numbers
    await open(board, 'board', 'normal', (api) => {
      api.shots = api.shots.filter((s) => s.id !== shotId(1) && s.id !== shotId(5));
    });
    await screen.findByRole('button', { name: /^Shot 02,/ });
    expect(within(card('02')).getByText('HOOK'), 'the first shot in the timeline is the hook').toBeInTheDocument();
    expect(within(card('10')).getByText('CLIFFHANGER'), 'the last shot in the timeline is the cliffhanger').toBeInTheDocument();
    expect(screen.getAllByText('HOOK')).toHaveLength(1);
    expect(screen.getAllByText('CLIFFHANGER')).toHaveLength(1);
  });

  it('says a note most shots share once above the cards, names the shot that differs, and keeps a shot\'s own note on its card', async () => {
    const shared = 'Keep the amber scarf and rose pin visible.';
    const own = 'Rain on the window matches shot 02.';
    await open(board, 'board', 'normal', (api) => {
      for (const shot of api.shots) Object.assign(shot.content as object, { continuityNotes: shot.id === shotId(3) ? own : shared });
    });
    await screen.findByRole('button', { name: /^Shot 03,/ });
    expect(screen.getAllByText(shared)).toHaveLength(1);
    // shot 03 has its own note, so the line above the cards names it instead of claiming every shot
    expect(screen.getByText(shared).closest('p')).toHaveTextContent(`Every shot but 03: ${shared}`);
    expect(within(card('01')).queryByText(shared)).not.toBeInTheDocument();
    expect(card('01')).not.toHaveAccessibleDescription(shared);
    expect(card('03')).toHaveAccessibleDescription(own);
  });

  it('says "Every shot" only when every shot shares the note', async () => {
    const shared = 'Keep the amber scarf and rose pin visible.';
    await open(board, 'board', 'normal', (api) => {
      for (const shot of api.shots) Object.assign(shot.content as object, { continuityNotes: shared });
    });
    await screen.findByRole('button', { name: /^Shot 03,/ });
    expect(screen.getByText(shared).closest('p')).toHaveTextContent(`Every shot: ${shared}`);
  });

  it('heads every card with its action, and quotes its subtitle beneath', async () => {
    await open(board, 'board', 'normal', (api) => {
      Object.assign(api.shots.find((s) => s.id === shotId(1))!.content as object, { action: 'Mara freezes at the altar.', subtitle: 'You married him?!' });
      Object.assign(api.shots.find((s) => s.id === shotId(4))!.content as object, { action: 'Vale steps from the blue light.', subtitle: undefined });
    });
    await screen.findByRole('button', { name: /^Shot 04,/ });
    expect(card('01').querySelector('.sub')).toHaveTextContent('Mara freezes at the altar.');
    expect(within(card('01')).getByText('“You married him?!”')).toBeInTheDocument();
    expect(card('04').querySelector('.sub')).toHaveTextContent('Vale steps from the blue light.');
    expect(card('04')).not.toHaveTextContent('“');
  });

  it('shows each card\'s shot number once', async () => {
    await open(board);
    await screen.findByRole('button', { name: /^Shot 03,/ });
    expect(within(card('03')).getAllByText('03')).toHaveLength(1);
  });

  it('shows queued and generating cards with what the server reserved, and never invents a percent', async () => {
    const api = await open(board);
    // shots 06–08 have an approved keyframe and no clip; 09 and 10 cannot be animated, so the three start as one job for exactly those shots
    const bulk = await screen.findByRole('button', { name: /Generate 3 missing clips/ });
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    await startFrom(confirm, 'Reserve up to $1.30 and start');
    await waitFor(() => expect(screen.getAllByRole('region', { name: 'Running job' })).toHaveLength(1));
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
    const job = screen.getByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('Generate 3 clips');
    expect(within(job).getByText('done').nextSibling).toHaveTextContent('0 of 3');
    expect(job).toHaveTextContent(/^queued/);
    expect(job.textContent).not.toMatch(/%/);
    expect(job.querySelector('.job-track i')).toHaveStyle({ width: '0%' });
    expect(card('08')).toHaveAccessibleName(/queued 3 of 3/);
    // the ledger reserves per job; the meter and the job rows show it, a card never claims an amount
    expect(card('08')).not.toHaveAccessibleName(/reserved|\$/);
    expect(screen.getByRole('button', { name: /^Spend \$5.22 of \$22 planned/ })).toBeInTheDocument();

    api.startJobs();
    await waitFor(() => expect(card('06')).toHaveAccessibleName(/clip · 0:00/), poll);
  });

  // the server's batch job (src/server/pipeline/orchestrator.ts): `pipeline` type, planned shots in `input.itemIds`, and an attempt
  // keyed `shot:<id>:keyframe` only once that shot starts
  const pipelineBatch = (api: FakeApi, attempts: Array<[number, 'submitted' | 'settled' | 'failed']>) => {
    const at = new Date(start - 30_000).toISOString();
    const ordinals = [1, 2, 3, 4, 5];
    api.jobs.push({
      id: '00000000-0000-4000-8000-000000000991', projectId: ninetyDaysId, episodeId: api.projects[0].latestEpisode.id, type: 'pipeline', provider: 'mock', status: attempts.length ? 'running' : 'queued', phase: 'generating',
      progressCurrent: attempts.filter(([, state]) => state === 'settled').length, progressTotal: ordinals.length, reservedUsdMicros: 0,
      input: { action: 'keyframes', intent: 'default', itemIds: ordinals.map(shotId), requests: [], estimates: [] }, result: null, error: null, attempt: 1,
      heartbeatAt: at, cancelRequestedAt: null, nextAttemptAt: null, createdAt: at, updatedAt: at,
      items: attempts.map(([n, state]) => ({ itemKey: `shot:${shotId(n)}:keyframe`, state, providerRequestId: null, error: null })),
    });
  };

  it('says a batch is working between two shots, names the next shot, and shows each waiting card its place', async () => {
    await open(board, 'board', 'normal', (api) => pipelineBatch(api, [[1, 'settled'], [2, 'settled']]));
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent(/^working/);
    expect(job).toHaveTextContent('next: shot 03 · survives refresh and restart');
    expect(within(job).getByText('done').nextSibling).toHaveTextContent('2 of 5');
    expect(job).not.toHaveTextContent(/waiting|item/);
    // each card in the batch says where it stands, not an action it cannot take now
    expect(card('04')).toHaveAccessibleName(/queued 4 of 5, \$0/);
    expect(card('04')).not.toHaveAccessibleName(/open to/);
  });

  it('names the shot in flight, and says queued only before the first shot starts', async () => {
    await open(board, 'board', 'normal', (api) => pipelineBatch(api, [[1, 'settled'], [2, 'submitted']]));
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent('now: shot 02 generating');
    expect(job).not.toHaveTextContent(/item/);
    expect(card('02')).toHaveAccessibleName(/keyframe · 0:30/);
    cleanup();
    await open(board, 'board', 'normal', (api) => pipelineBatch(api, []));
    const queued = await screen.findByRole('region', { name: 'Running job' });
    expect(queued).toHaveTextContent(/^queued/);
    expect(queued).toHaveTextContent('waiting for the worker');
    expect(card('01')).toHaveAccessibleName(/queued 1 of 5/);
  });

  it('says a batch whose first shot failed is working, not waiting for the worker', async () => {
    await open(board, 'board', 'normal', (api) => pipelineBatch(api, [[1, 'failed']]));
    const job = await screen.findByRole('region', { name: 'Running job' });
    expect(job).toHaveTextContent(/^working/);
    expect(job).not.toHaveTextContent('waiting for the worker');
  });

  it('finds a running keyframe job again after a reload, keeps polling, and shows the keyframe when it lands', async () => {
    const api = await open(board, 'board', 'normal', (server) => {
      withoutKeyframe(server);
      runningKeyframeJob(server);
    });
    await screen.findByRole('list', { name: 'Shots in timeline order' });
    expect(card('06')).toHaveAccessibleName(/keyframe · 0:00/);
    expect(screen.getByRole('region', { name: 'Running job' })).toHaveTextContent('Draw 1 keyframe');
    fireEvent.click(card('06'));
    expect(within(inspector()).getByRole('button', { name: 'Drawing' })).toBeInTheDocument();

    api.finishJobs();
    expect(await within(inspector()).findByRole('button', { name: /Approve keyframe v1/ }, poll)).toBeEnabled();
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
  });

  it('stores a drawn keyframe and its approval on the server, so a reload shows both', async () => {
    const api = await open(`${board}?shot=${shotId(6)}`, 'board', 'normal', withoutKeyframe);
    const draw = await within(await screen.findByRole('complementary')).findByRole('button', { name: /Draw keyframe/ });
    await waitFor(() => expect(draw).toBeEnabled());
    fireEvent.click(draw);
    await waitFor(() => expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1));
    await reload(`${board}?shot=${shotId(6)}`);
    expect(await within(await screen.findByRole('complementary')).findByRole('button', { name: /^(In queue|Drawing)/ })).toBeInTheDocument();

    api.finishJobs();
    fireEvent.click(await within(inspector()).findByRole('button', { name: /Approve keyframe v1/ }, poll));
    await waitFor(() => expect(within(inspector()).getByText(/v1 approved/)).toBeInTheDocument());
    expect(writes(api, /^PATCH /)).toEqual([`PATCH /api/shots/${shotId(6)}/approved-keyframe`]);

    await reload(`${board}?shot=${shotId(6)}`);
    expect(await within(await screen.findByRole('complementary')).findByText(/v1 approved/)).toBeInTheDocument();
  });

  it('holds New keyframe on every shot while one draws (one keyframe job at a time), names a shared reference, across a reload, and keeps other work open', async () => {
    // shot 03 (Mara, like 01 and 02) has a clip v2 waiting for review; shot 04 is Celeste only
    const api = await open(`${board}?shot=${shotId(1)}`, 'board', 'normal', (server) => {
      const v1 = server.assets.find((a) => a.shotId === shotId(3) && a.kind === 'clip')!;
      server.assets.push({ ...v1, id: '00000000-0000-4000-8000-000000009996', version: 2, createdAt: '2026-12-28T08:50:00.000Z' });
    });
    const held = "New keyframe opens again when shot 01 is done (they share Mara Quell's reference).";
    const waits = 'New keyframe opens again when shot 01 is done (one keyframe job runs at a time).';
    const newKeyframe = await within(await screen.findByRole('complementary')).findByRole('button', { name: /^New keyframe/ });
    await waitFor(() => expect(newKeyframe).toBeEnabled());
    // a synchronous triple activation is one write
    fireEvent.click(newKeyframe); fireEvent.click(newKeyframe); fireEvent.click(newKeyframe);
    // shot 01's own primary says it is in the job; no lock line repeats it
    expect(await within(inspector()).findByRole('button', { name: /^(In queue|Drawing)/ })).toBeInTheDocument();
    expect(within(inspector()).queryByText(waits)).not.toBeInTheDocument();
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);

    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(await within(inspector()).findByRole('heading', { name: 'Shot 02' })).toBeInTheDocument();
    expect(within(inspector()).getByText(held)).toBeInTheDocument();
    expect(within(inspector()).getByRole('button', { name: /^New keyframe/ })).toBeDisabled();

    await reload(`${board}?shot=${shotId(3)}`);
    expect(await within(await screen.findByRole('complementary')).findByText(held)).toBeInTheDocument();
    expect(within(inspector()).getByRole('button', { name: /^New keyframe/ })).toBeDisabled();
    fireEvent.click(within(inspector()).getByRole('button', { name: /Approve clip v2/ }));
    await waitFor(() => expect(writes(api, /^PATCH /)).toEqual([`PATCH /api/shots/${shotId(3)}/approved-clip`]));

    fireEvent.click(card('04'));
    // Celeste shares no reference with shot 01, but the server runs one keyframe job at a time: shot 04 waits too, and says why
    expect(await within(inspector()).findByText(waits)).toBeInTheDocument();
    expect(within(inspector()).getByRole('button', { name: /^New keyframe/ })).toBeDisabled();

    fireEvent.click(card('03'));
    api.finishJobs();
    await waitFor(() => expect(within(inspector()).queryByText(held)).not.toBeInTheDocument(), poll);
    await waitFor(() => expect(within(inspector()).getByRole('button', { name: /^New keyframe/ })).toBeEnabled());
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
  });

  it('draws every missing keyframe in one confirmed batch: call count and max reservation first, then one missing-scope request', async () => {
    // 06 and 07 were never drawn; 09's draft is approved, so the server's `missing` keyframes are exactly 06 and 07
    const api = await open(board, 'board', 'normal', (server) => {
      withoutKeyframe(server);
      server.assets = server.assets.filter((a) => a.shotId !== shotId(7));
      Object.assign(server.shots.find((s) => s.id === shotId(7))!, { approvedKeyframeAssetId: null, approvedClipAssetId: null });
      allAnimatable(server);
    });
    const bulk = await screen.findByRole('button', { name: /Generate 2 missing keyframes/ });
    expect(bulk).toHaveClass('primary');
    expect(card('06')).toHaveAccessibleName(/not started, open to draw/);
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    expect(confirm).toHaveTextContent('2 calls · flux-3 klein · 1K');
    await startFrom(confirm, 'Reserve up to $0.02 and start');
    await screen.findByRole('region', { name: 'Running job' });
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
    expect(api.jobs.at(-1)!.items.map((i) => i.itemKey)).toEqual([shotId(6), shotId(7)]);
  });

  it('starts the missing-keyframes batch in mock mode and every keyframe lands on its card', async () => {
    const api = await open(board, 'board', 'normal', (server) => {
      server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
      withoutKeyframe(server);
      server.assets = server.assets.filter((a) => a.shotId !== shotId(7));
      Object.assign(server.shots.find((s) => s.id === shotId(7))!, { approvedKeyframeAssetId: null, approvedClipAssetId: null });
      allAnimatable(server);
    });
    // free work has nothing to confirm: one click starts it, with no $0.00 table to read
    const bulk = await screen.findByRole('button', { name: /Generate 2 missing keyframes\s*\$0 · free/ });
    expect(bulk).not.toHaveAttribute('popovertarget');
    await waitFor(() => expect(bulk).toBeEnabled());
    fireEvent.click(bulk);
    await screen.findByRole('region', { name: 'Running job' });
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
    expect(api.jobs.at(-1)!.items.map((i) => i.itemKey)).toEqual([shotId(6), shotId(7)]);
    api.finishJobs();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument(), poll);
    for (const n of ['06', '07']) expect(card(n)).not.toHaveAccessibleName(/not started/);
  });

  it('offers a keyframe from the shot prompt when no cast or props are visible', async () => {
    await open(board, 'board', 'normal', (server) => {
      withoutKeyframe(server);
      const insert = server.shots.find((shot) => shot.id === shotId(6))!;
      insert.content = { ...ShotListShot.parse(insert.content), castSlugs: [], propSlugs: [] };
    });
    await screen.findByRole('list', { name: 'Shots in timeline order' });
    fireEvent.click(card('06'));
    expect(within(inspector()).getByText('Shot prompt only. No cast or props in this shot.')).toBeInTheDocument();
    await waitFor(() => expect(within(inspector()).getByRole('button', { name: /^Draw keyframe/ })).toBeEnabled());
  });

  it('unions one missing and one stale keyframe into one request', async () => {
    const api = await open(board, 'board', 'normal', (server) => {
      server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
      withoutKeyframe(server);
    });
    const bulk = await screen.findByRole('button', { name: /^Generate 2 keyframes/ });
    await waitFor(() => expect(bulk).toBeEnabled());
    fireEvent.click(bulk);
    await screen.findByRole('region', { name: 'Running job' });
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
    expect(api.jobs.at(-1)!.items.map((item) => item.itemKey)).toEqual([shotId(6), shotId(10)]);
  });

  it('keeps the mock one-click batch off until its estimate answers, so a fast click meets the lock reason, not a refusal', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('the held estimate was never released within 10 s')), 10_000);
      release = () => { clearTimeout(deadline); resolve(); };
    });
    try {
      const api = await open(board, 'board', 'normal', (server) => {
        server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
        withoutKeyframe(server);
        server.blockedReason = 'an approved character reference is required for Sora';
        const serve = globalThis.fetch;
        vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
          if (String(input).endsWith('/estimate')) await held;
          return serve(input, init);
        });
      });
      const bulk = await screen.findByRole('button', { name: /^Generate 2 keyframes/ });
      expect(bulk, 'a click before the estimate answers would skip the blocked reason').toBeDisabled();
      fireEvent.click(bulk);
      release();
      expect(await screen.findByText('Keyframes wait on the cast.')).toBeInTheDocument();
      expect(bulk).toBeDisabled();
      expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);
    } finally {
      release();
      await held.catch(() => undefined);
    }
  });

  it('keeps the mock one-click batch usable when its estimate fails: the click is free and the route still checks', async () => {
    const api = await open(board, 'board', 'normal', (server) => {
      server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
      withoutKeyframe(server);
      server.failNext(/estimate$/);
    });
    const bulk = await screen.findByRole('button', { name: /^Generate 2 keyframes/ });
    await waitFor(() => expect(bulk, 'a failed estimate must not leave the free batch off with no reason').toBeEnabled());
    fireEvent.click(bulk);
    await screen.findByRole('region', { name: 'Running job' });
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
  });

  it('says a paid batch estimate failed inside its confirm, and asks again on Try again', async () => {
    const api = await open(board, 'board', 'normal', (server) => server.failNext(/estimate$/));
    const bulk = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    const alert = await within(confirm).findByRole('alert', { hidden: true });
    expect(alert).toHaveTextContent('The estimate did not load: The local server did not answer.');
    expect(within(confirm).getByRole('button', { name: 'Reserve and start', hidden: true })).toBeDisabled();
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again', hidden: true }));
    await startFrom(confirm, 'Reserve up to $0.01 and start');
    expect(within(confirm).queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Draw 1 keyframe');
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
  });

  it('says keyframes wait on an approved cast reference, locks the batch, and points at cast', async () => {
    const api = await open(board, 'board', 'normal', (server) => {
      server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
      withoutKeyframe(server);
      server.blockedReason = 'an approved character reference is required for Sora';
    });
    const banner = await screen.findByText('Keyframes wait on the cast.');
    expect(banner.closest('.banner')).toHaveTextContent('an approved character reference is required for Sora');
    expect(screen.getByRole('link', { name: /Open cast & look/ })).toHaveAttribute('href', `/projects/${ninetyDaysId}/cast`);
    expect(screen.getByRole('link', { name: /Open cast & look/ })).toHaveClass('primary');
    const bulk = screen.getByRole('button', { name: /^Generate 2 keyframes/ });
    expect(bulk).toBeDisabled();
    expect(bulk).toHaveAccessibleDescription('an approved character reference is required for Sora');
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);
  });

  it('marks a stale shot as source changed and keeps its old keyframe on the card', async () => {
    await open(board);
    await screen.findByRole('list', { name: 'Shots in timeline order' });
    expect(card('10')).toHaveAccessibleName(/source changed, open to redo/);
    expect(within(card('10')).getByRole('img')).toHaveAccessibleName(/Shot 10 keyframe v1/);
    expect(within(card('10')).getByRole('img')).toHaveAttribute('src', expect.stringMatching(/^\/api\/assets\//));
  });

  it('redoes a finished episode after a story change in batches: one job per step, a review for each redo, then the rebuild', async () => {
    // the episode is cut from 10 approved clips; then the story changed and every shot went stale
    const api = await open(board, 'episode', 'normal', (server) => {
      // copies, never the shared fixture objects, so nothing leaks into the next test
      server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
      server.shots = server.shots.map((shot) => ({ ...shot, staleAt: '2026-12-28T08:58:00.000Z' }));
    });
    const generated = () => writes(api, /^POST .*\/generate$/);
    const lastJob = () => api.jobs.at(-1)!.items.map((i) => i.itemKey);
    const all = api.shots.map((s) => s.id);
    const redoKeyframes = await screen.findByRole('button', { name: /^Redo 10 stale keyframes/ });
    expect(redoKeyframes, 'the next step is the one filled primary').toHaveClass('primary');
    await waitFor(() => expect(redoKeyframes).toBeEnabled());
    fireEvent.click(redoKeyframes);
    await screen.findByRole('region', { name: 'Running job' });
    expect(generated(), 'one request').toHaveLength(1);
    expect(lastJob(), 'one job for every shot').toEqual(all);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    api.finishJobs();
    // the redone keyframes are newer than the stale approved ones: they are offered for review
    const reviewKeyframes = await screen.findByRole('button', { name: 'Review 10 keyframes' }, poll);
    expect(reviewKeyframes).toHaveClass('primary');
    fireEvent.click(reviewKeyframes);
    fireEvent.click(screen.getByRole('button', { name: /^Approve 10 keyframes\s*\$0$/ }));
    // the old clips and cut go stale: one combined preview for the batch, confirmed once
    const sheet = (await screen.findByText('Approving 10 keyframes will make 11 clips, 1 episode cut and 1 subtitle file stale; the current episode stays playable.')).closest('dialog')!;
    fireEvent.click(within(sheet).getByText('Confirm approval'));
    expect(await screen.findByRole('status')).toHaveTextContent('Approved 10 keyframes.');

    // approving a new keyframe stales the clip made from the old one: the cards and the header say so, and one step redoes them
    expect(card('01')).toHaveAccessibleName(/clip v1 stale, open to redo/);
    expect(screen.getByText(/^10 shots ·/)).toHaveTextContent('clips 0 of 10');
    const redoClips = await screen.findByRole('button', { name: /^Redo 10 stale clips/ });
    expect(redoClips).toHaveClass('primary');
    expect(screen.getByRole('button', { name: /^Rebuild/ })).toHaveAccessibleName(/10 clips to go$/);
    await waitFor(() => expect(redoClips).toBeEnabled());
    fireEvent.click(redoClips);
    await waitFor(() => expect(generated()).toHaveLength(2));
    expect(lastJob()).toEqual(all);

    vi.setSystemTime(start + 60_000); // the clips land a minute after the keyframe approvals
    api.finishJobs();
    fireEvent.click(await screen.findByRole('button', { name: 'Review 10 clips' }, poll));
    fireEvent.click(screen.getByRole('button', { name: /^Approve 10 clips\s*\$0$/ }));
    expect(await screen.findByRole('status')).toHaveTextContent('Approved 10 clips.');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Rebuild/ })).toHaveClass('primary'));
    expect(screen.getByText(/^10 shots ·/)).toHaveTextContent('clips 10 of 10');
    // a clip redone because its keyframe changed is not a retry
    expect(card('01')).toHaveAccessibleName(/clip v2$/);
  }, 20_000);

  it('shows a start refused because another job of its kind runs as a wait, not an error', async () => {
    const api = await open(`${board}?shot=${shotId(6)}`, 'board', 'normal', (server) => { server.projects[0] = { ...server.projects[0], providerMode: 'mock' }; });
    const serve = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => (init?.method === 'POST' && input.endsWith('/generate')
      ? new Response(JSON.stringify({ error: 'job_running', activeJobId: uid(990), blockedReason: 'a clip job is already running; this one can start when it finishes' }), { status: 409 })
      : serve(input, init)));
    const animate = await within(await screen.findByRole('complementary')).findByRole('button', { name: /^Animate/ });
    await waitFor(() => expect(animate).toBeEnabled());
    fireEvent.click(animate);
    expect(await screen.findByText('Waiting for the running clip job.')).toBeInTheDocument();
    expect(screen.getByText('One job of each kind runs at a time, so this one did not start. It opens again when that job is done. Nothing was reserved.')).toBeInTheDocument();
    expect(screen.queryByText('Start it again now. Nothing was reserved.')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.jobs.filter((j) => j.status === 'queued')).toHaveLength(0);
  });

  it('shows the line burned into the picture in the inspector, without the speaker label', async () => {
    await open(`${board}?shot=${shotId(4)}`, 'board', 'normal', (server) => {
      server.shots = server.shots.map((shot) => {
        if (shot.id !== shotId(4)) return shot;
        const { subtitle: _drop, ...content } = shot.content as { subtitle?: string };
        void _drop;
        return { ...shot, content: { ...content, dialogue: 'Mara: You knew all along.' } };
      });
    });
    const text = await within(await screen.findByRole('complementary')).findByRole('region', { name: 'Subtitle and prompts' });
    expect(within(text).getByText('Line on screen').nextSibling).toHaveTextContent(/^You knew all along\.$/);
  });

  it('names a partial batch failure, keeps finished clips, and retries only the failure', async () => {
    const api = await open(board, 'board', 'normal', allAnimatable);
    const bulk = await screen.findByRole('button', { name: /Generate 5 missing clips/ });
    await startFrom(document.getElementById(bulk.getAttribute('popovertarget')!)!, 'Reserve up to $2.20 and start');
    await screen.findByRole('region', { name: 'Running job' });
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1);
    api.failItem(shotId(8), false);
    api.finishJobs();
    const banner = await screen.findByText(/4 of 5 clips finished/, {}, poll);
    const alert = banner.closest<HTMLElement>('[role="alert"]')!;
    expect(alert).toHaveTextContent('4 of 5 clips finished. Shot 08 failed.');
    expect(alert).toHaveTextContent('The provider rejected the request. It was not charged; its reservation was released. The 4 finished clips are kept.');
    expect(card('08')).toHaveAccessibleName(/clip failed, attempt 0 · not charged/);
    // a new clip waits for review; it is not in the cut until it is approved
    expect(card('07')).toHaveAccessibleName(/clip v1, needs review/);

    vi.setSystemTime(start + 60_000); // the retry is a newer job
    fireEvent.click(within(alert).getByRole('button', { name: /Retry 1 failed clip/ }));
    await waitFor(() => expect(card('08')).toHaveAccessibleName(/queued 1 of 1/));
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'Running job' })).toHaveTextContent('Generate 1 clip');
  });

  it('shows a content-rejected clip as edit-only on the board and in the inspector', async () => {
    const api = await open(`${board}?shot=${shotId(6)}`, 'board', 'normal', (server) => {
      const at = new Date(start).toISOString();
      const shot = server.shots.find((s) => s.id === shotId(6))!;
      server.jobs.push({
        id: uid(990), projectId: ninetyDaysId, episodeId: shot.episodeId, type: 'pipeline', provider: 'fal', status: 'failed', phase: 'failed',
        progressCurrent: 0, progressTotal: 2, reservedUsdMicros: 0, result: null, error: null, attempt: 1,
        input: { action: 'clips', itemIds: [shot.id, shotId(7)], requests: [{ kind: 'clip', input: { shot: shot.content, keyframe: { assetId: shot.approvedKeyframeAssetId } } }] },
        heartbeatAt: at, cancelRequestedAt: null, nextAttemptAt: null,
        items: [{ itemKey: `shot:${shot.id}:clip`, state: 'failed', providerRequestId: 'test-rejection', error: { code: 'content_rejected' } }],
        createdAt: at, updatedAt: at,
      });
    });
    expect(await screen.findByRole('button', { name: /^Shot 06,.*rejected by the provider’s content check/i })).toBeInTheDocument();
    const shotInspector = await screen.findByRole('complementary');
    const rejection = within(shotInspector).getByRole('alert');
    expect(rejection).toHaveTextContent(/settled at the reserved amount/i);
    expect(rejection).toHaveTextContent('Edit the shot action or motion prompt.');
    expect(within(rejection).getByRole('link', { name: 'Edit shot' })).toHaveAttribute('href', expect.stringContaining('/story'));
    expect(within(shotInspector).getByRole('link', { name: 'Edit shot before regenerating' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Retry/ })).not.toBeInTheDocument();
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);

    const shot = api.shots.find((s) => s.id === shotId(6))!;
    shot.content = { ...ShotListShot.parse(shot.content), motionPrompt: 'She stops and looks back.' };
    await reload(`${board}?shot=${shotId(6)}`);
    expect(within(await screen.findByRole('complementary')).getByRole('button', { name: /^Animate/ })).toBeInTheDocument();
  });

  it('turns paid work off at the planned $22 and keeps approvals and assembly open, since they spend nothing', async () => {
    await open(`${board}?shot=${shotId(9)}`, 'board', 'stop');
    expect(await screen.findByRole('button', { name: /^Spend \$22.00 of \$22 planned, planned cap reached/ })).toBeInTheDocument();
    expect(within(await screen.findByRole('complementary')).getByRole('button', { name: /Approve keyframe v1/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Redo 1 stale keyframe/ })).toBeDisabled();
    // assembly waits only on clips, never on spend
    expect(screen.getByRole('button', { name: /^Assemble/ })).toHaveAccessibleName(/^Assemble\s*5 clips to go$/);
    expect(screen.getAllByText(/Planned spend reached/)[0]).toBeInTheDocument();
    cleanup();
    await open(board, 'ready', 'stop');
    expect(await screen.findByRole('button', { name: /^Assemble/ })).toBeEnabled();
  });

  it.each([
    ['under the cap', 'paused', '$5.38'],
    ['after an overcharge past both caps', 'overcharged', '$25.40'],
  ] as const)('locks only paid work %s while the server safety pause is on, and names the pause, not the cap', async (_, spend, used) => {
    const api = await open(`${board}?shot=${shotId(9)}`, 'board', spend);
    expect(await screen.findByRole('button', { name: `Spend ${used} of $22 planned, paid generation paused. Show details` })).toBeInTheDocument();
    const redo = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    expect(redo).toBeDisabled();
    // the board's stop banner and the inspector's paid actions give the same reason
    const reasons = screen.getAllByText('Paid generation is paused: a provider charged more than its reserved estimate.');
    expect(within(inspector()).getAllByText('Paid generation is paused: a provider charged more than its reserved estimate.').length).toBeGreaterThan(0);
    expect(reasons.map((el) => el.closest('.banner')).find(Boolean)).toHaveTextContent(
      'Paid generation is paused: a provider charged more than its reserved estimate.Assembly spends nothing, so the stop does not block it. The pause stays on, even after a restart, until you resume it in the ledger.');
    expect(screen.queryByText(/Planned spend reached/)).not.toBeInTheDocument();
    expect(within(inspector()).getByRole('button', { name: /Approve keyframe v1/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Assemble/ })).toHaveAccessibleName(/^Assemble\s*5 clips to go$/);
    fireEvent.click(redo);
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);
  });

  it('unlocks the board as soon as the user resumes paid generation from the ledger, with no reload', async () => {
    const api = await open(`${board}?shot=${shotId(9)}`, 'board', 'paused');
    const redo = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    expect(redo).toBeDisabled();
    const meter = screen.getByRole('button', { name: /^Spend .*paid generation paused/ });
    const popover = document.getElementById(meter.getAttribute('popovertarget') ?? '')!;
    fireEvent.click(within(popover).getByRole('button', { name: 'Resume paid generation…', hidden: true }));
    fireEvent.click(within(popover).getByRole('button', { name: 'Resume paid generation', hidden: true }));
    await screen.findByRole('button', { name: 'Spend $5.38 of $22 planned. Show details' });
    expect(screen.queryAllByText('Paid generation is paused: a provider charged more than its reserved estimate.'), 'the board banner and inspector drop the pause').toHaveLength(0);
    expect(screen.getByRole('button', { name: /Redo 1 stale keyframe/ })).toBeEnabled();
    expect(writes(api, /^POST \/api\/spend\/resume$/)).toHaveLength(1);
  });

  it.each(['paused', 'overcharged'] as const)('leaves a mock project unlocked while the paid safety pause is on (%s)', async (spend) => {
    await open(board, 'board', spend, (server) => { server.projects[0] = { ...server.projects[0], providerMode: 'mock' }; });
    const redo = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    await waitFor(() => expect(redo).toBeEnabled());
    // the ledger popover still explains the pause; the board raises no stop banner for $0 work
    expect(screen.queryByText('Paid generation is paused: a provider charged more than its reserved estimate.')).not.toBeInTheDocument();
  });

  it('counts reservations toward the stop: settled alone under the cap still locks paid work', async () => {
    const { paidLock } = await import('../../src/client/screens/production/model');
    const spend = (settled: number, reserved: number) => ({ settledUsdMicros: settled, reservedUsdMicros: reserved, openReservations: 0, plannedCapUsdMicros: 22_000_000, hardCapUsdMicros: 25_000_000, paidDisabled: false, pausedBy: null, callsByModel: [], unattributedUsdMicros: 0 });
    expect(paidLock(spend(21_500_000, 0), 'fal', 400_000)).toBeNull();
    expect(paidLock(spend(21_500_000, 500_000), 'fal', 9_000)).toMatch(/Paid generation is off/);
    expect(paidLock(spend(21_500_000, 500_000), 'fal', null)).toMatch(/Paid generation is off/);
    expect(paidLock(spend(21_500_000, 200_000), 'fal', 400_000)).toMatch(/Needs up to \$0.40; \$0.30 is left/);
    expect(paidLock(spend(22_000_000, 0), 'mock', 0)).toBeNull();
  });

  it('shows the call count and the server estimate before a bulk action starts', async () => {
    const api = await open(board);
    const bulk = await screen.findByRole('button', { name: /Redo 1 stale keyframe/ });
    fireEvent.click(bulk);
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    // the confirm is a native popover; jsdom does not toggle it, so read it through the button's popovertarget
    const confirm = document.getElementById(bulk.getAttribute('popovertarget')!)!;
    expect(confirm).toHaveTextContent('1 call');
    await waitFor(() => expect(confirm).toHaveTextContent('105.0 s$0.01'));
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);
    await startFrom(confirm, 'Reserve up to $0.01 and start');
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Draw 1 keyframe');
  });

  it('points a shot at another stored version with one server write, and keeps every version', async () => {
    const api = await open(`${board}?shot=${shotId(2)}`);
    const panel = await screen.findByRole('complementary');
    const history = () => within(inspector()).getByRole('region', { name: 'History' });
    expect(within(history()).getByText('clip v2').parentElement).toHaveTextContent('in use');
    fireEvent.click(within(panel).getByRole('button', { name: 'Use clip v1' }));
    await waitFor(() => expect(within(history()).getByText('clip v1').parentElement).toHaveTextContent('in use'));
    expect(writes(api, /^PATCH /)).toEqual([`PATCH /api/shots/${shotId(2)}/approved-clip`]);
    expect(within(inspector()).getByRole('button', { name: 'Use clip v2' })).toBeInTheDocument();
  });

  it('shows the media startup action before an assembly attempt', async () => {
    const api = installFakeApi({ production: 'ready', mediaError: 'install ffmpeg-full: brew install ffmpeg-full' });
    await render$(board);

    expect(await screen.findByRole('alert')).toHaveTextContent('Episode assembly is unavailable.install ffmpeg-full: brew install ffmpeg-full');
    expect(writes(api, /^POST .*assemble$/)).toHaveLength(0);
  });

  it('waits to assemble until every shot has an approved clip, and names the remaining count', async () => {
    const api = await open(board);
    const assemble = await screen.findByRole('button', { name: /^Assemble/ });
    expect(assemble).toBeDisabled();
    expect(assemble).toHaveAccessibleName(/^Assemble\s*5 clips to go$/);
    expect(assemble).toHaveAccessibleDescription('Assembly needs an approved clip for every shot: 5 clips to go.');
    fireEvent.click(assemble);
    expect(writes(api, /^POST .*assemble$/)).toHaveLength(0);
  });

  it('counts an approved clip made stale by a newer keyframe as missing', async () => {
    await open(board, 'ready', 'normal', (server) => { server.assets.find((a) => a.shotId === shotId(3) && a.kind === 'clip')!.staleAt = new Date(start).toISOString(); });
    expect(await screen.findByRole('button', { name: /^Assemble/ })).toHaveAccessibleName(/^Assemble\s*1 clip to go$/);
  });

  it('never waits on a shot that left the shot list: its stale row has no clip, yet Assemble is ready', async () => {
    const api = await open(board, 'ready', 'normal', (server) => {
      // a newer shot list dropped ordinal 11: the server keeps its row, stale, and assembles without it
      const last = server.shots.find((s) => s.id === shotId(10))!;
      server.shots.push({ ...last, id: uid(911), ordinal: 11, approvedKeyframeAssetId: null, approvedClipAssetId: null, staleAt: new Date(start).toISOString() });
    });
    const assemble = await screen.findByRole('button', { name: /^Assemble/ });
    expect(assemble, 'a removed shot is not a clip to go').toHaveAccessibleName(/^Assemble\s*\$0$/);
    expect(assemble).toBeEnabled();
    expect(api.shots).toHaveLength(11);
  });

  it('names the shots without a clip when assembly is refused after one went missing elsewhere, with one recovery action', async () => {
    const api = await open(board, 'ready');
    const assemble = await screen.findByRole('button', { name: /^Assemble/ });
    expect(assemble).toBeEnabled();
    for (const n of [6, 7]) api.shots.find((s) => s.id === shotId(n))!.approvedClipAssetId = null; // another tab, meanwhile
    fireEvent.click(assemble);
    const alert = await screen.findByText(/Assembly needs a clip for every shot/);
    expect(alert).toHaveTextContent('Assembly needs a clip for every shot. Shots 06, 07 have none.');
    expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open shot 06' }));
    expect(await screen.findByRole('heading', { name: 'Shot 06' })).toBeInTheDocument();
  });

  it('offers caption repair or an explicit subtitle-free assembly when clips are ready', async () => {
    const api = await open(board, 'ready', 'normal', (server) => {
      for (const shot of server.shots) {
        const content = shot.content as Record<string, unknown>;
        delete content.subtitle;
        delete content.dialogue;
      }
    });
    expect(await screen.findByRole('button', { name: /^Write captions/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Assemble without subtitles/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Assemble ·/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Write captions/ }));
    const confirm = document.getElementById('confirm-write-captions')!;
    expect(confirm).toBeInTheDocument();
    await waitFor(() => expect(confirm).toHaveTextContent('gemini 3.8 flash'));
    expect(confirm).not.toHaveTextContent('gpt-oss-20b');
    expect(writes(api, /^POST .*\/generate$/)).toHaveLength(0);
    await startFrom(confirm, /Reserve up to .* and start/);
    await waitFor(() => expect(writes(api, /^POST .*\/estimate$/)).toHaveLength(2));
    await waitFor(() => expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1));
    const runningJob = await screen.findByRole('region', { name: 'Running job' });
    expect(runningJob).toHaveTextContent('Writing captions');
    expect(runningJob).toHaveTextContent('gemini 3.8 flash');
    expect(runningJob).not.toHaveTextContent('gpt-oss-20b');
    api.finishJobs();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Assemble/ })).toBeInTheDocument(), poll);
  });

  it('shows a caption estimate failure, retries it, and restores popover focus', async () => {
    const api = await open(board, 'ready', 'normal', (server) => {
      for (const shot of server.shots) shot.content = { ...(shot.content as object), subtitle: undefined, dialogue: undefined };
      server.failNext(/estimate$/);
    });
    const trigger = await screen.findByRole('button', { name: /^Write captions/ });
    const confirm = document.getElementById('confirm-write-captions')!;
    const opened = new Event('toggle');
    Object.defineProperty(opened, 'newState', { value: 'open' });
    fireEvent(confirm, opened);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel', hidden: true }));
    const alert = await waitFor(() => within(confirm).getByRole('alert', { hidden: true }), { timeout: 4000 });
    expect(alert).toHaveTextContent('The estimate did not load: The local server did not answer.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again', hidden: true }));
    await waitFor(() => expect(within(confirm).getByRole('button', { name: /Reserve up to .* and start/, hidden: true })).toBeEnabled());
    const closed = new Event('toggle');
    Object.defineProperty(closed, 'newState', { value: 'closed' });
    fireEvent(confirm, closed);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(trigger);
    expect(writes(api, /^POST .*\/estimate$/)).toHaveLength(2);
  });

  it('sends the explicit none mode for subtitle-free assembly', async () => {
    const api = await open(board, 'ready', 'normal', (server) => {
      for (const shot of server.shots) shot.content = { ...(shot.content as object), subtitle: undefined, dialogue: undefined };
    });
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble without subtitles/ }));
    await waitFor(() => expect(api.jobs.find((job) => job.type === 'assemble')?.input).toEqual({ subtitleMode: 'none' }));
    expect(screen.getByRole('region', { name: 'Running job' })).toHaveTextContent('cutting approved clips without subtitles');
  });

  it('assembles once every shot has a clip, and the running job shows once', async () => {
    const api = await open(board, 'ready');
    fireEvent.click(await screen.findByRole('button', { name: /^Assemble/ }));
    expect(await screen.findByRole('region', { name: 'Running job' })).toHaveTextContent('Assembling episode · local cut · $0');
    expect(screen.getAllByRole('region', { name: 'Running job' })).toHaveLength(1);
    expect(writes(api, /^POST .*assemble$/)).toHaveLength(1);
    expect(api.jobs.find((job) => job.type === 'assemble')?.input).toEqual({ subtitleMode: 'required' });
    api.finishJobs();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Running job' })).not.toBeInTheDocument(), poll);
    // the finished edit is the next step: watch it; cutting the same clips again waits until something changes
    const watch = await screen.findByRole('link', { name: 'Watch episode' });
    expect(watch).toHaveAttribute('href', review);
    expect(watch).toHaveClass('primary');
    expect(screen.getByText(/^Episode ready: edit v1/).closest('.banner')).toHaveTextContent('It is cut from every approved clip, and nothing has changed since.');
    const rebuild = screen.getByRole('button', { name: /^Rebuild/ });
    expect(rebuild).toHaveAccessibleName(/^Rebuild\s*up to date$/);
    expect(rebuild).toBeDisabled();
    expect(rebuild).not.toHaveClass('primary');
    expect(rebuild).toHaveAccessibleDescription(/^Nothing changed since edit v1 was cut\./);
    expect(screen.queryByRole('button', { name: /^Assemble/ })).not.toBeInTheDocument();
    fireEvent.click(rebuild);
    expect(writes(api, /^POST .*assemble$/)).toHaveLength(1);
  });

  it('shows a paid action the server blocks with its reason and no price, never $0.00', async () => {
    await open(`${board}?shot=${shotId(4)}`, 'episode', 'normal', (server) => { server.blockedReason = 'an approved keyframe is required for every clip'; });
    const panel = await screen.findByRole('complementary');
    expect(await within(panel).findAllByText('an approved keyframe is required for every clip')).not.toHaveLength(0);
    for (const name of [/^New clip/, /^Check clip/]) {
      const action = within(panel).getByRole('button', { name });
      // the locked primary stays focusable and names its lock line; the check action is plainly disabled
      if (name.source === '^New clip') {
        expect(action).toHaveAttribute('aria-disabled', 'true');
        expect(action).toHaveAccessibleDescription('an approved keyframe is required for every clip');
      } else expect(action).toBeDisabled();
      expect(action, 'a blocked estimate priced no call; its zero reserve is not a price').not.toHaveTextContent('$');
    }
    // a batch with one blocked request shows no partial sum either
    const { estimateLabel } = await import('../../src/client/screens/production/model');
    const priced = { maxReservationUsdMicros: 400_000 } as EstimateResponse;
    expect(estimateLabel([priced, priced], 'fal', true)).toBe('up to $0.80');
    expect(estimateLabel([priced, { maxReservationUsdMicros: 0, blockedReason: 'an approved keyframe is required for every clip' } as EstimateResponse], 'fal', true)).toBeUndefined();
  });

  it('shows a clip check judged against an old end position as out of date, with a priced check again and no verdict', async () => {
    // shot 02's clip check says the clip differs; it judged the shot before this end position was written
    const api = await open(`${board}?shot=${shotId(2)}`, 'checked', 'normal', (server) => {
      Object.assign(server.shots.find((s) => s.id === shotId(2))!.content as object, { endState: 'Julian lets go of the contract on Mara\'s side.' });
    });
    const panel = await screen.findByRole('region', { name: 'Clip v2 check' });
    expect(within(panel).getByRole('heading')).toHaveTextContent('Check out of date');
    expect(panel).toHaveTextContent('The end position changed after this check.');
    expect(panel, 'the old verdict and its findings are not shown as current').not.toHaveTextContent(/differs|Not visible/);
    const again = within(panel).getByRole('button', { name: /^Check again/ });
    await waitFor(() => expect(again).toHaveTextContent('$0.02'));
    expect(writes(api, /^POST .*\/generate$/), 'the edit starts no check by itself').toHaveLength(0);
    expect(card('02')).toHaveAccessibleName(/Keyframe differs from the shot/);
    expect(card('02'), 'the card drops the outdated clip verdict').not.toHaveAccessibleName(/Clip differs/);
    fireEvent.click(again);
    await waitFor(() => expect(writes(api, /^POST .*\/generate$/)).toHaveLength(1));
  });

  it('starts nothing on a click of a primary locked only on the client, under an estimate the server would accept', async () => {
    const pause = 'Paid generation is paused: a provider charged more than its reserved estimate.';
    const api = await open(`${board}?shot=${shotId(4)}`, 'episode', 'paused');
    const panel = await screen.findByRole('complementary');
    const action = await within(panel).findByRole('button', { name: /^New clip/ });
    await waitFor(() => expect(action).toHaveAttribute('aria-disabled', 'true'));
    expect(action).toHaveAccessibleDescription(pause);
    expect(action, 'the estimate answered unblocked, so only the client lock holds the click').toHaveTextContent('$');
    fireEvent.click(action);
    // without the client guard the click estimates, then generates: let that chain settle before checking nothing started
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes(api, /^POST .*\/generate$/), 'a click on the locked action starts nothing').toHaveLength(0);
  });

  it('keeps Watch episode in the header while a done shot is inspected, and a new clip there is not the primary', async () => {
    await open(`${board}?shot=${shotId(4)}`, 'episode');
    const panel = await screen.findByRole('complementary');
    const newClip = await within(panel).findByRole('button', { name: /^New clip/ });
    expect(newClip, 'a done shot whose clip is in the cut has nothing filled to do').not.toHaveClass('primary');
    const watch = screen.getByRole('link', { name: 'Watch episode' });
    expect(watch).toHaveAttribute('href', review);
    expect(watch, 'one filled primary per view: the inspector owns it').not.toHaveClass('primary');
    fireEvent.click(within(panel).getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Watch episode' })).toHaveClass('primary'));
  });

  it('offers a primary rebuild once a change stales the edit, and no watch step for an out-of-date cut', async () => {
    await open(board, 'episode', 'normal', (api) => { api.assets.find((a) => a.id === episodeId)!.staleAt = new Date(start).toISOString(); });
    const rebuild = await screen.findByRole('button', { name: /^Rebuild/ });
    expect(rebuild).toHaveAccessibleName(/^Rebuild\s*\$0$/);
    expect(rebuild).toBeEnabled();
    expect(rebuild).toHaveClass('primary');
    expect(screen.queryByRole('link', { name: 'Watch episode' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Episode ready/)).not.toBeInTheDocument();
  });

  it('keeps the open shot in the URL: one history entry to open it, none to step shots, and back closes it', async () => {
    await open(board);
    const entries = window.history.length;
    const shotParam = () => new URLSearchParams(window.location.search).get('shot');
    fireEvent.click(await screen.findByRole('button', { name: /^Shot 03,/ }));
    await screen.findByRole('heading', { name: 'Shot 03' });
    expect(shotParam()).toBe(shotId(3));
    expect(window.history.length).toBe(entries + 1);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    await screen.findByRole('heading', { name: 'Shot 04' });
    expect(shotParam()).toBe(shotId(4));
    fireEvent.click(card('06'));
    await screen.findByRole('heading', { name: 'Shot 06' });
    expect(shotParam()).toBe(shotId(6));
    expect(window.history.length, 'stepping and picking shots add no entries').toBe(entries + 1);
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(shotParam()).toBeNull();
    expect(document.activeElement).toBe(card('06'));
    act(() => window.history.forward());
    expect(await screen.findByRole('heading', { name: 'Shot 06' })).toBeInTheDocument();
    // closing returns to the entry before the shot opened, so no closed-board entry is left behind
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(shotParam()).toBeNull();
    expect(window.history.length).toBe(entries + 1);
  });

  it('asks for an exact end position beside the approval of an end frame', async () => {
    await open(`${board}?shot=${shotId(7)}`, 'board', 'normal', (server) => {
      const shot = server.shots.find((s) => s.id === shotId(7))!;
      Object.assign(shot.content as object, { endState: 'The safe door stands wide open.' });
      const start = server.assets.find((a) => a.id === shot.approvedKeyframeAssetId)!;
      server.assets.push({ ...start, id: uid(4701), kind: 'end_keyframe', version: 1, metadata: { sourceAssetId: start.id } });
    });
    const panel = await screen.findByRole('complementary');
    const approve = await within(panel).findByRole('button', { name: /^Approve end frame v1/ });
    expect(approve.closest('div')!.parentElement).toHaveTextContent('Approve only if it shows the end position. A near miss makes worse motion than no end frame.');
  });

  it('lets an unused end frame go: it stops waiting for review after a reload, nothing is deleted, and a new end frame waits again', async () => {
    const path = `${board}?shot=${shotId(7)}`;
    const api = await open(path, 'board', 'normal', (server) => {
      const shot = server.shots.find((s) => s.id === shotId(7))!;
      Object.assign(shot.content as object, { endState: 'The safe door stands wide open.' });
      const start = server.assets.find((a) => a.id === shot.approvedKeyframeAssetId)!;
      server.assets.push({ ...start, id: uid(4701), kind: 'end_keyframe', version: 1, metadata: { sourceAssetId: start.id } });
    });
    const panel = await screen.findByRole('complementary');
    expect(card('07')).toHaveAccessibleName(/, end frame v1 needs review$/);
    expect(within(panel).getByText('v1 needs review')).toBeInTheDocument();
    fireEvent.click(await within(panel).findByRole('button', { name: /^Don’t use an end frame/ }));
    await waitFor(() => expect(card('07')).toHaveAccessibleName(/, end frame v1 not used$/));
    expect(within(inspector()).getByText('v1 not used')).toBeInTheDocument();
    expect(inspector()).toHaveTextContent('End frame v1 is not used. The clip runs without an end frame.');
    // one write, no impact preview: letting an unused end frame go stales nothing, and deletes nothing
    expect(writes(api, /dismissed-end-keyframe$/)).toEqual([`PATCH /api/shots/${shotId(7)}/dismissed-end-keyframe`]);
    expect(writes(api, /impact/)).toHaveLength(0);
    expect(api.assets.find((a) => a.id === uid(4701))).toMatchObject({ kind: 'end_keyframe', staleAt: null });
    await reload(path);
    await waitFor(() => expect(card('07')).toHaveAccessibleName(/, end frame v1 not used$/));
    // drawing a new end frame later puts it up for review again
    const v1 = api.assets.find((a) => a.id === uid(4701))!;
    api.assets.push({ ...v1, id: uid(4702), version: 2, createdAt: new Date(start + 60_000).toISOString() });
    await reload(path);
    await waitFor(() => expect(card('07')).toHaveAccessibleName(/, end frame v2 needs review$/));
    expect(within(inspector()).getByText('v2 needs review')).toBeInTheDocument();
  });

  it('opens a shared shot link with its inspector, and closing it rewrites the URL without a new entry', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    expect(await screen.findByRole('heading', { name: 'Shot 07' })).toBeInTheDocument();
    const entries = window.history.length;
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument());
    expect(window.location.search).toBe('');
    expect(window.history.length).toBe(entries);
    expect(document.activeElement).toBe(card('07'));
  });

  it('shows prompts and subtitle read-only, with the shot list as the one place to edit them', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    const panel = await screen.findByRole('complementary');
    expect(within(panel).queryAllByRole('textbox')).toHaveLength(0);
    const text = within(panel).getByRole('region', { name: 'Subtitle and prompts' });
    expect(text).toHaveTextContent('Motion promptslow push-in, minimal movement');
    expect(within(text).getByRole('link', { name: 'Edit in shot list' })).toHaveAttribute('href', `/projects/${ninetyDaysId}/story?shot=${shotId(7)}`);
  });

  it('refuses a /spend answer without its reservations instead of showing a wrong meter', async () => {
    await open(board, 'board', 'normal', (api) => { delete (api.spend as Partial<typeof api.spend>).reservedUsdMicros; });
    const alert = await screen.findByText('Production did not load.');
    expect(alert.closest('[role="alert"]')).toHaveTextContent('The server sent an unexpected /spend response');
  });

  it('closes the inspector with Esc and steps shots with arrow keys', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    expect(await screen.findByRole('heading', { name: 'Shot 07' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(await screen.findByRole('heading', { name: 'Shot 08' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('takes focus and steps shots on a key pressed the moment the inspector first shows', async () => {
    // a key that lands right after the inspector's first paint, before React runs passive effects, must not be lost
    let focusedAtShow: boolean | undefined;
    const observer = new MutationObserver(() => {
      const heading = screen.queryByRole('heading', { name: 'Shot 07' });
      if (focusedAtShow !== undefined || !heading) return;
      focusedAtShow = document.activeElement === heading;
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await open(`${board}?shot=${shotId(7)}`);
      await waitFor(() => expect(focusedAtShow).toBeDefined(), poll);
      expect(await screen.findByRole('heading', { name: 'Shot 08' }, poll), 'ArrowRight pressed on first show steps to shot 08').toBeInTheDocument();
      expect(focusedAtShow, 'the inspector heading has focus as soon as it shows').toBe(true);
    } finally {
      observer.disconnect();
    }
  });

  it('switches the inspector between keyframe and clip, and plays the version picked in the history, paused', async () => {
    const api = await open(`${board}?shot=${shotId(2)}`);
    const panel = await screen.findByRole('complementary');
    const clipUrl = (version: number) => `/api/assets/${api.assets.find((a) => a.shotId === shotId(2) && a.kind === 'clip' && a.version === version)!.id}`;
    const clipRadio = within(panel).queryByRole('radio', { name: 'Clip' });
    expect(clipRadio, 'a shot with a clip offers a Keyframe / Clip switch').toBeInTheDocument();
    // the keyframe is settled, so the shot opens on its clip: paused, on a 9:16 poster, with the review player's controls, not the native bar
    const player = () => within(inspector()).getByLabelText(/^Shot 02 clip v\d$/) as HTMLVideoElement;
    expect(clipRadio).toBeChecked();
    expect(player().getAttribute('src')).toBe(clipUrl(2));
    expect(player()).not.toHaveAttribute('controls');
    expect(within(inspector()).getByRole('button', { name: 'Play clip' })).toBeInTheDocument();
    expect(within(inspector()).getByText(/^\/ 0:0\d\.\d$/), 'the clip length, as the review player shows it').toBeInTheDocument();
    fireEvent.play(player());
    expect(within(inspector()).getByRole('button', { name: 'Pause clip' })).toBeInTheDocument();
    expect(player()).not.toHaveAttribute('autoplay');
    expect(player().getAttribute('poster')).toMatch(/^\/api\/assets\//);
    fireEvent.click(within(panel).getByRole('button', { name: 'Use clip v1' }));
    await waitFor(() => expect(player().getAttribute('src')).toBe(clipUrl(1)));
    fireEvent.click(within(inspector()).getByRole('radio', { name: 'Keyframe' }));
    expect(within(inspector()).queryByLabelText(/^Shot 02 clip v\d$/)).not.toBeInTheDocument();
    expect(within(inspector()).getByRole('img', { name: /^Shot 02 keyframe v1/ })).toBeInTheDocument();
  });

  it('keeps the still and says why when a shot has no clip to play', async () => {
    await open(`${board}?shot=${shotId(7)}`);
    const panel = await screen.findByRole('complementary');
    expect(within(panel).queryByRole('radio', { name: 'Clip' })).not.toBeInTheDocument();
    expect(within(panel).getByText('No clip yet. Animate the approved keyframe to make one.')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    await screen.findByRole('heading', { name: 'Shot 08' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    await screen.findByRole('heading', { name: 'Shot 09' });
    expect(within(inspector()).getByText('No clip yet. Approve the keyframe, then animate it.')).toBeInTheDocument();
  });

  it('falls back to the keyframe and names the clip when its file does not load', async () => {
    await open(`${board}?shot=${shotId(3)}`);
    const panel = await screen.findByRole('complementary');
    const player = await within(panel).findByLabelText('Shot 03 clip v1');
    fireEvent.error(player);
    expect(within(inspector()).getByText('Clip v1 did not load, so the keyframe shows.')).toBeInTheDocument();
    expect(within(inspector()).getByRole('img', { name: /^Shot 03 keyframe/ })).toBeInTheDocument();
  });

  it('lines up each cast member’s approved reference and name beside the keyframe, and names a missing one', async () => {
    await open(`${board}?shot=${shotId(2)}`);
    const panel = await screen.findByRole('complementary');
    expect(within(panel).queryByRole('img', { name: 'Mara Quell reference v3' }), 'Mara’s approved reference sits beside the keyframe').toHaveAttribute('src', `/api/assets/${uid(12)}`);
    expect(within(panel).queryByText('No approved reference'), 'Julian has no approved reference, and the inspector says so').toBeInTheDocument();
    const rows = within(panel).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual(['Mara Quellv3 · paid', 'Julian VanceNo approved reference']);
    expect(within(rows[1]).queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows the prop chip and lists its approved reference after the cast', async () => {
    await open(`${board}?shot=${shotId(3)}`, 'board', 'normal', (api) => {
      const prop = { slug: 'watch', name: 'Watch', description: 'Brushed steel case with a cream dial.' };
      const bible = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved');
      if (bible?.kind !== 'bible') throw new Error('Missing approved bible');
      bible.content.props = [prop];
      const ref = { ...api.assets.find((a) => a.id === uid(12))!, id: uid(592), characterId: uid(591), version: 1 };
      api.assets.push(ref);
      api.characters.push({ ...api.characters[0], id: uid(591), name: prop.name, slug: prop.slug, description: prop, kind: 'prop', approvedAssetId: ref.id });
      const shot = api.shots.find((s) => s.id === shotId(3))!;
      shot.content = { ...ShotListShot.parse(shot.content), propSlugs: [prop.slug] };
      Object.assign(api.assets.find((a) => a.shotId === shotId(3) && a.kind === 'keyframe')!, { metadata: { referenceAssetIds: [uid(12), ref.id] } });
    });
    const panel = await screen.findByRole('complementary');
    expect(within(card('03')).getByTitle('Watch')).toBeInTheDocument();
    expect(within(panel).getByText('Cast and prop references')).toBeInTheDocument();
    const rows = within(panel).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual(['Mara Quellv3 · paid', 'Watchv1 · paid']);
    expect(within(rows[1]).getByRole('img', { name: 'Watch reference v1' })).toHaveAttribute('src', `/api/assets/${uid(592)}`);
  });

  it('says when a reference went stale or the keyframe was drawn from another version, and keeps mock provenance', async () => {
    await open(`${board}?shot=${shotId(3)}`, 'board', 'normal', (api) => {
      Object.assign(api.assets.find((a) => a.id === uid(12))!, { provider: 'mock' });
      // shot 03's keyframe was drawn from Mara's v2; v3 is approved now
      Object.assign(api.assets.find((a) => a.shotId === shotId(3) && a.kind === 'keyframe')!, { metadata: { referenceAssetIds: [uid(11)] } });
    });
    const panel = await screen.findByRole('complementary');
    expect(within(panel).queryByText('Keyframe drew from v2'), 'the keyframe used Mara’s v2, not the approved v3').toBeInTheDocument();
    expect(within(panel).queryByText('v3 · free'), 'a free local reference keeps its provenance').toBeInTheDocument();
    cleanup();
    await open(`${board}?shot=${shotId(3)}`, 'board', 'normal', (api) => { Object.assign(api.characters.find((c) => c.slug === 'mara')!, { staleAt: '2026-12-28T08:45:00.000Z' }); });
    expect(within(await screen.findByRole('complementary')).queryByText('Reference v3 is stale'), 'a stale reference is named').toBeInTheDocument();
  });

  it('opens a clip on the keyframe it was animated from, not on a newer approved keyframe', async () => {
    const api = await open(`${board}?shot=${shotId(7)}`, 'board', 'normal', (fake) => {
      const [v2, v1] = fake.assets.filter((a) => a.shotId === shotId(7) && a.kind === 'keyframe').sort((a, b) => b.version - a.version);
      const clip = { ...v1, id: uid(479), kind: 'clip' as const, mime: 'video/mp4', metadata: { sourceAssetId: v1.id }, createdAt: '2026-12-28T08:05:00.000Z' };
      fake.assets.push(clip);
      Object.assign(fake.shots.find((s) => s.id === shotId(7))!, { approvedKeyframeAssetId: v2.id, approvedClipAssetId: clip.id });
    });
    const player = await within(await screen.findByRole('complementary')).findByLabelText('Shot 07 clip v1');
    const v1 = api.assets.find((a) => a.shotId === shotId(7) && a.kind === 'keyframe' && a.version === 1)!;
    expect(player.getAttribute('poster')).toBe(`/api/assets/${v1.id}`);
  });

  it('explains an empty board and points at the shot list', async () => {
    await open(board, 'empty');
    expect(await screen.findByRole('heading', { name: 'No shots yet' })).toBeInTheDocument();
    expect(screen.getByText(/Your shot list is stale \(10 shots, 44.0 s\)/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Review shot list/ })).toHaveAttribute('href', `/projects/${ninetyDaysId}/story`);
  });

  it('shows a load error with one recovery action', async () => {
    await open(board, 'board', 'normal', (api) => api.failNext(/^GET \/api\/projects\/[^/]+\/shots\?episode=1$/));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Production did not load.');
    expect(alert).toHaveTextContent('The local server did not answer');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Shots in timeline order' })).toBeInTheDocument();
  });
});

describe('episode review', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('bands HOOK and CLIFFHANGER on the first and last shot of the strip after a removal left a gap in the numbers', async () => {
    await open(review, 'episode', 'normal', (api) => {
      // shot 03 removed earlier: the rows after it kept their numbers, so the last of 10 shots is number 11
      for (const shot of api.shots) if (shot.ordinal >= 3) shot.ordinal += 1;
    });
    await screen.findByLabelText('Ninety Days a Wife, episode 1');
    const strip = document.querySelector('.strip-foot')!;
    expect(within(strip as HTMLElement).getByText('HOOK')).toBeInTheDocument();
    expect(within(strip as HTMLElement).getByText('CLIFFHANGER'), 'the strip bands the last shot even though its number is 11 of 10').toBeInTheDocument();
  });

  it('calls a clip made again after its keyframe changed a redo in the provenance, and only another take of the same keyframe a retry', async () => {
    await open(review, 'episode', 'normal', (api) => {
      const clip = api.assets.find((a) => a.shotId === shotId(2) && a.id === api.shots.find((s) => s.id === shotId(2))!.approvedClipAssetId)!;
      // v1 came from an earlier keyframe; the approved clip is its redo from the current one
      api.assets.push({ ...clip, id: uid(9201), version: clip.version, metadata: { sourceAssetId: uid(9202) }, createdAt: '2026-12-27T09:00:00.000Z' });
      clip.version += 1;
      const third = api.assets.find((a) => a.shotId === shotId(3) && a.id === api.shots.find((s) => s.id === shotId(3))!.approvedClipAssetId)!;
      api.assets.push({ ...third, id: uid(9203), version: third.version, createdAt: '2026-12-27T09:00:00.000Z' });
      third.version += 1;
    });
    const table = await screen.findByRole('table');
    const rowOf = (n: string) => within(table).getByText(n, { selector: 'td.m' }).closest('tr')!;
    expect(rowOf('02'), 'the clip from the earlier keyframe is a redo; the sample\'s second take of this keyframe a retry').toHaveTextContent(/^02v3 1 redo, 1 retry/);
    expect(rowOf('03'), 'another take of the same keyframe is a retry').toHaveTextContent(/^03v\d+ \d+ retr(y|ies)free/);
    expect(rowOf('03')).not.toHaveTextContent(/redo/);
  });

  it('plays on a Space pressed the moment the player first shows', async () => {
    // a key that lands right after the player's first paint, before React runs passive effects, must not be lost
    let pressed = false;
    const observer = new MutationObserver(() => {
      if (pressed || !screen.queryByLabelText('Ninety Days a Wife, episode 1')) return;
      pressed = true;
      fireEvent.keyDown(document.body, { key: ' ' });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await open(review, 'episode');
      await waitFor(() => expect(pressed).toBe(true), poll);
      expect(HTMLMediaElement.prototype.play, 'Space pressed on first show plays the episode').toHaveBeenCalled();
    } finally {
      observer.disconnect();
    }
  });

  it('says when the episode was assembled in the viewer\'s local time, as the version lists do', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      await open(review, 'episode', 'normal', (api) => { api.assets.find((a) => a.id === episodeId)!.createdAt = '2026-12-29T00:47:00.000Z'; });
      expect(await screen.findByText(/^episode 1 · assembled/)).toHaveTextContent('episode 1 · assembled 19:47 · edit v1');
    } finally {
      process.env.TZ = zone;
      if (zone === undefined) delete process.env.TZ;
    }
  });

  it('plays the stored episode MP4 with keyboard-usable controls', async () => {
    await open(review, 'episode');
    const video = await screen.findByLabelText('Ninety Days a Wife, episode 1');
    expect(video).toHaveAttribute('src', `/api/assets/${episodeId}`);
    expect(screen.getByText('0:44.0', { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause (Space)' }));
    expect(screen.getByRole('button', { name: 'Play (Space)' })).toBeInTheDocument();
    // the cut is silent on purpose: the controls say so instead of a bare "no audio" that reads as a failure
    expect(screen.getByRole('region', { name: 'Player' }).querySelector('.silent')).toHaveTextContent(/^intentionally silent episode · subtitles burned in$/);
    expect(screen.queryByText(/no audio/i)).not.toBeInTheDocument();
    // subtitles are burned into the MP4; the sidecar .srt downloads with it
    expect(screen.getByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('href', expect.stringMatching(/^\/api\/assets\/[^/]+\?download=1$/));
    // a bare download attribute: the server's Content-Disposition names the file
    expect(screen.getByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('download', '');
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect((video as HTMLVideoElement).currentTime).toBe(4); // shot 02 starts after the 4 s hook
  });

  it('reports a stored subtitle-free episode without subtitle claims or downloads', async () => {
    await open(review, 'episode', 'normal', (api) => {
      const episode = api.assets.find((asset) => asset.id === episodeId)!;
      episode.metadata = { subtitleMode: 'none' };
    });
    const delivery = await screen.findByRole('region', { name: 'Episode' });
    expect(within(delivery).getByText('none')).toBeInTheDocument();
    expect(within(delivery).queryByRole('link', { name: 'Subtitles .srt' })).not.toBeInTheDocument();
    // the silent track is named as meant, and claims no subtitles
    expect(screen.getByRole('region', { name: 'Player' }).querySelector('.silent')).toHaveTextContent(/^intentionally silent episode$/);
    const handoff = await within(delivery).findByRole('link', { name: 'Download handoff package' });
    expect(handoff).toHaveAccessibleDescription('ZIP · episode.mp4, a poster image, metadata.json · $0');
    expect(screen.getByText('Handoff').closest('li')).toHaveTextContent(/^Pass.*available/);
    expect(screen.queryByText(/Subtitles are burned in/)).not.toBeInTheDocument();
  });

  it('counts every settled call of the episode, drift checks and the shot list included, so its total is the meter\u2019s', async () => {
    await open(review, 'episode', 'normal', (api) => {
      // every paid call belongs to this episode's job and nothing is in flight: the meter and the review must say the same amount
      const job = api.jobs[0].id;
      const settled = api.spend.lineItems.filter((l) => l.state === 'settled').map((l) => ({ ...l, jobId: job, operation: l.operation === 'character_ref' ? 'characterReference' : l.operation }));
      const line = (operation: string, usd: number, n: number) => ({ ...settled[0], id: uid(8800 + n), reservationId: uid(8900 + n), model: 'google/gemini-3.8-flash', operation, estimatedUsdMicros: usd, actualUsdMicros: usd });
      // a wardrobe call is ledgered under its clip check, with its own kind
      const lineItems = [...settled, line('shotList', 40_124, 1), line('keyframeCheck', 86_147, 2), line('clipCheck', 57_130, 3), { ...line('clipCheck', 10_000, 4), kind: 'wardrobeCheck' }];
      const total = lineItems.reduce((sum, l) => sum + (l.actualUsdMicros ?? 0), 0);
      Object.assign(api.spend, { lineItems, settledUsdMicros: total, reservedUsdMicros: 0 });
    });
    const provenance = await screen.findByRole('region', { name: 'Provenance' });
    const meter = screen.getByRole('button', { name: /^Spend \$/ });
    const used = meter.querySelector('.v')!.textContent!;
    expect(used).toBe('$3.61');
    expect(within(provenance).getByText(/^this episode/)).toHaveTextContent(`this episode ${used}`);
    expect(within(provenance).getByRole('row', { name: /Total/ })).toHaveTextContent(used);
    expect(within(provenance).getByRole('row', { name: /2 drift checks/ })).toHaveTextContent('$0.14');
    expect(within(provenance).getByRole('row', { name: /1 wardrobe check\b/ })).toHaveTextContent('$0.01');
    expect(within(provenance).getByRole('row', { name: /series guide, script, shots/ })).toHaveTextContent('$0.08');
  });

  it('opens a finished episode whose keyframe carries a 2,800-character provider prompt', async () => {
    await open(review, 'episode', 'normal', (api) => {
      api.assets.find((asset) => asset.kind === 'keyframe')!.prompt = 'x'.repeat(2_800);
    });
    expect(await screen.findByRole('region', { name: 'Player' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Provenance' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'MP4' })).toHaveAttribute('href', `/api/assets/${episodeId}?download=1`);
  });

  it('leads with the episode title and the player, then delivery and provenance', async () => {
    await open(review, 'episode');
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title).toHaveTextContent('The Signature'); // the approved script's title, not the project logline
    expect(screen.getAllByText(/^A broke pastry chef signs a 90-day marriage contract/)).toHaveLength(1);
    const parts = [title, screen.getByRole('region', { name: 'Player' }), screen.getByRole('region', { name: 'Episode' }), screen.getByRole('region', { name: 'Provenance' })];
    parts.slice(1).forEach((part, i) => expect(parts[i].compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy());
    // both downloads sit together with the delivery facts
    const delivery = screen.getByRole('region', { name: 'Episode' });
    expect(within(delivery).getByRole('link', { name: 'MP4' })).toHaveAttribute('href', `/api/assets/${episodeId}?download=1`);
    expect(within(delivery).getByRole('link', { name: 'Subtitles .srt' })).toBeInTheDocument();
  });

  it('offers the handoff package after the single downloads, naming what the ZIP holds', async () => {
    await open(review, 'episode');
    const delivery = await screen.findByRole('region', { name: 'Episode' });
    const handoff = await within(delivery).findByRole('link', { name: 'Download handoff package' });
    expect(handoff).toHaveAttribute('href', `/api/projects/${ninetyDaysId}/export/handoff?episode=1`);
    expect(handoff).toHaveAttribute('download');
    expect(handoff).toHaveAccessibleDescription('ZIP · episode.mp4, subtitles.srt, a poster image, metadata.json · $0');
    // the package follows the single files and comes before the rebuild action
    const srt = within(delivery).getByRole('link', { name: 'Subtitles .srt' });
    const rebuild = within(delivery).getByRole('button', { name: /Rebuild edit/ });
    expect(srt.compareDocumentPosition(handoff) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(handoff.compareDocumentPosition(rebuild) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the handoff package downloadable when a rebuild write fails', async () => {
    await open(review, 'episode', 'normal', (api) => api.failNext(/^POST .*\/assemble$/));
    const delivery = await screen.findByRole('region', { name: 'Episode' });
    const download = { name: 'Download handoff package' };
    await within(delivery).findByRole('link', download);

    fireEvent.click(within(delivery).getByRole('button', { name: /Rebuild edit/ }));
    expect(await screen.findByText('The edit was not rebuilt.')).toBeInTheDocument();
    expect(within(delivery).getByRole('link', download)).toHaveAttribute('href', `/api/projects/${ninetyDaysId}/export/handoff?episode=1`);
  });

  it('holds the handoff package while the cut is stale, and keeps the single downloads', async () => {
    await open(review, 'episode', 'normal', (api) => { Object.assign(api.assets.find((a) => a.id === episodeId)!, { staleAt: new Date(start).toISOString() }); });
    const delivery = await screen.findByRole('region', { name: 'Episode' });
    const held = within(delivery).getByRole('button', { name: 'Download handoff package' });
    await waitFor(() => expect(held).toHaveAccessibleDescription('Not ready: episode source is no longer current. Rebuild the edit, then download.'));
    expect(within(delivery).queryByRole('link', { name: 'Download handoff package' })).not.toBeInTheDocument();
    expect(held).toBeDisabled();
    expect(within(delivery).getByRole('link', { name: 'MP4' })).toHaveAttribute('href', `/api/assets/${episodeId}?download=1`);
    expect(within(delivery).getByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('href', expect.stringMatching(/^\/api\/assets\/[^/]+\?download=1$/));
  });

  it('holds the handoff package with the server’s reason when a source is stale behind a current episode, until a rebuild', async () => {
    // the episode itself is current; only the server sees that a clip it was cut from changed
    const api = await open(review, 'episode', 'normal', (fake) => { fake.handoffReason = 'asset source is no longer current'; });
    const delivery = await screen.findByRole('region', { name: 'Episode' });
    expect(within(delivery).queryByRole('link', { name: 'Download handoff package' })).not.toBeInTheDocument();
    const held = within(delivery).getByRole('button', { name: 'Download handoff package' });
    await waitFor(() => expect(held).toHaveAccessibleDescription('Not ready: asset source is no longer current. Rebuild the edit, then download.'));
    expect(held).toBeDisabled();
    // a finished rebuild asks the server again
    delete api.handoffReason;
    fireEvent.click(within(delivery).getByRole('button', { name: /Rebuild edit/ }));
    await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
    api.finishJobs();
    expect(await within(delivery).findByRole('link', { name: 'Download handoff package' }, poll)).toHaveAttribute('href', `/api/projects/${ninetyDaysId}/export/handoff?episode=1`);
  });

  it('never lets an old handoff answer that arrives after a rebuild overwrite the newer one', async () => {
    // Hold the first status response from before mount; `open` now waits for the episode workspace.
    let release!: () => void;
    let held: Promise<Response> | undefined;
    try {
      const api = await open(review, 'episode', 'normal', (fake) => {
        fake.handoffReason = 'asset source is no longer current';
        const serve = globalThis.fetch;
        vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
          if (held || !input.endsWith('/export/handoff/status?episode=1')) return serve(input, init);
          const answer = serve(input, init);
          held = new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('the held handoff status response was not released within 10 s')), 10_000);
            release = () => { clearTimeout(timer); resolve(answer); };
          });
          return held;
        });
      });
      const delivery = await screen.findByRole('region', { name: 'Episode' });
      await waitFor(() => expect(held).toBeDefined());
      delete api.handoffReason;
      fireEvent.click(within(delivery).getByRole('button', { name: /Rebuild edit/ }));
      await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
      api.finishJobs();
      const link = await within(delivery).findByRole('link', { name: 'Download handoff package' }, poll);
      // a macrotask after delivery lets the client's json parse and state update run
      await act(async () => { release(); await held; await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(link, 'the old unavailable answer must not replace the newer available one').toBeInTheDocument();
      expect(within(delivery).queryByRole('button', { name: 'Download handoff package' })).not.toBeInTheDocument();
    } finally {
      release?.();
      await held?.catch(() => undefined);
    }
  });

  it('names the whole project title on a crumb button that discloses it, and closes it on Escape', async () => {
    await open(review, 'episode');
    const crumb = await screen.findByRole('button', { name: /^Ninety Days a Wife/ });
    expect(crumb).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(crumb);
    expect(crumb).toHaveAttribute('aria-expanded', 'true');
    // the title, then the logline on demand
    expect(document.querySelector('.crumb-full')).toHaveTextContent(/^Ninety Days a WifeA broke pastry chef signs a 90-day marriage contract/);
    fireEvent.keyDown(crumb, { key: 'Escape' });
    expect(crumb).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('.crumb-full')).toBeNull();
  });

  it('says a new project’s logline once, in the crumb, when the title is still the logline', async () => {
    await open(review, 'episode', 'normal', (api) => { api.projects[0] = { ...api.projects[0], title: api.projects[0].logline }; });
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('The Signature');
    expect(screen.getAllByText(/^A broke pastry chef signs a 90-day marriage contract/)).toHaveLength(1);
    // the header names it like the start list: the script's title, with the logline on demand
    const crumb = await screen.findByRole('button', { name: /^The Signature/ });
    fireEvent.click(crumb);
    expect(document.querySelector('.crumb-full')).toHaveTextContent(/^The SignatureA broke pastry chef signs/);
  });

  it('folds provenance under its summary below 1280 px', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 1279px)', addEventListener: () => {}, removeEventListener: () => {} }));
    await open(review, 'episode');
    const provenance = await screen.findByRole('region', { name: 'Provenance' });
    expect(provenance.querySelector('details')).not.toHaveAttribute('open');
    fireEvent.click(within(provenance).getByText('Provenance'));
    expect(provenance.querySelector('details')).toHaveAttribute('open');
  });

  it('seeks the player from a time segment and opens that shot from the labeled action', async () => {
    await open(review, 'episode');
    const video = await screen.findByLabelText('Ninety Days a Wife, episode 1') as HTMLVideoElement;
    const segment = screen.getByRole('button', { name: /^Shot 07, 0:26.0 to 0:31.0/ });
    fireEvent.click(segment, { detail: 1, clientX: 9999 }); // a pointer click seeks to the shot's exact start, wherever it lands
    // a click on the timeline moves the playhead; it does not leave the review
    expect(window.location.pathname).toBe(review);
    expect(video.currentTime).toBe(26);
    expect(segment).toHaveAttribute('aria-current', 'true');
    const strip = screen.getByRole('region', { name: 'Shot strip' });
    expect(within(strip).getByText('Shot 07')).toBeInTheDocument();
    expect(strip).toHaveTextContent('Shot 07 · 7 of 10 · 0:26 to 0:31');
    fireEvent.click(within(strip).getByRole('link', { name: 'Open shot 07 in production' }));
    expect(window.location.pathname + window.location.search).toBe(`${board}?shot=${shotId(7)}`);
    expect(await screen.findByRole('heading', { name: 'Shot 07' }, poll)).toBeInTheDocument();
  });

  it('labels every 5 s interval of a 45 s cut once, 0:40 included, on the narrowest track', async () => {
    await open(review, 'episode', 'normal', (api) => { api.shots[0] = { ...api.shots[0], durationSeconds: 5 }; });
    const strip = await screen.findByRole('region', { name: 'Shot strip' });
    const labels = [...strip.querySelectorAll('.ruler span')].map((span) => span.textContent);
    expect(labels).toEqual(['0:00', '0:05', '0:10', '0:15', '0:20', '0:25', '0:30', '0:35', '0:40', '0:45']);
  });

  it('shows provenance and cost per shot', async () => {
    await open(review, 'episode');
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')[2]).toHaveTextContent('02v2 1 retryfree preview$0.00');
    // the model column names what made the work: these keyframes are free local cards, not a paid model
    expect(within(table).getByText('12 keyframes').closest('tr')).toHaveTextContent('—12 keyframesfree preview$0.00');
    // the clip count says free or paid in words, never a bare provider id
    expect(screen.getByText('Clips').closest('div')).toHaveTextContent(/^Clips10 free local preview$/);
    // plain words: the series guide, no tool or internal mode names
    expect(within(table).getByText('series guide, script, shots')).toBeInTheDocument();
    expect(screen.getByRole('main')).not.toHaveTextContent(/\bbible\b|\bmock\b|ffmpeg/i);
  });

  it('names a stored subtitle-free rebuild while it runs', async () => {
    await open(review, 'episode', 'normal', (api) => {
      for (const shot of api.shots) shot.content = { ...(shot.content as object), subtitle: undefined, dialogue: undefined };
      api.assets.find((asset) => asset.id === episodeId)!.metadata = { subtitleMode: 'none' };
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Rebuild without subtitles · $0' }));
    expect(await screen.findByRole('button', { name: 'Rebuilding without subtitles' })).toBeInTheDocument();
  });

  it('rebuilds the edit with one server write and plays the new cut', async () => {
    const api = await open(review, 'episode');
    const rebuild = await screen.findByRole('button', { name: /Rebuild edit/ });
    fireEvent.click(rebuild);
    fireEvent.click(rebuild);
    await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
    api.finishJobs();
    await waitFor(() => expect(screen.getByLabelText('Ninety Days a Wife, episode 1')).not.toHaveAttribute('src', `/api/assets/${episodeId}`), poll);
  });

  it('shows why handoff is unavailable before assembly and points at production', async () => {
    await open(review);
    expect(await screen.findByText('Handoff unavailable: assemble the episode first.')).toBeInTheDocument();
    expect(screen.getByText(/5 of 10 shots have a clip/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open production/ })).toHaveAttribute('href', board);
  });
});

describe('ruler ticks', () => {
  // the drawn width of a 30, 45, or 60 s track at 1440 and 900 px, and the 64 px-per-5 s track minimum that scrolls at 390
  it.each([30, 45, 60].flatMap((total) => [1376 / total, 852 / total, 64 / 5].map((pxPerSecond) => ({ total, pxPerSecond }))))(
    '$total s at $pxPerSecond px/s: every 5 s is labeled, and labels never crowd each other or the end label', ({ total, pxPerSecond }) => {
      const ticks = rulerTicks(total, pxPerSecond);
      expect(ticks).toEqual(Array.from({ length: total / 5 }, (_, i) => i * 5));
      expect(ticks[0]).toBe(0);
      expect(ticks).not.toContain(total);
      ticks.slice(1).forEach((t, i) => expect((t - ticks[i]) * pxPerSecond).toBeGreaterThanOrEqual(48));
      expect((total - ticks.at(-1)!) * pxPerSecond).toBeGreaterThanOrEqual(64);
    });
});

describe('delivery checks', () => {
  const openChecks = async (mutate?: (api: FakeApi) => void) => {
    await open(review, 'episode', 'normal', (api) => { deliveryReady(api); mutate?.(api); });
    const list = await screen.findByRole('list', { name: 'Delivery checks' });
    await waitFor(() => expect(row(list, 'Handoff')).not.toHaveTextContent('unknown'));
    return list;
  };
  const row = (list: HTMLElement, label: string) => within(list).getByText(label, { selector: '.name' }).closest('li')!;
  const labels = ['Format', 'Duration', 'Hook', 'Cliffhanger', 'Subtitles', 'Assets', 'Audio', 'Spend plan', 'Spend hard stop'];

  it('passes every check on the ready sample and states the silent audio track', async () => {
    const list = await openChecks();
    for (const label of labels.filter((l) => l !== 'Audio')) expect(row(list, label), label).toHaveTextContent(/^Pass/);
    const format = row(list, 'Format');
    expect(format).toHaveTextContent(/^Pass: Format 720×1280 · MP4$/);
    expect(within(format).getByText('720×1280 · MP4', { selector: '.value' })).toBeVisible();
    expect(row(list, 'Duration')).toHaveTextContent('43.0 s');
    expect(row(list, 'Audio')).toHaveTextContent(/^Note.*silent track/);
    expect(screen.getByText('All 9 pass')).toBeInTheDocument();
    expect(within(list).queryAllByRole('link')).toHaveLength(0);
  });

  it('checks reading speed as well as length: the pass says both, and a fast line is named beside a long one', async () => {
    expect(row(await openChecks(), 'Subtitles')).toHaveTextContent(/lines · ≤ 84 chars · ≤ 17 a second$/);
    cleanup();
    const list = await openChecks((api) => {
      const set = (n: number, subtitle: string) => { const s = api.shots.find((x) => x.id === shotId(n))!; s.content = { ...(s.content as object), subtitle }; };
      set(4, 'She won’t last a week, and everyone in this registry office already knows exactly why.');
      set(1, 'Ninety days, one signature, and a husband who never asked her name.');
    });
    const subtitles = row(list, 'Subtitles');
    expect(subtitles).toHaveTextContent('1 of 5 lines too long · 1 of 5 too fast to read');
    expect(subtitles).toHaveTextContent('Shot 04’s line is 86 characters');
    expect(subtitles, 'the fast hook is named too, not hidden by the long line').toHaveTextContent('Shot 01’s line is 67 characters in 3.0 s, 22 a second');
    const links = within(subtitles).getAllByRole('link').map((l) => l.getAttribute('href'));
    expect(links).toEqual(expect.arrayContaining([`${board}?shot=${shotId(4)}`, `${board}?shot=${shotId(1)}`]));
  });

  it('notes unknown dimensions without warning about the format', async () => {
    const list = await openChecks((api) => { Object.assign(api.assets.find((a) => a.id === episodeId)!, { width: null, height: null }); });
    expect(row(list, 'Format')).toHaveTextContent(/^Note.*MP4 · dimensions unknown/);
  });

  it('accepts a duration difference of exactly five seconds', async () => {
    const list = await openChecks((api) => { api.assets.find((a) => a.id === episodeId)!.durationSeconds = 48; });
    expect(row(list, 'Duration')).toHaveTextContent(/^Pass/);
  });

  it.each([
    ['null subtitle metadata', (api: FakeApi) => { api.assets.find((a) => a.id === episodeId)!.metadata = null; }, /^Note: Subtitles unknown$/],
    ['malformed subtitle metadata', (api: FakeApi) => { api.assets.find((a) => a.id === episodeId)!.metadata = { subtitleMode: 'maybe' }; }, /^Note: Subtitles unknown$/],
  ] as const)('derives the public subtitle state for %s', async (_, mutate, expected) => {
    const list = await openChecks(mutate);
    expect(row(list, 'Subtitles')).toHaveTextContent(expected);
  });

  it('keeps the sidecar download and player label when subtitle metadata is missing', async () => {
    await open(review, 'episode', 'normal', (api) => { api.assets.find((a) => a.id === episodeId)!.metadata = null; });
    expect(await screen.findByRole('link', { name: 'Subtitles .srt' })).toHaveAttribute('href', expect.stringMatching(/^\/api\/assets\/[^/]+\?download=1$/));
    expect(screen.getByRole('region', { name: 'Player' }).querySelector('.silent')).toHaveTextContent('subtitles burned in');
  });

  it('reports a failed handoff check, then recovers after a production rebuild', async () => {
    const api = await open(review, 'episode', 'normal', (fake) => fake.failNext(/^GET .*\/export\/handoff\/status\?episode=1$/));
    const list = await screen.findByRole('list', { name: 'Delivery checks' });
    const download = screen.getByRole('button', { name: 'Download handoff package' });
    await waitFor(() => expect(download).toHaveAccessibleDescription(/the export check did not answer/i));
    expect(download).toBeDisabled();
    expect(row(list, 'Handoff')).toHaveTextContent(/^Note.*unknown/);
    expect(row(list, 'Subtitles')).toHaveTextContent(/^Note.*unknown/);

    fireEvent.click(await screen.findByRole('button', { name: /Rebuild edit/ }));
    await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
    api.finishJobs();

    await waitFor(() => expect(row(list, 'Handoff')).toHaveTextContent(/^Pass.*available/), poll);
    expect(row(list, 'Subtitles')).toHaveTextContent(/^Pass/);
  });

  it('disables a previously available handoff when a later check fails', async () => {
    const api = await open(review, 'episode');
    await screen.findByRole('link', { name: 'Download handoff package' });

    fireEvent.click(screen.getByRole('button', { name: /Rebuild edit/ }));
    // The reload after starting assembly still sees the previous, downloadable cut.
    await screen.findByRole('link', { name: 'Download handoff package' });
    api.failNext(/^GET .*\/export\/handoff\/status\?episode=1$/);
    api.finishJobs();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Download handoff package' })).toBeDisabled(), poll);
    expect(screen.queryByRole('link', { name: 'Download handoff package' })).not.toBeInTheDocument();
    expect(screen.getByText('Handoff').closest('li')).toHaveTextContent(/^Note.*unknown/);
  });

  it('resets playback when a rebuild replaces the episode', async () => {
    const api = await open(review, 'episode');
    const list = await screen.findByRole('list', { name: 'Delivery checks' });
    const video = screen.getByLabelText('Ninety Days a Wife, episode 1');
    fireEvent.error(video);
    expect(row(list, 'Playback')).toHaveTextContent(/^Warning.*video failed to load/);

    fireEvent.click(screen.getByRole('button', { name: /Rebuild edit/ }));
    await waitFor(() => expect(writes(api, /^POST .*assemble$/)).toHaveLength(1));
    api.finishJobs();
    await screen.findByText(/edit v2/, {}, poll);
    expect(row(list, 'Playback')).toHaveTextContent(/^Note.*checking/);
    fireEvent.loadedData(screen.getByLabelText('Ninety Days a Wife, episode 1'));
    expect(row(list, 'Playback')).toHaveTextContent(/^Pass.*playable/);
  });

  it('reports a non-subtitle refusal only in the handoff row', async () => {
    const list = await openChecks((api) => { api.handoffReason = 'an approved script is required'; });
    expect(row(list, 'Subtitles')).toHaveTextContent(/^Pass/);
    expect(row(list, 'Handoff')).toHaveTextContent(/^Warning.*an approved script is required/);
  });

  it('shows a known handoff failure as a warning', async () => {
    const list = await openChecks((api) => { api.handoffReason = 'episode subtitles are no longer current'; });
    expect(row(list, 'Subtitles')).toHaveTextContent(/^Warning/);
    expect(row(list, 'Handoff')).toHaveTextContent(/^Warning.*episode subtitles are no longer current/);
  });

  // pass 4 minor 5: the script says its hook as a line; the shot that said it is gone from the first 3 s
  const spokenHook = (line: string) => (api: FakeApi) => {
    for (const d of api.documents) {
      if (d.kind === 'script') d.content = { ...d.content, hook: { text: line, tag: 'hook' }, beats: [{ ...d.content.beats[0], caption: line }, ...d.content.beats.slice(1)] };
    }
  };
  it('warns when the script\'s hook line is no longer said in the first 3 s', async () => {
    const list = await openChecks(spokenHook('Mara: Ninety days, then I disappear.'));
    expect(row(list, 'Hook')).toHaveTextContent(/^Warning.*The script’s hook line “Mara: Ninety days, then I disappear\.” is no longer on screen: no shot in the first 3 s says it\./);
  });
  it('passes the hook when a shot in the first 3 s still says the line, with or without its speaker', async () => {
    const list = await openChecks((api) => {
      spokenHook('Mara: Ninety days, then I disappear.')(api);
      const first = api.shots.find((s) => s.id === shotId(1))!;
      first.content = { ...(first.content as object), subtitle: 'Ninety days, then I disappear' };
    });
    expect(row(list, 'Hook')).toHaveTextContent(/^Pass/);
  });

  it.each(deliveryFailures)('warns on %s, names it, and keeps export available', async (_, mutate, label, why, ordinal) => {
    const list = await openChecks(mutate);
    const warned = row(list, label);
    expect(warned).toHaveTextContent(/^Warning/);
    expect(warned).toHaveTextContent(why);
    const links = within(warned).queryAllByRole('link');
    if (ordinal === null) expect(links).toHaveLength(0);
    else expect(links.map((l) => l.getAttribute('href'))).toContain(`${board}?shot=${shotId(ordinal)}`);
    // the warning stands beside the export; the MP4 stays downloadable
    expect(within(screen.getByRole('region', { name: 'Episode' })).getByRole('link', { name: 'MP4' })).toBeInTheDocument();
  });
});
