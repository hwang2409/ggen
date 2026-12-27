import { expect, test, type Page } from '@playwright/test';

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

const screens = [
  ['board', '/projects/ninety-days/board'],
  ['board with inspector', '/projects/ninety-days/board?shot=shot-07'],
  ['provider error', '/projects/ninety-days/board?production=provider-error&shot=shot-08'],
  ['long job', '/projects/ninety-days/board?production=long-job'],
  ['planned stop', '/projects/ninety-days/board?fixture=stop&production=partial&shot=shot-09'],
  ['empty board', '/projects/ninety-days/board?production=empty'],
  ['review', '/projects/ninety-days/review?production=episode'],
] as const;

for (const width of [1440, 900]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });
    for (const [label, path] of screens) {
      test(`${label}: every control has a separate 44 px target`, async ({ page }) => {
        await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        const result = await targets(page);
        expect(result.count).toBeGreaterThan(5);
        expect({ small: result.small, overlaps: result.overlaps }).toEqual({ small: [], overlaps: [] });
      });
    }
  });
}
