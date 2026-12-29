import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/index.js';
import { openDatabase } from '../src/server/db/index.js';
import { createProductionApi } from '../src/client/data/production.js';
import { shotViews } from '../src/shared/progress.js';

const sampleId = '00000000-0000-4000-8000-000000000001';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  while (cleanups.length) await cleanups.pop()!();
});

it('passes every delivery check when freshly imported, and its mp4 and srt cut where its shots do', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-sample-delivery-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(path.join(root, 'ggen.sqlite'));
  cleanups.push(() => { db.close(); });
  const server = createApp({ db, assetsRoot: path.join(root, 'assets'), mediaTools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ready: true, error: null } }).listen(0, '127.0.0.1');
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server listen timed out')), 10_000);
    server.once('listening', () => { clearTimeout(timer); resolve(); });
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const fetchApi = globalThis.fetch;
  // the client's own loader reads the public routes, as the review screen does
  vi.stubGlobal('fetch', (route: string, init?: RequestInit) => fetchApi(`${origin}${route}`, init));

  // the checklist's module reads the browser URL when it loads; the real server needs node, not jsdom
  vi.stubGlobal('window', { location: { pathname: '/', search: '' } });
  const { deliveryChecks } = await import('../src/client/screens/production/ReviewScreen.js');
  const api = createProductionApi(sampleId);
  const [data, handoff] = await Promise.all([api.load(), api.handoffStatus()]);
  const views = shotViews(data);
  const episode = data.assets.find((a) => a.kind === 'episode')!;
  const checks = deliveryChecks({ episode, subtitleMode: 'required', views, cut: views.filter((v) => v.clip), spend: data.spend, handoff, handoffFailed: false, playback: true, sample: true });
  expect(checks.filter((c) => c.ok === false).map((c) => `${c.label}: ${c.why}`), 'the showcase passes its own checks').toEqual([]);
  expect(checks.filter((c) => c.ok === null).map((c) => c.label), 'only the silent track and the sample handoff are notes').toEqual(['Audio', 'Handoff']);

  const starts = views.map((_, index) => views.slice(0, index).reduce((sum, v) => sum + v.shot.durationSeconds, 0));
  const srt = await (await fetchApi(`${origin}/api/assets/${data.assets.find((a) => a.kind === 'subtitle')!.id}`)).text();
  expect([...srt.matchAll(/00:00:(\d\d),000 -->/g)].map((m) => Number(m[1])), 'one caption per shot, from its start').toEqual(starts);
  // the fixture's cards change color at each cut: a frame-to-frame jump in average Y, U or V marks one
  const fixture = fileURLToPath(new URL('../src/server/fixtures/sample/mock-episode.mp4', import.meta.url));
  const probe = spawnSync('ffmpeg', ['-v', 'error', '-i', fixture, '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'], { encoding: 'utf8' });
  expect(probe.status).toBe(0);
  const frames = probe.stdout.split(/^frame:/m).slice(1).map((frame) => ({
    time: Number(/pts_time:([\d.]+)/.exec(frame)![1]),
    color: ['Y', 'U', 'V'].map((plane) => Number(new RegExp(`${plane}AVG=([\\d.]+)`).exec(frame)![1])),
  }));
  const cuts = frames.slice(1).filter((frame, index) => frame.color.some((value, plane) => Math.abs(value - frames[index].color[plane]) > 1)).map((frame) => frame.time);
  expect([0, ...cuts], 'the mp4 cuts where the shot list does').toEqual(starts);
});
