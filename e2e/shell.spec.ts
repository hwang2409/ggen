import { expect, test, type Locator, type Page } from '@playwright/test';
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
  // the row opens the furthest stage: the sample's bible is approved, so cast
  await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/cast$`));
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

/** Each control's hit area (its box grown by any absolute ::after) is at least 44 px each way and shares no pixel with another. */
const expectSeparateTargets = async (controls: Locator, min = 2) => {
  const areas = await controls.evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    const after = getComputedStyle(el, '::after');
    const grow = (side: 'top' | 'right' | 'bottom' | 'left') => after.position === 'absolute' ? Math.max(0, -parseFloat(after[side]) || 0) : 0;
    return { top: r.top - grow('top'), right: r.right + grow('right'), bottom: r.bottom + grow('bottom'), left: r.left - grow('left'), shown: r.height > 0 };
  }).filter((a) => a.shown));
  expect(areas.length).toBeGreaterThanOrEqual(min);
  for (const a of areas) expect(Math.min(a.right - a.left, a.bottom - a.top)).toBeGreaterThanOrEqual(44);
  areas.forEach((a, i) => areas.slice(i + 1).forEach((b) => {
    const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
    expect(overlap, `hit areas overlap: ${JSON.stringify(a)} and ${JSON.stringify(b)}`).toBe(false);
  }));
};

test('story rail buttons are separate 44 px targets', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/story`);
  await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
  await expectSeparateTargets(page.locator('nav[aria-label="Story outline"] button'), 6);
});

test('cast version buttons are separate 44 px targets', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/cast`);
  await expect(page.getByRole('button', { name: 'v3, approved' })).toBeVisible();
  await expectSeparateTargets(page.locator('button.thumb'), 5);
});

test.describe('trope toggles at 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('wrapped trope toggles are separate 44 px targets', async ({ page }) => {
    await open(page, '/', { seed: false });
    await expectSeparateTargets(page.locator('button.toggle'), 6);
  });
});
