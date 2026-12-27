import { expect, test, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId, type ProductionVariant, type SpendVariant } from '../tests/support/ninetyDaysProduction';
import { mockApi } from './api';

// Every control on the production screens must offer a 44 x 44 px hit area: its own box joined with an
// absolutely positioned ::after, and no two hit areas may overlap, so a tap never lands on a neighbour.
type Target = { name: string; left: number; top: number; right: number; bottom: number };

const targets = (page: Page) => page.evaluate(() => {
  const selector = 'button, a[href], input, textarea, select, summary, [role="button"], [role="slider"], [tabindex="0"]';
  const found: (Target & { el: Element; clip: Omit<Target, 'name'> })[] = [];
  for (const el of document.querySelectorAll(selector)) {
    if (!(el instanceof HTMLElement) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    // a backdrop is the full-screen close target under a sheet, by design
    if (el.closest('[inert], [aria-hidden="true"]') || el.hasAttribute('data-backdrop')) continue;
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    let { left, top, right, bottom } = box;
    const after = getComputedStyle(el, '::after');
    if (after.content !== 'none' && after.position === 'absolute' && getComputedStyle(el).position !== 'static') {
      const style = getComputedStyle(el);
      const inner = { left: box.left + parseFloat(style.borderLeftWidth), top: box.top + parseFloat(style.borderTopWidth),
        right: box.right - parseFloat(style.borderRightWidth), bottom: box.bottom - parseFloat(style.borderBottomWidth) };
      const px = (value: string) => (value === 'auto' ? null : parseFloat(value));
      const [l, t, r, b] = [px(after.left), px(after.top), px(after.right), px(after.bottom)];
      if (l !== null && r !== null && t !== null && b !== null) {
        left = Math.min(left, inner.left + l); right = Math.max(right, inner.right - r);
        top = Math.min(top, inner.top + t); bottom = Math.max(bottom, inner.bottom - b);
      }
    }
    // what a pointer can reach: the hit box clipped by every scrolling or clipping ancestor
    let clip = { left, top, right, bottom };
    for (let up = el.parentElement; up; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const r = up.getBoundingClientRect();
      clip = { left: Math.max(clip.left, r.left), top: Math.max(clip.top, r.top), right: Math.min(clip.right, r.right), bottom: Math.min(clip.bottom, r.bottom) };
    }
    if (clip.right - clip.left <= 0 || clip.bottom - clip.top <= 0) continue;
    const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40) || el.tagName.toLowerCase();
    found.push({ el, name: `${el.tagName.toLowerCase()} "${name}"`, left, top, right, bottom, clip });
  }
  const small = found.filter((t) => t.right - t.left < 43.5 || t.bottom - t.top < 43.5)
    .map((t) => `${t.name} is ${Math.round(t.right - t.left)}x${Math.round(t.bottom - t.top)}`);
  const overlaps: string[] = [];
  for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) {
    const [a, b] = [found[i], found[j]];
    const [p, q] = [a.clip, b.clip];
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const x = Math.min(p.right, q.right) - Math.max(p.left, q.left);
    const y = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
    if (x > 0.5 && y > 0.5) overlaps.push(`${a.name} overlaps ${b.name} by ${Math.round(x)}x${Math.round(y)}`);
  }
  return { count: found.length, small, overlaps };
});

const board = `/projects/${ninetyDaysId}/board`;
const at = new Date('2026-12-28T09:00:00Z').getTime();
type Server = Awaited<ReturnType<typeof mockApi>>;
// reserves and starts clips for shots 06-08 through the generate route (the fake server; nothing leaves the browser)
const startMissingClips = async (page: Page) => {
  await page.getByRole('button', { name: /Generate 3 missing clips/ }).click();
  await page.getByRole('button', { name: /Reserve up to .* and start/ }).click();
  await expect(page.getByRole('region', { name: 'Running job' }).first()).toBeVisible();
};
// a clip job for shot 08 that the provider rejected, shown in its inspector
const failedClip = async (page: Page, server: Server) => {
  server.handle('POST', `/api/projects/${ninetyDaysId}/generate`, { kind: 'clip', target: { scope: 'shot', shotId: shotId(8) } });
  server.failItem(shotId(8), false);
  await page.reload();
  await page.getByRole('button', { name: /^Shot 08,/ }).click();
  await expect(page.getByRole('button', { name: /Retry clip/ })).toBeVisible();
};
const screens: [string, string, ProductionVariant, SpendVariant, ((page: Page, server: Server) => Promise<void>)?][] = [
  ['board', board, 'board', 'normal'],
  ['board with inspector', `${board}?shot=${shotId(7)}`, 'board', 'normal'],
  ['running job', board, 'board', 'normal', (page) => startMissingClips(page)],
  ['failed clip', board, 'board', 'normal', failedClip],
  ['planned stop', `${board}?shot=${shotId(9)}`, 'board', 'stop'],
  ['empty board', board, 'empty', 'normal'],
  ['review', `/projects/${ninetyDaysId}/review`, 'episode', 'normal'],
];

for (const width of [1440, 900]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });
    for (const [label, path, production, spend, setup] of screens) {
      test(`${label}: every control has a separate 44 px target`, async ({ page }) => {
        const server = await mockApi(page, { production, spend });
        await page.clock.setFixedTime(at);
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await setup?.(page, server);
        const result = await targets(page);
        expect(result.count).toBeGreaterThan(5);
        expect({ small: result.small, overlaps: result.overlaps }).toEqual({ small: [], overlaps: [] });
      });
    }
  });
}

// the review screen is the one screen that must work on a phone
test.describe('390 px', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('review: every control has a separate 44 px target', async ({ page }) => {
    await mockApi(page, { production: 'episode', spend: 'normal' });
    await page.clock.setFixedTime(at);
    await page.goto(`/projects/${ninetyDaysId}/review`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const result = await targets(page);
    expect(result.count).toBeGreaterThan(5);
    expect({ small: result.small, overlaps: result.overlaps }).toEqual({ small: [], overlaps: [] });
  });
});
