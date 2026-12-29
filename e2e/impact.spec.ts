import { expect, test, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { mockApi } from './api';

/** Every write the page sends to /api, as "PATCH /api/documents/…/status" (price estimates and impact previews are reads sent as POST). */
const writesOf = (page: Page) => {
  const writes: string[] = [];
  page.on('request', (request) => { if (request.method() !== 'GET' && request.url().includes('/api/') && !/\/(estimate|impact)$/.test(request.url())) writes.push(`${request.method()} ${new URL(request.url()).pathname}`); });
  return writes;
};

// a real browser, because the keyboard paths of the native <dialog> (Esc, focus on open) are the platform's
test('the approval impact sheet cancels with Esc and confirms with Enter', async ({ page }) => {
  const api = await mockApi(page, { production: 'board' });
  const writes = writesOf(page);
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(`/projects/${ninetyDaysId}/story`);
  await page.getByRole('textbox', { name: 'Beat 03 line, Celeste' }).fill('She won’t last a week.');
  const approve = page.getByRole('button', { name: 'Approve episode script' });
  const sheet = page.getByRole('dialog', { name: 'Confirm approval impact' });

  await approve.click();
  await expect(sheet).toContainText('This approval will make 1 document, 9 shots, 12 keyframes and 6 clips stale.');
  await expect(sheet.getByRole('button', { name: 'Confirm approval' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  expect(writes).toEqual([]);
  await expect(approve).toBeEnabled();

  await approve.click();
  await expect(sheet.getByRole('button', { name: 'Confirm approval' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeHidden();
  await expect(page.getByText('v3 · approved', { exact: true }).first()).toBeVisible();
  const v3 = api.documents.find((d) => d.kind === 'script' && d.version === 3)!;
  expect(writes).toEqual([`POST /api/projects/${ninetyDaysId}/documents`, `PATCH /api/documents/${v3.id}/status`]);
});

test('a cast reference approval with downstream work asks first, and Esc cancels it', async ({ page }) => {
  await mockApi(page, { production: 'board' });
  const writes = writesOf(page);
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(`/projects/${ninetyDaysId}/cast`);
  const julian = page.getByRole('article', { name: 'Julian Vance' });
  await julian.getByRole('button', { name: 'Approve v2' }).click();
  const sheet = page.getByRole('dialog', { name: 'Confirm approval impact' });
  await expect(sheet).toContainText('Julian Vance’s reference change will make');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  expect(writes).toEqual([]);
  await expect(julian.getByRole('button', { name: 'Approve v2' })).toBeEnabled();
});
