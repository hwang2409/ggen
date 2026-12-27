import { expect, test, type Page } from '@playwright/test';

// Fixture jobs advance with the clock; pinning it holds every job still for the capture.
const open = async (page: Page, path: string) => {
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
};

test('board with a running job', async ({ page }) => {
  await open(page, '/projects/ninety-days/board?production=long-job');
  await expect(page.getByRole('region', { name: 'Running job' })).toContainText('1 of 5');
  await expect(page).toHaveScreenshot('board-long-job.png', { fullPage: true });
});

test('board with the inspector on a provider error', async ({ page }) => {
  await open(page, '/projects/ninety-days/board?production=provider-error&shot=shot-08');
  await expect(page.getByRole('complementary').getByRole('alert')).toContainText('It may have been charged.');
  await expect(page).toHaveScreenshot('board-provider-error.png');
});

test('board at the planned stop', async ({ page }) => {
  await open(page, '/projects/ninety-days/board?fixture=stop&production=partial');
  await expect(page.getByText('Planned spend reached: $22.00 of $22. Paid generation is off.')).toBeVisible();
  await expect(page).toHaveScreenshot('board-budget-stop.png', { fullPage: true });
});

test('episode review', async ({ page }) => {
  await open(page, '/projects/ninety-days/review?production=episode');
  await expect(page.getByRole('table')).toContainText('Total');
  await expect(page).toHaveScreenshot('review.png');
});

test.describe('tablet 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('board with the inspector as an overlay sheet', async ({ page }) => {
    await open(page, '/projects/ninety-days/board?shot=shot-07');
    await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
    await expect(page).toHaveScreenshot('board-inspector-900.png');
  });
});
