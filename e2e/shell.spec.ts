import { expect, test, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { mockApi } from './api';

const open = async (page: Page, path: string, { seed = true } = {}) => {
  await mockApi(page, { seed });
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
  await open(page, '/', { seed: false });
  await expect(page.getByText('No projects yet')).toBeVisible();
  await expect(page).toHaveScreenshot('start-empty.png', { fullPage: true });
});

test('new project validation error', async ({ page }) => {
  await open(page, '/', { seed: false });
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
  await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/story$`));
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
    await open(page, `/projects/${ninetyDaysId}/story`);
    await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
    await expect(page).toHaveScreenshot('shell-story-900.png', { fullPage: true });
  });
});

test('story rail buttons are separate 44 px targets', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/story`);
  await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
  const boxes = await page.locator('nav[aria-label="Story outline"] button').evaluateAll((buttons) =>
    buttons.map((b) => b.getBoundingClientRect()).filter((r) => r.height > 0).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height })));
  expect(boxes.length).toBeGreaterThan(5);
  for (const box of boxes) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  // one column: each button's box ends before the next begins, so no two hit areas share a pixel
  const sorted = [...boxes].sort((a, b) => a.top - b.top);
  sorted.slice(1).forEach((box, i) => expect(box.top).toBeGreaterThanOrEqual(sorted[i].bottom));
});
