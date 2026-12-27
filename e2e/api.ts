import { readFileSync } from 'node:fs';
import type { Page, Route } from '@playwright/test';
import { createFakeServer, type Options } from '../tests/support/fakeServer';

const art = (name: string) => readFileSync(new URL(`../tests/support/art/${name}`, import.meta.url));

/** The mock MP4, answering a byte range like the real asset route does: without one the player cannot seek. */
const video = (range: string | undefined): Parameters<Route['fulfill']>[0] => {
  const body = art('mock-episode.mp4');
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range ?? '') ?? [];
  if (from === undefined) return { contentType: 'video/mp4', headers: { 'Accept-Ranges': 'bytes' }, body };
  const end = to ? Math.min(Number(to), body.length - 1) : body.length - 1;
  return { status: 206, contentType: 'video/mp4', headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${end}/${body.length}` }, body: body.subarray(Number(from), end + 1) };
};

/**
 * Serves /api from the same in-memory fake server the jsdom tests use (tests/support/fakeServer.ts), seeded with the
 * design sample project, so screenshots do not depend on a database. `GET /api/assets/:id` streams the sample art:
 * a shot's keyframe card, or the mock episode MP4 for clips and episodes.
 */
export async function mockApi(page: Page, options: Options = {}) {
  // the server's clock matches the pinned page clock, so a job started in the page reads 0:00 elapsed
  const server = createFakeServer({ now: () => new Date('2026-12-28T09:00:00Z'), ...options });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const asset = /^\/api\/assets\/([^/]+)$/.exec(url.pathname);
    if (asset && request.method() === 'GET') {
      const row = server.assets.find((a) => a.id === asset[1]);
      if (!row) return route.fulfill({ status: 404, json: { error: 'not found' } });
      if (row.kind === 'subtitle') return route.fulfill({ contentType: 'application/x-subrip', body: '1\n00:00:00,000 --> 00:00:04,000\nNinety days.\n' });
      if (row.kind === 'clip' || row.kind === 'episode') return route.fulfill(video(request.headers().range));
      const ordinal = server.shots.find((s) => s.id === row.shotId)?.ordinal ?? 1;
      return route.fulfill({ contentType: 'image/svg+xml', body: art(`shot-${String(ordinal).padStart(2, '0')}.svg`) });
    }
    const body = request.postData();
    const response = server.handle(request.method(), url.pathname + url.search, body ? JSON.parse(body) : undefined);
    return route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
  });
  return server;
}
