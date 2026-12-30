import { expect, test, type Locator, type Page } from '@playwright/test';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId } from '../tests/support/ninetyDaysProduction';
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

test('a busy project row keeps its length and mode chip together on the first line at 1440', async ({ page }) => {
  const server = await mockApi(page);
  // the Night-shift Nurse after a guide change: assembled, one to review, 13 stale
  await page.route('**/api/projects/summaries', async (route) => {
    const rows = await server.handle('GET', '/api/projects/summaries', undefined).json() as Array<Record<string, unknown>>;
    await route.fulfill({ json: rows.map((row) => ({ ...row, stage: 'review', reached: 'review', stageLabel: 'episode assembled', needsReview: 1, stale: 13 })) });
  });
  await page.goto('/');
  const row = page.getByRole('link', { name: /Ninety Days a Wife/ });
  await expect(row).toContainText('13 stale');
  const middle = async (locator: Locator) => { const box = (await locator.boundingBox())!; return box.y + box.height / 2; };
  const stage = await middle(row.getByText(/· episode assembled/));
  expect(Math.abs((await middle(row.locator('.mode'))) - stage), 'the mode chip sits on the stage line, not a line of its own').toBeLessThan(6);
  expect(Math.abs((await middle(row.getByText('45 s', { exact: true }))) - stage), 'the length sits on the stage line').toBeLessThan(6);
});

test('home declares its favicon and loads with no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await open(page, '/');
  const icon = await page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href ?? '');
  expect(new URL(icon, page.url()).pathname, 'the document declares its icon').toBe('/favicon.ico');
  const favicon = await page.request.get(icon);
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
  await page.getByRole('button', { name: /Start a new episode/ }).click();
  await expect(page.getByText(/Too short to write a hook/)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0)); // the sticky top bar would otherwise land mid-capture
  await expect(page).toHaveScreenshot('start-validation-error.png', { fullPage: true });
});

// three projects made from one long logline: the title is the logline, so the row's only copy of it is the title line.
// one long unbroken word (a hashtag, a pasted URL) cannot wrap at a space, so it must break inside the row.
for (const title of [
  'A street magician must expose her twin before midnight or lose the last memory of their mother.',
  'A street magician must expose #herTwinBeforeMidnightOrLoseTheLastMemoryOfTheirMother tonight.',
]) test(`keyboard focus shows a duplicate project’s whole title inside its row, with no sideways scroll: ${title.slice(31, 48)}`, async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1200 });
  const server = await mockApi(page);
  server.projects.splice(0, 1, ...[0, 1, 2].map((i) => ({ ...server.projects[0], id: crypto.randomUUID(), title, logline: title, createdAt: `2026-12-27T05:5${i}:00.000Z` })));
  await page.goto('/');
  const row = page.getByRole('link', { name: /A street magician/ }).nth(1);
  // the text's own line boxes, against the box the reader can see: the span, clipped by every ancestor up to the row
  const geometry = () => row.locator('span[title]').first().evaluate((el) => {
    const range = document.createRange(); range.selectNodeContents(el);
    const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
    let visible = el.getBoundingClientRect();
    for (let node: Element | null = el; node && node !== el.closest('a')?.parentElement; node = node.parentElement) {
      if (getComputedStyle(node).overflow === 'visible') continue;
      const box = node.getBoundingClientRect();
      visible = new DOMRect(Math.max(visible.left, box.left), Math.max(visible.top, box.top), Math.min(visible.right, box.right) - Math.max(visible.left, box.left), Math.min(visible.bottom, box.bottom) - Math.max(visible.top, box.top));
    }
    const hidden = lines.filter((rect) => rect.left < visible.left - 0.5 || rect.right > visible.right + 0.5 || rect.top < visible.top - 0.5 || rect.bottom > visible.bottom + 0.5);
    return { lines: lines.length, hidden: hidden.length, visibleHeight: visible.height, lineHeight: parseFloat(getComputedStyle(el).lineHeight) };
  });
  expect((await geometry()).hidden, 'the long title is clipped before focus').toBeGreaterThan(0);
  await page.getByRole('button', { name: /^Archive A street magician/ }).first().focus();
  await page.keyboard.press('Tab');
  await expect(row).toBeFocused();
  const focused = await geometry();
  expect(focused.hidden, 'a line of the focused title is clipped').toBe(0);
  expect(focused.visibleHeight, 'the focused title shows as wrapped lines').toBeGreaterThanOrEqual(2 * focused.lineHeight - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the page scrolls sideways').toBe(0);
});

test('spend meter popover', async ({ page }) => {
  await open(page, '/');
  await page.getByRole('button', { name: /^Spend / }).click();
  await expect(page.getByRole('dialog', { name: 'Spend, all projects' })).toBeVisible();
  await expect(page).toHaveScreenshot('spend-popover.png');
});

test('topbar spend meter shows a visible keyboard focus ring', async ({ page }) => {
  await open(page, '/');
  const header = page.getByRole('banner');
  const meter = header.getByRole('button', { name: /^Spend / });
  await expect(meter).toBeVisible();
  await header.getByRole('link', { name: /all projects/ }).focus();
  await page.keyboard.press('Tab');
  await expect(meter).toBeFocused();
  await expect(meter).toHaveCSS('outline-style', 'solid');
  await expect(meter).toHaveCSS('outline-width', '3px');
});

test('project shell, keyboard to a stage', async ({ page }) => {
  await open(page, '/');
  await page.getByRole('link', { name: /Ninety Days a Wife/ }).click();
  // the row opens where the work is: the sample's shot list is not approved, so story; cast is open already
  await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/story$`));
  await page.getByRole('link', { name: /cast/ }).click();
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

test('the "production" path opens the board under its own path', async ({ page }) => {
  await open(page, `/projects/${ninetyDaysId}/production?shot=${shotId(7)}`, { production: 'board' });
  await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/board\\?shot=${shotId(7)}$`));
  await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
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
    expect(rail.map(([word]) => word)).toEqual(['Guide', 'Episode', 'Shots']);
    for (const [word, width] of rail) expect(width, `rail "${word}" is cut`).toBeGreaterThan(30);
    await page.getByRole('button', { name: 'Continuity' }).click();
    await expect(page.getByRole('dialog', { name: 'Continuity' })).toBeVisible();
    for (const path of ['story', 'board', 'review']) {
      await page.goto(`/projects/${ninetyDaysId}/${path}`);
      await expect(page.locator('nav[aria-label="Stages"] [aria-current="page"]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `${path} scrolls sideways`).toBeLessThanOrEqual(900);
    }
  });
  test('project crumb shows the title; hover, keyboard focus, and a click give the whole title and the logline on screen', async ({ page }) => {
    const server = await open(page, '/');
    const logline = 'A dismissed hotel maid discovers the billionaire guest she was fired for insulting is her secret husband.';
    const title = 'The Maid Who Was Fired for Insulting the Billionaire Guest Turns Out to Be His Secret Wife, and Now He Needs Her Back Before the Board Meets';
    const created = await server.handle('POST', '/api/projects', { logline, providerMode: 'mock', targetSeconds: 45 }).json() as { id: string };
    expect(server.handle('PATCH', `/api/projects/${created.id}`, { title }).status).toBe(200);
    await page.goto(`/projects/${created.id}/story`);
    await expect(page.locator('.crumb')).toHaveAttribute('title', `${title}\n${logline}`);
    // a real control, named with the whole title, that discloses it under the bar while focused
    const crumb = page.getByRole('button', { name: `${title} 45 s target`, exact: true });
    await page.keyboard.press('Tab'); // brand
    await page.keyboard.press('Tab');
    await expect(crumb).toBeFocused();
    await expect(crumb).toHaveAttribute('aria-expanded', 'true');
    const full = page.locator('.crumb-full');
    await expect(full).toHaveText(`${title}${logline}`);
    await expect(full).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(crumb).toHaveAttribute('aria-expanded', 'false');
    await expect(full).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(full).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    await expect(full).toBeHidden();
    // the crumb takes the room the bar has instead of a fixed 220 px
    expect((await crumb.boundingBox())!.width).toBeGreaterThan(240);
    // desktop cuts the same title to one line and discloses it the same way
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press('Shift+Tab');
    await expect(crumb).toBeFocused();
    await expect(full).toHaveText(`${title}${logline}`);
    await expect(full).toBeInViewport({ ratio: 1 });
  });
});

test.describe('phone 390 px', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  const maid = 'The Maid Who Was Fired for Insulting the Billionaire Guest Turns Out to Be His Secret Wife, and Now He Needs Her Back Before the Board Meets';
  const magician = 'A street magician must expose her twin before midnight or lose the last memory of their mother.';
  const hashtag = 'A street magician must expose #herTwinBeforeMidnightOrLoseTheLastMemoryOfTheirMother tonight.';

  test('from the board, every stage is one 44 px tap away, the current one marked', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/board`, { production: 'episode' });
    await expect(page.getByRole('heading', { name: 'Production' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Stages' });
    const tabs = nav.getByRole('link');
    await expect(tabs).toHaveText([/story/, /cast/, /production/, /review/]);
    for (const tab of await tabs.all()) {
      await expect(tab, `${await tab.textContent()} is hidden on a phone`).toBeInViewport({ ratio: 1 });
      const box = (await tab.boundingBox())!;
      expect(Math.min(box.width, box.height), `${await tab.textContent()} is under 44 px`).toBeGreaterThanOrEqual(44);
    }
    await expect(nav.locator('[aria-current="page"]')).toHaveText(/production/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'the bar scrolls sideways').toBeLessThanOrEqual(390);
    await tabs.filter({ hasText: 'review' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${ninetyDaysId}/review$`));
    await expect(nav.locator('[aria-current="page"]')).toHaveText(/review/);
  });

  test('the bar gives the project title room to read, and its full title gets out of the way', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/board`, { production: 'episode' });
    const crumb = page.locator('.crumb > button');
    // two lines of about 130 px: room for about 35 characters, not "A b…"
    expect((await page.locator('.crumb .t').boundingBox())!.width, 'the title is cut to a few letters').toBeGreaterThanOrEqual(120);
    const full = page.locator('.crumb-full');
    await crumb.click();
    await expect(full).toBeVisible();
    await page.mouse.wheel(0, 300);
    await expect(full, 'the full title stays over the page after a scroll').toBeHidden();
    await page.evaluate(() => window.scrollTo(0, 0));
    await crumb.click();
    await expect(full).toBeVisible();
    await page.mouse.click(8, 500); // the board's empty left margin
    await expect(full, 'the full title stays over the heading after a tap elsewhere').toBeHidden();
  });

  test('cast fits the phone: cards stack, actions stay reachable, and the look strip wraps', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/cast`);
    await expect(page.getByRole('heading', { name: 'Cast references' })).toBeVisible();
    const overflow = await page.evaluate(() => ({ width: document.documentElement.scrollWidth - document.documentElement.clientWidth, offenders: [...document.querySelectorAll('*')].map((el) => ({ tag: el.tagName, className: (el as HTMLElement).className, right: el.getBoundingClientRect().right })).filter(({ right }) => right > 390.5).slice(-8) }));
    expect(overflow.width, `the cast page scrolls sideways: ${JSON.stringify(overflow.offenders)}`).toBe(0);

    const cards = page.locator('.cast-card');
    const first = await cards.nth(0).boundingBox();
    const second = await cards.nth(1).boundingBox();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second!.y, 'cast cards remain side by side').toBeGreaterThan(first!.y + first!.height - 1);

    const editLook = page.getByRole('link', { name: 'Edit look' });
    const approve = page.getByRole('button', { name: 'Approve v2' });
    for (const control of [editLook, approve]) {
      const box = await control.boundingBox();
      expect(box, `${await control.getAttribute('aria-label') ?? await control.textContent()} is not visible`).not.toBeNull();
      expect(box!.x, 'a cast action starts left of the screen').toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, 'a cast action ends right of the screen').toBeLessThanOrEqual(390);
    }

    await page.getByRole('button', { name: 'Generate v4' }).first().click();
    await expect(page.getByText(/One reference generates at a time/).first()).toBeVisible();
  });

  test('story fits the phone: one document picker, one column, and the actions on screen', async ({ page }) => {
    await open(page, `/projects/${ninetyDaysId}/story`);
    await expect(page.getByRole('article', { name: 'Episode script v2' })).toBeVisible();
    const overflow = await page.evaluate(() => ({ width: document.documentElement.scrollWidth - document.documentElement.clientWidth, offenders: [...document.querySelectorAll('*')].map((el) => ({ tag: el.tagName, className: (el as HTMLElement).className, text: el.textContent?.slice(0, 80), parent: el.parentElement?.className, right: el.getBoundingClientRect().right })).filter(({ right }) => right > 390.5).slice(0, 8) }));
    expect(overflow.width, `the story page scrolls sideways: ${JSON.stringify(overflow.offenders)}`).toBe(0);
    await expect(page.getByRole('navigation', { name: 'Story outline' })).toBeHidden();
    const picker = page.getByRole('combobox', { name: 'Document' });
    await expect(picker).toBeInViewport({ ratio: 1 });
    for (const control of [page.getByRole('button', { name: /^Save v/ }), page.getByRole('button', { name: /^Regenerate/ })]) {
      const box = await control.boundingBox();
      expect(box, `${await control.textContent()} is not visible`).not.toBeNull();
      expect(box!.x + box!.width, `${await control.textContent()} ends right of the screen`).toBeLessThanOrEqual(390);
    }
    await picker.selectOption({ label: 'Series guide' });
    await expect(page.getByRole('heading', { level: 2, name: 'Series guide', exact: true })).toBeVisible();
  });

  test('start fits the phone: no sideways scroll, a stacked form, and every row action on screen', async ({ page }) => {
    const server = await mockApi(page, { mediaError: 'ffmpeg was not found on PATH. Install ffmpeg, then restart the server.' });
    const [seed] = server.projects;
    server.projects.push({ ...seed, id: crypto.randomUUID(), title: 'The Last Voicemail', isSample: true },
      ...[maid, magician, magician, hashtag].map((title, i) => ({ ...seed, id: crypto.randomUUID(), title, logline: title, createdAt: `2026-12-27T05:5${i}:00.000Z` })));
    await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole('link', { name: /Ninety Days a Wife/ })).toBeVisible();

    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const box = async (locator: Locator) => (await locator.boundingBox())!;
    const onScreen = async (locator: Locator, what: string) => {
      const { x, width } = await box(locator);
      expect(x, `${what} starts left of the screen`).toBeGreaterThanOrEqual(0);
      expect(x + width, `${what} ends right of the screen`).toBeLessThanOrEqual(390);
    };
    expect(await overflow(), 'the page scrolls sideways').toBe(0);
    await onScreen(page.getByRole('link', { name: 'microdrama studio, all projects' }), 'the brand');
    await onScreen(page.getByRole('button', { name: /^Spend / }), 'the spend meter');
    await onScreen(page.getByRole('alert').filter({ hasText: 'Episode assembly is unavailable.' }), 'the media banner');

    const [mock, fal] = [await box(page.locator('label.radio:not(.paid)')), await box(page.locator('label.radio.paid'))];
    expect(fal.y, 'the provider choices sit side by side').toBeGreaterThanOrEqual(mock.y + mock.height);
    for (const description of await page.locator('label.radio .d2').all()) await onScreen(description, 'a provider description');
    await onScreen(page.getByRole('button', { name: 'Start a new episode' }), 'the primary action');
    await onScreen(page.getByRole('button', { name: 'Compare up to 5 loglines' }), 'the bench action');

    const sample = page.getByRole('heading', { name: 'The Last Voicemail' });
    expect((await box(sample)).width, 'the sample title is squeezed beside its button').toBeGreaterThan(240);
    await onScreen(page.getByRole('button', { name: 'Open sample episode' }), 'the sample action');

    for (const title of [maid, magician, hashtag]) {
      const link = page.getByRole('link', { name: new RegExp(title.slice(0, 40).replace(/[.#]/g, '\\$&')) }).first();
      expect((await box(link)).width, `the "${title.slice(0, 20)}" row is squeezed beside its actions`).toBeGreaterThan(300);
      await onScreen(page.getByRole('button', { name: `Rename ${title}`, exact: false }).first(), 'rename');
      await onScreen(page.getByRole('button', { name: `Archive ${title}`, exact: false }).first(), 'archive');
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page).toHaveScreenshot('start-projects-390.png', { fullPage: true });

    // keyboard: the focused row shows its whole title, then Tab reaches rename and archive, and archive confirms on screen
    const maidLink = page.getByRole('link', { name: new RegExp(maid.slice(0, 30)) });
    const clipped = () => maidLink.locator('span[title]').evaluate((el) => el.scrollHeight - el.clientHeight > 1);
    expect(await clipped(), 'the long title is cut before focus').toBe(true);
    await maidLink.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(maidLink).toBeFocused();
    expect(await clipped(), 'the focused title is still cut').toBe(false);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: `Rename ${maid}` })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: `Archive ${maid}` })).toBeFocused();
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('button', { name: 'Archive project' });
    await expect(confirm).toBeFocused();
    await onScreen(confirm, 'the archive confirm');
    await onScreen(page.getByRole('button', { name: 'Cancel archive' }), 'the archive cancel');
    expect(await overflow(), 'the archive confirm scrolls sideways').toBe(0);

    // the paid confirm keeps its words readable and its two buttons on screen
    await page.locator('input[value="fal"]').click({ force: true });
    const paid = page.getByRole('group', { name: 'Confirm paid provider' });
    expect((await box(paid.locator('p'))).width, 'the paid confirm text is squeezed into a column').toBeGreaterThan(240);
    await onScreen(paid.getByRole('button', { name: 'Keep free local preview' }), 'keep free local preview');
    await onScreen(paid.getByRole('button', { name: 'Use paid AI (fal.ai)' }), 'use paid AI');
    expect(await overflow(), 'the paid confirm scrolls sideways').toBe(0);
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
