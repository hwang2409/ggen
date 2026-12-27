import { expect, test, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId, type ProductionVariant, type SpendVariant } from '../tests/support/ninetyDaysProduction';
import { mockApi } from './api';

const board = `/projects/${ninetyDaysId}/board`;
// the fake server's jobs move only when a test moves them; the clock is pinned for elapsed times
const open = async (page: Page, path: string, production: ProductionVariant = 'board', spend: SpendVariant = 'normal') => {
  await mockApi(page, { production, spend });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
};

test('board with a running job', async ({ page }) => {
  await open(page, board);
  await page.getByRole('button', { name: /Generate 3 missing clips/ }).click();
  await page.getByRole('button', { name: 'Reserve up to $1.30 and start' }).click();
  await expect(page.getByRole('region', { name: 'Running job' })).toHaveCount(3);
  await expect(page).toHaveScreenshot('board-running-job.png', { fullPage: true });
});

test('board with the inspector', async ({ page }) => {
  await open(page, `${board}?shot=${shotId(7)}`);
  await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
  await expect(page).toHaveScreenshot('board-inspector.png');
});

test('board at the planned stop', async ({ page }) => {
  await open(page, board, 'board', 'stop');
  await expect(page.getByRole('button', { name: /planned stop reached/ })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Shots in timeline order' })).toBeVisible();
  await expect(page).toHaveScreenshot('board-budget-stop.png', { fullPage: true });
});

test('episode review', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/review`, 'episode');
  await expect(page.getByRole('table')).toContainText('Total');
  await expect(page).toHaveScreenshot('review.png');
});

// the popover sits over the provenance table; its surface must hide it completely
test('spend popover, this project, over the review', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/review`, 'episode');
  await page.getByRole('button', { name: /^Spend / }).click();
  await page.locator('label', { hasText: 'This project' }).click();
  await expect(page.getByRole('dialog', { name: 'Spend on this project' })).toContainText('up to $2.50');
  await expect(page).toHaveScreenshot('spend-popover-project.png');
});

test.describe('tablet 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('board with the inspector as an overlay sheet', async ({ page }) => {
    await open(page, `${board}?shot=${shotId(7)}`);
    await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
    await expect(page).toHaveScreenshot('board-inspector-900.png');
  });
});

// phone authoring is out, but the assembled 9:16 cut must still play on a phone
test.describe('phone 390 px', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('episode review fits the phone', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/review`, 'episode');
    await expect(page.getByRole('table')).toContainText('Total');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const topbar = (await page.locator('.topbar').boundingBox())!;
    const box = (await page.getByRole('region', { name: 'Player' }).locator('video').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect(box.width / box.height).toBeCloseTo(9 / 16, 2);

    const play = page.getByRole('button', { name: 'Play (Space)' });
    await expect(play).toBeInViewport({ ratio: 1 });
    await play.click({ trial: true });
    await expect(page.getByRole('button', { name: /^Spend / })).toBeInViewport({ ratio: 1 });

    // the shot strip scrolls inside itself; the page never widens
    const strip = page.getByRole('region', { name: 'Shot strip' });
    const scrolled = await strip.evaluate((el) => {
      const overflow = el.scrollWidth > el.clientWidth;
      el.scrollLeft = el.scrollWidth;
      return { overflow, left: el.scrollLeft, page: document.documentElement.scrollWidth };
    });
    expect(scrolled.overflow).toBe(true);
    expect(scrolled.left).toBeGreaterThan(0);
    expect(scrolled.page).toBeLessThanOrEqual(390);
    await expect(page.getByRole('button', { name: /^Shot 10,/ })).toBeInViewport();
  });
});
