import { expect, test } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId } from '../tests/support/ninetyDaysProduction';
import { mockApi } from './api';

const board = `/projects/${ninetyDaysId}/board?shot=${shotId(8)}`;
const story = `/projects/${ninetyDaysId}/story?shot=${shotId(8)}`;

test('edit one shot from its inspector and go back to it', async ({ page }) => {
  await mockApi(page, { production: 'board' });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(board);
  await page.evaluate(() => document.fonts.ready);
  await page.getByRole('link', { name: 'Edit in shot list' }).click();

  await expect(page).toHaveURL(story);
  const shot = page.getByRole('group', { name: 'Shot 08' });
  await expect(shot).toBeFocused();
  await expect(shot).toBeInViewport();
  await expect(page.getByRole('link', { name: 'Back to shot 08' })).toBeInViewport();
  await expect(page.getByRole('textbox', { name: 'Shot 03 action' })).toHaveCount(0);
  await expect(page).toHaveScreenshot('story-one-shot.png');

  await page.reload();
  await expect(page.getByRole('group', { name: 'Shot 08' })).toBeFocused();

  await page.getByRole('link', { name: 'Back to shot 08' }).click();
  await expect(page).toHaveURL(board);
  await expect(page.getByRole('heading', { name: 'Shot 08' })).toBeFocused();
});
