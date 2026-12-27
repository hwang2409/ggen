import { expect, test, type Page } from '@playwright/test';

const open = async (page: Page, path: string) => {
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
};

test('start with projects', async ({ page }) => {
  await open(page, '/');
  await expect(page.getByRole('link', { name: /Ninety Days a Wife/ })).toBeVisible();
  await expect(page).toHaveScreenshot('start-projects.png', { fullPage: true });
});

test('start empty', async ({ page }) => {
  await open(page, '/?fixture=empty');
  await expect(page.getByText('No projects yet')).toBeVisible();
  await expect(page).toHaveScreenshot('start-empty.png', { fullPage: true });
});

test('new project validation error', async ({ page }) => {
  await open(page, '/?fixture=empty');
  await page.getByLabel('Logline').fill('Rich guy marries girl.');
  await page.getByRole('button', { name: /Create project/ }).click();
  await expect(page.getByText(/Too short to write a hook/)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0)); // the sticky top bar would otherwise land mid-capture
  await expect(page).toHaveScreenshot('start-validation-error.png', { fullPage: true });
});

test('spend meter popover', async ({ page }) => {
  await open(page, '/');
  await page.getByRole('button', { name: /^Spend / }).click();
  await expect(page.getByRole('dialog', { name: 'Spend tonight' })).toBeVisible();
  await expect(page).toHaveScreenshot('spend-popover.png');
});

test('project shell, keyboard to a stage', async ({ page }) => {
  await open(page, '/');
  await page.getByRole('link', { name: /Ninety Days a Wife/ }).click();
  await expect(page).toHaveURL(/\/projects\/ninety-days\/story$/);
  await page.getByRole('link', { name: /production/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: /production/ })).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveScreenshot('shell-production.png', { fullPage: true });
});

test.describe('tablet 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('start with projects', async ({ page }) => {
    await open(page, '/');
    await expect(page).toHaveScreenshot('start-projects-900.png', { fullPage: true });
  });
  test('project shell', async ({ page }) => {
    await open(page, '/projects/ninety-days/story');
    await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
    await expect(page).toHaveScreenshot('shell-story-900.png', { fullPage: true });
  });
});
