import { expect, test, type Locator, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import type { Options } from '../tests/support/fakeServer';
import { mockApi } from './api';

const open = async (page: Page, path: string, options: Options = {}) => {
  const server = await mockApi(page, options);
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
  return server;
};

test('start with projects', async ({ page }) => {
  await open(page, '/');
  await expect(page.getByRole('link', { name: /Ninety Days a Wife/ })).toBeVisible();
  await expect(page).toHaveScreenshot('start-projects.png', { fullPage: true });
});

// a browser asks for /favicon.ico on every page; a 404 there is a console error on the very first screen
test('home has a favicon and loads with no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await open(page, '/');
  const favicon = await page.request.get('/favicon.ico');
  expect(favicon.status(), 'GET /favicon.ico').toBe(200);
  expect(favicon.headers()['content-type']).toContain('image/');
  await expect(page.getByRole('link', { name: /Ninety Days a Wife/ })).toBeVisible();
  expect(errors).toEqual([]);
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

test('a truncated project title reads in full while its row has keyboard focus', async ({ page }) => {
  const server = await mockApi(page);
  const title = 'A street magician must expose her twin before midnight or lose the last memory of their mother.';
  server.projects[0] = { ...server.projects[0], title };
  await page.goto('/');
  const name = page.getByRole('link', { name: /A street magician/ }).locator('span[title]').first();
  const cut = () => name.evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(await cut()).toBe(true);
  await page.getByRole('button', { name: /^Archived/ }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: /A street magician/ })).toBeFocused();
  expect(await cut(), 'a keyboard user cannot hover for the title tooltip').toBe(false);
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
  // production has no shots yet: its tab says why instead of opening an empty board
  await page.getByRole('link', { name: /production/ }).focus();
  await expect(page.getByText('after the shot list is approved')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/cast$`));
  await expect(page).toHaveScreenshot('shell-stage-closed.png', { fullPage: true });
  await page.getByRole('link', { name: /story/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: /story/ })).toHaveAttribute('aria-current', 'page');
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
  test('stage words and story rail names stay readable, nothing scrolls sideways', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/story`);
    await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
    const widths = (labels: Locator) => labels.evaluateAll((els) => els.map((el) => [el.textContent, el.getBoundingClientRect().width] as const));
    for (const [word, width] of await widths(page.locator('nav[aria-label="Stages"] .label'))) expect(width, `stage "${word}" is not shown`).toBeGreaterThan(20);
    const rail = await widths(page.locator('nav[aria-label="Story outline"] .rail-item > span:first-child'));
    expect(rail.map(([word]) => word)).toEqual(['Bible', 'Episode', 'Shots']);
    for (const [word, width] of rail) expect(width, `rail "${word}" is cut`).toBeGreaterThan(30);
    await page.getByRole('button', { name: 'Continuity' }).click();
    await expect(page.getByRole('dialog', { name: 'Continuity' })).toBeVisible();
    for (const path of ['story', 'board', 'review']) {
      await page.goto(`/projects/${ninetyDaysId}/${path}`);
      await expect(page.locator('nav[aria-label="Stages"] [aria-current="page"]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `${path} scrolls sideways`).toBeLessThanOrEqual(900);
    }
  });
  test('project crumb shows the title and gives the full title on hover and focus', async ({ page }) => {
    const server = await open(page, '/');
    const logline = 'A dismissed hotel maid discovers the billionaire guest she was fired for insulting is her secret husband.';
    const title = 'The Maid Who Was Fired for Insulting the Billionaire Guest Turns Out to Be His Secret Wife, and Now He Needs Her Back Before the Board Meets';
    const created = await server.handle('POST', '/api/projects', { logline, providerMode: 'mock', targetSeconds: 45 }).json() as { id: string };
    expect(server.handle('PATCH', `/api/projects/${created.id}`, { title }).status).toBe(200);
    await page.goto(`/projects/${created.id}/story`);
    const crumb = page.locator('.crumb');
    await expect(crumb).toHaveAttribute('title', title);
    await expect(crumb).toHaveAccessibleDescription(title);
    await page.keyboard.press('Tab'); // brand
    await page.keyboard.press('Tab');
    await expect(crumb).toBeFocused();
    expect(await crumb.evaluate((el) => getComputedStyle(el, '::before').content)).toBe(JSON.stringify(title));
    // the crumb takes the room the bar has instead of a fixed 220 px
    expect((await crumb.boundingBox())!.width).toBeGreaterThan(240);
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

test.describe('concept bench', () => {
  const openBench = async (page: Page, options: Options) => {
    const server = await open(page, '/', options);
    await page.getByRole('button', { name: 'Compare up to 5 loglines' }).click();
    await expect(page.getByRole('heading', { name: 'Concept bench' })).toBeVisible();
    return server;
  };
  const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

  test('empty bench', async ({ page }) => {
    await openBench(page, {});
    await expect(page.getByRole('heading', { name: 'Nothing on the bench yet' })).toBeVisible();
    await expect(page).toHaveScreenshot('bench-empty.png', { fullPage: true });
  });

  test('compare by keyboard, then promote one into a mock project', async ({ page }) => {
    const server = await openBench(page, { concepts: true });
    const [, second] = server.concepts;
    await expect(page.getByRole('listitem', { name: second.logline })).toContainText('up to $');
    await noOverflow(page);
    await expect(page).toHaveScreenshot('bench-compare.png', { fullPage: true });

    // the radios share one name: Tab lands on the group, arrows choose
    await page.getByRole('radio', { name: `Select ${server.concepts[0].logline}` }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('radio', { name: `Select ${second.logline}` })).toBeChecked();
    await page.getByRole('button', { name: /Promote selected to mock project/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/projects\/[^/]+\/story$/);
    const project = server.projects.find((p) => p.id === second.promotedProjectId)!;
    expect(project).toEqual(expect.objectContaining({ logline: second.logline, providerMode: 'mock', targetSeconds: second.targetSeconds }));
    expect(server.concepts.filter((c) => c.status === 'active')).toHaveLength(2);
  });

  test.describe('900 px', () => {
    test.use({ viewport: { width: 900, height: 1100 } });
    test('compare and a new row stack without overflow, with 44 px targets', async ({ page }) => {
      await openBench(page, { concepts: true });
      await page.getByRole('radio').first().check({ force: true });
      await page.getByRole('button', { name: 'Add logline' }).click();
      await page.getByRole('textbox', { name: 'Logline' }).fill('A night nurse discovers the patient in bed four is the husband who faked his own death.');
      await page.getByRole('textbox', { name: 'Logline' }).blur();
      await noOverflow(page);
      await expectSeparateTargets(page.locator('main .pick'), 3);
      await expectSeparateTargets(page.locator('main li button.btn'), 6);
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(page).toHaveScreenshot('bench-compare-900.png', { fullPage: true });
    });
  });
});
