import { expect, test, type Page } from '@playwright/test';

const logline = 'A courier discovers her missing sister is trapped inside the city election campaign.';

async function blockExternalNetwork(page: Page) {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      await route.abort('blockedbyclient');
      return;
    }
    await route.continue();
  });
}

async function waitForIdle(page: Page) {
  await expect(page.getByRole('status').filter({ hasText: /generat|writ|assembl/i })).toHaveCount(0, { timeout: 30_000 });
}

async function approveDocument(page: Page, name: RegExp) {
  await expect(page.getByRole('button', { name })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name }).click();
  await waitForIdle(page);
}

// The real server gets isolated storage from the webServer command in playwright.config.ts.
// This is intentionally not the fixture API used by shell.spec.ts.
test('mock mode creates, assembles, plays, and downloads an episode', async ({ page }) => {
  // slice 10: the durable end-to-end orchestrator and its production routes are not on any phase-a branch yet.
  test.fixme(true, 'slice 10 must wire the full mock pipeline from approved documents through assembly');

  await blockExternalNetwork(page);
  await page.goto('/');
  await page.getByLabel('Logline').fill(logline);
  await page.getByRole('radio', { name: /mock/i }).check();
  await page.getByRole('button', { name: /create project/i }).click();

  await expect(page).toHaveURL(/\/projects\/[^/]+\/story$/);
  await expect(page.getByRole('heading', { name: /series bible/i })).toBeVisible();
  await page.getByRole('button', { name: /write bible/i }).click();
  await waitForIdle(page);
  await approveDocument(page, /approve & write episode script/i);
  await approveDocument(page, /approve & write shot list/i);
  await approveDocument(page, /approve shot list/i);

  await page.getByRole('link', { name: /cast references/i }).click();
  await expect(page.getByRole('heading', { name: /cast references/i })).toBeVisible();
  const reference = page.getByRole('button', { name: /generate v1/i }).first();
  await reference.click();
  await waitForIdle(page);
  await page.getByRole('button', { name: /approve v1/i }).first().click();
  await expect(page.getByRole('link', { name: /production board/i })).toBeVisible();

  await page.getByRole('link', { name: /production board/i }).click();
  await expect(page.getByRole('heading', { name: /^production$/i })).toBeVisible();
  await page.getByRole('button', { name: /shot 01/i }).click();
  await page.getByRole('button', { name: /draw keyframe/i }).click();
  await expect(page.getByRole('button', { name: /^(in queue|drawing)$/i })).toBeVisible({ timeout: 10_000 });
  await page.reload();
  await waitForIdle(page);
  await page.getByRole('button', { name: /shot 01/i }).click();
  await expect(page.getByText(/keyframe/i).first()).toBeVisible();
  await page.getByRole('button', { name: /approve keyframe/i }).click();
  await page.getByRole('button', { name: /shot 01/i }).click();
  await page.getByRole('button', { name: /animate/i }).click();
  await waitForIdle(page);
  await page.getByRole('button', { name: /^assemble$/i }).click();
  await waitForIdle(page);

  await page.getByRole('link', { name: /episode review|review/i }).click();
  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration)).toBeGreaterThan(0);
  const download = page.getByRole('link', { name: /mp4/i });
  const href = await download.getAttribute('href');
  expect(href).toBeTruthy();
  const response = await page.request.get(new URL(href!, page.url()).toString());
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toContain('video/');
});
