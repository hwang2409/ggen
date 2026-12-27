import { expect, test, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId, type ProductionVariant, type SpendVariant } from '../tests/support/ninetyDaysProduction';
import { mockApi } from './api';

const board = `/projects/${ninetyDaysId}/board`;
// stand-in jobs advance with the clock; pinning it holds every job still for the capture
const open = async (page: Page, path: string, production: ProductionVariant = 'board', spend: SpendVariant = 'normal') => {
  await mockApi(page, { production, spend });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
};

test('board with a running job', async ({ page }) => {
  await open(page, `${board}?generate=slow`);
  await page.getByRole('button', { name: /Generate 3 missing clips/ }).click();
  await page.getByRole('button', { name: 'Start 3 mock clips' }).click();
  await expect(page.getByRole('region', { name: 'Running job' })).toContainText('0 of 3');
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

test.describe('tablet 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('board with the inspector as an overlay sheet', async ({ page }) => {
    await open(page, `${board}?shot=${shotId(7)}`);
    await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
    await expect(page).toHaveScreenshot('board-inspector-900.png');
  });
});
