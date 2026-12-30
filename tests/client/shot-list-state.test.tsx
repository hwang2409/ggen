import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { populateGlobal } from 'vitest/runtime';
import { createApp } from '../../src/server/index.js';
import { createAssetStorage } from '../../src/server/assets/storage.js';
import { openDatabase } from '../../src/server/db/index.js';
import { approveShotAsset } from '../../src/server/pipeline/staleness.js';
import { sampleBible, sampleScript } from '../../src/shared/schema/fixtures';
import { serve, type Served } from '../support/listen.js';

// the server's dev mode loads vite (and esbuild); this test serves the API only
vi.mock('vite', () => ({ createServer: () => { throw new Error('no vite in this test'); } }));
// the server modules load with node's globals (file URLs); the page gets a DOM after them, as the jsdom environment would give it
const realFetch = globalThis.fetch;
const nodeURL = globalThis.URL;
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/', pretendToBeVisual: true });
const { keys, originals } = populateGlobal(globalThis, dom.window, { bindFunctions: true });
globalThis.URL = nodeURL;
const { cleanup, fireEvent, render, screen, waitFor, within } = await import('@testing-library/react');
afterAll(() => {
  dom.window.close();
  keys.forEach((key) => delete (globalThis as Record<string, unknown>)[key]);
  originals.forEach((value, key) => { (globalThis as Record<string | symbol, unknown>)[key] = value; });
});

// One project through the real routes and the real board and review screens: what production shows while the story changes.
// Each row acts on the server (or clicks), then reads the board and the review as a page load would.
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  while (cleanups.length) await cleanups.pop()!();
});

const shot = (ordinal: number, subtitle: string) => ({
  ordinal, durationSeconds: 3, castSlugs: [], locationSlug: 'roof', framing: 'close-up', action: `Ava runs, beat ${ordinal}.`, subtitle,
  continuityNotes: 'rain', imagePrompt: 'portrait', motionPrompt: 'slow push',
});
const lines = ['You lied.', 'Stop!', 'Where were you?', 'At the roof.', 'Liar.', 'The door opens.', 'Run.'];
/** The approved list has six shots; the newer one adds a seventh. */
const list = (count: number) => ({ shots: lines.slice(0, count).map((line, index) => shot(index + 1, line)) });
const media = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ready: true, error: null };

type Server = { db: ReturnType<typeof openDatabase>; served: Served; api: (route: string, method?: string, body?: unknown) => Promise<Response> };

function start(file: string, assetsRoot: string): Promise<Server> {
  const db = openDatabase(file);
  return serve(createApp({ db, assetsRoot, mediaTools: media })).then((served) => {
    const fetchApi = realFetch;
    // the screens fetch `/api/...`; the page's origin is this server
    vi.stubGlobal('fetch', (route: string, init?: RequestInit) => fetchApi(`${served.url}${route}`, init));
    const api = (route: string, method = 'GET', body?: unknown) => fetchApi(`${served.url}/api${route}`, {
      method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { db, served, api };
  });
}
const stop = async (server: Server) => { await server.served.close(); server.db.close(); };

const page = async (path: string) => {
  cleanup();
  window.history.replaceState(null, '', path);
  vi.resetModules(); // a fresh App, as a page load
  const { default: App } = await import('../../src/client/App');
  render(<App />);
};

it('keeps the approved shot list in production and says what blocks the next step while the story changes', { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-shot-list-state-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'ggen.sqlite');
  const assetsRoot = path.join(root, 'assets');
  let server = await start(file, assetsRoot);
  cleanups.push(() => stop(server));
  const { api } = server;
  const json = async (response: Response) => { expect(response.ok, `${response.status} ${await response.clone().text()}`).toBe(true); return response.json(); };

  // a finished free episode: guide, script, six shots, a current frame and clip per shot, and its cut
  const project = await json(await api('/projects', 'POST', { logline: 'A detective finds her partner lied.', providerMode: 'mock' }));
  const write = async (kind: string, content: unknown, approve = true) => {
    const document = await json(await api(`/projects/${project.id}/documents`, 'POST', { kind, content }));
    if (approve) await json(await api(`/documents/${document.id}/status`, 'PATCH', { status: 'approved' }));
    return document as { id: string; version: number };
  };
  await write('bible', sampleBible);
  await write('script', sampleScript);
  await write('shot_list', list(6));
  const storage = createAssetStorage(server.db, assetsRoot);
  const shots = server.db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY ordinal').all(project.id) as Array<{ id: string }>;
  const clips: string[] = [];
  for (const { id } of shots) {
    const keyframe = await storage.put(Buffer.from('keyframe'), { projectId: project.id, shotId: id, kind: 'keyframe', provider: 'mock', model: 'fixture', mime: 'image/png', width: 720, height: 1280, metadata: { referenceAssetIds: [] } });
    expect(approveShotAsset(server.db, id, keyframe.id, 'keyframe')).toBe('updated');
    const clip = await storage.put(Buffer.from('clip'), { projectId: project.id, shotId: id, kind: 'clip', provider: 'mock', model: 'fixture', mime: 'video/mp4', durationSeconds: 3, metadata: { sourceAssetId: keyframe.id } });
    expect(approveShotAsset(server.db, id, clip.id, 'clip')).toBe('updated');
    clips.push(clip.id);
  }
  await storage.put(Buffer.from('episode'), { projectId: project.id, kind: 'episode', provider: 'local', model: 'ffmpeg', mime: 'video/mp4', width: 720, height: 1280, durationSeconds: 18, metadata: { subtitleMode: 'required', sourceClipAssetIds: clips } });

  const board = `/projects/${project.id}/board`;
  const review = `/projects/${project.id}/review`;
  const notice = () => screen.queryByRole('status', { name: 'Shot list' });
  const cards = async () => within(await screen.findByRole('list', { name: 'Shots in timeline order' })).getAllByRole('listitem').length;
  const loaded = () => screen.findByRole('heading', { name: /Delivery checks/ });
  let draft: { id: string; version: number } | null = null;

  const rows: Array<{
    name: string; act: () => Promise<void>;
    /** the board's cards and its shot-list line (null: none) */
    board: { cards: number; notice: RegExp | null };
    /** the review's shot-list line (null: none, and the rebuild is offered) */
    review: RegExp | null;
  }> = [
    { name: 'approved only', act: async () => undefined, board: { cards: 6, notice: null }, review: null },
    {
      name: 'approved + draft', act: async () => { draft = await write('shot_list', list(7), false); },
      board: { cards: 6, notice: /Shot list v2 draft is waiting.*keeps the approved v1/ }, review: /Shot list v2 draft is waiting/,
    },
    {
      name: 'draft discarded', act: async () => {
        await page(board);
        fireEvent.click(await within((await screen.findByRole('status', { name: 'Shot list' }))).findByRole('button', { name: 'Discard v2' }));
        expect(notice(), 'discard asks once, in place').toHaveTextContent('Discard shot list v2?');
        fireEvent.click(within(notice()!).getByRole('button', { name: 'Discard v2' }));
        await waitFor(() => expect(notice()).toBeNull());
        // only a draft nobody approved goes; the approved list stays
        expect((await api(`/documents/${draft!.id}`)).status).toBe(404);
        const approved = (await json(await api(`/projects/${project.id}/documents?kind=shot_list`))) as Array<{ id: string }>;
        expect((await api(`/documents/${approved[0].id}`, 'DELETE')).status).toBe(409);
      },
      board: { cards: 6, notice: null }, review: null,
    },
    {
      name: 'stale after a guide change', act: async () => {
        await write('bible', { ...sampleBible, characters: [{ ...sampleBible.characters[0], wardrobe: 'black lace dress' }] });
      },
      board: { cards: 6, notice: /Shot list v1 is stale/ }, review: /Shot list v1 is stale/,
    },
    {
      name: 'rewritten after the guide change, waiting as a draft', act: async () => {
        await write('script', sampleScript);
        draft = await write('shot_list', list(7), false);
      },
      board: { cards: 6, notice: /The shot list changed \(v2 draft\).*Approve it on the story page, then make the new frames/ }, review: /The shot list changed \(v2 draft\)/,
    },
    { name: 'approved again', act: async () => { await json(await api(`/documents/${draft!.id}/status`, 'PATCH', { status: 'approved' })); }, board: { cards: 7, notice: null }, review: null },
    {
      name: 'restart', act: async () => {
        cleanup();
        await stop(server);
        server = await start(file, assetsRoot);
      },
      board: { cards: 7, notice: null }, review: null,
    },
  ];

  for (const row of rows) {
    await row.act();
    await page(board);
    expect(await cards(), `${row.name}: the board shows the approved list's cards`).toBe(row.board.cards);
    expect(screen.queryByRole('heading', { name: 'No shots yet' }), `${row.name}: an approved list was there, so the board is never empty`).toBeNull();
    if (row.board.notice) expect(notice(), `${row.name}: the board says what waits`).toHaveTextContent(row.board.notice);
    else expect(notice(), `${row.name}: nothing waits on the board`).toBeNull();

    await page(review);
    await loaded();
    const checks = screen.getByRole('list', { name: 'Delivery checks' });
    if (row.review) {
      const line = notice();
      expect(line, `${row.name}: the review says what blocks the rebuild`).toHaveTextContent(row.review);
      expect(within(line!).getByRole('link', { name: /shot list/ }), `${row.name}: its one action opens the story page`).toHaveAttribute('href', `/projects/${project.id}/story`);
      expect(screen.queryByRole('button', { name: /^Rebuild/ }), `${row.name}: no rebuild while the shot list waits`).toBeNull();
      expect(within(checks).getByText('Shot list'), `${row.name}: the checks agree with the board`).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: /Delivery checks/ }), `${row.name}: never "all pass" while the shot list waits`).not.toHaveTextContent(/pass/);
      expect(within(checks).queryAllByRole('link', { name: /^Open shot \d/ }), `${row.name}: one line about the shot list, not a link per shot`).toHaveLength(0);
    } else {
      expect(notice(), `${row.name}: nothing blocks the rebuild`).toBeNull();
      expect(screen.getByRole('button', { name: /^Rebuild edit/ })).toBeEnabled();
    }
  }

  // the new script made every clip stale: the refusal reads in plain words, never the route's status or its list of numbers
  fireEvent.click(screen.getByRole('button', { name: /^Rebuild edit/ }));
  const refused = await screen.findByRole('alert');
  expect(refused).toHaveTextContent('7 shots have no current clip, so the edit was not rebuilt.');
  expect(within(refused).getByRole('link', { name: 'Open shot 01' })).toBeInTheDocument();
  expect(refused).not.toHaveTextContent(/409|missing approved clips/);
});
