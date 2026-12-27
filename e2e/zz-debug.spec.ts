import { test } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { mockApi } from './api';
for (const [w, h] of [[1440, 900], [900, 1100], [390, 844]]) {
  test(`shot ${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await mockApi(page, { production: 'episode', spend: 'normal' });
    await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
    await page.goto(`/projects/${ninetyDaysId}/review`);
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.screenshot({ path: `/tmp/s5/review-${w}.png`, fullPage: true });
  });
}
