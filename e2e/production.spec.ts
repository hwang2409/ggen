import { expect, test, type Page } from '@playwright/test';
import { jobKind } from '../tests/support/fakeServer';
import { ninetyDaysId } from '../tests/support/ninetyDays';
import { shotId, type ProductionVariant, type SpendVariant } from '../tests/support/ninetyDaysProduction';
import { deliveryFailures, deliveryReady } from '../tests/support/deliveryFixtures';
import { mockApi } from './api';

const board = `/projects/${ninetyDaysId}/board`;
// the fake server's jobs move only when a test moves them; the clock is pinned for elapsed times
const open = async (page: Page, path: string, production: ProductionVariant = 'board', spend: SpendVariant = 'normal') => {
  await mockApi(page, { production, spend });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready);
};

test('board with a running job', async ({ page }) => {
  await open(page, board);
  await page.getByRole('button', { name: /Generate 3 missing clips/ }).click();
  await page.getByRole('button', { name: 'Reserve up to $1.30 and start' }).click();
  // one job for the three shots
  await expect(page.getByRole('region', { name: 'Running job' })).toHaveCount(1);
  await expect(page).toHaveScreenshot('board-running-job.png', { fullPage: true });
});

test('an open bulk confirm is the only decision; focus goes in and comes back on cancel', async ({ page }) => {
  await open(page, board);
  const trigger = page.getByRole('button', { name: /Generate 3 missing clips/ });
  const confirm = page.getByRole('dialog', { name: 'Generate 3 missing clips' });
  for (const close of ['Cancel', 'Escape'] as const) {
    await trigger.click();
    await expect(confirm).toBeVisible();
    // the trigger no longer reads as an action beside Start
    await expect(trigger).toBeDisabled();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(trigger).not.toHaveClass(/primary/);
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press(close === 'Cancel' ? 'Enter' : 'Escape');
    await expect(confirm).toBeHidden();
    await expect(trigger).toBeEnabled();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
  }
});

test('board with the inspector', async ({ page }) => {
  await open(page, `${board}?shot=${shotId(7)}`);
  await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
  await expect(page).toHaveScreenshot('board-inspector.png');
});

/** A free preview with four header steps at once: generate 3 clips, review keyframes, review clips, and assemble. */
const crowdedBoard = async (page: Page) => {
  const server = await mockApi(page, { production: 'board' });
  server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
  const keyframe = (n: number) => server.assets.find((a) => a.shotId === shotId(n) && a.kind === 'keyframe')!.id;
  server.assets = server.assets.filter((a) => !(a.kind === 'clip' && [shotId(1), shotId(2), shotId(3)].includes(a.shotId!)));
  server.shots = server.shots.map((shot, i) => ({ ...shot, approvedKeyframeAssetId: i < 3 ? keyframe(i + 1) : null, approvedClipAssetId: null, staleAt: null }));
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
};
// the toolbar is the header's second block, after the title
const toolButtons = (page: Page) => page.locator('.board-h > div:nth-child(2) > .btn');
const toolbarRows = (page: Page) => toolButtons(page).evaluateAll((buttons) =>
  [...new Set(buttons.map((b) => Math.round(b.getBoundingClientRect().top)))]);

test('the board header keeps four steps on one line beside the docked inspector, and wraps whole at 900 and 390', async ({ page }) => {
  await crowdedBoard(page);
  await page.goto(`${board}?shot=${shotId(2)}`);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole('heading', { name: 'Shot 02' })).toBeVisible();
  await expect(toolButtons(page)).toHaveCount(4);
  expect(await toolbarRows(page), 'one line at 1440 with the inspector open').toHaveLength(1);
  const title = (await page.getByRole('heading', { name: 'Production' }).boundingBox())!;
  const first = (await toolButtons(page).first().boundingBox())!;
  expect(first.y, 'beside the title, not under it').toBeLessThan(title.y + title.height);

  await page.setViewportSize({ width: 900, height: 1100 });
  await page.getByRole('button', { name: 'Close inspector (Esc)' }).click();
  // too wide for the title's row: the whole toolbar moves under the title, flush left, still one line
  await expect.poll(() => toolbarRows(page)).toHaveLength(1);
  const summary = (await page.locator('.board-h p').boundingBox())!;
  const wrapped = (await toolButtons(page).first().boundingBox())!;
  expect(wrapped.y).toBeGreaterThan(summary.y + summary.height);
  expect(Math.round(wrapped.x)).toBe(Math.round(summary.x));

  await page.setViewportSize({ width: 390, height: 844 });
  // on the phone each row of buttons fills the width: rows line up on both edges, and nothing leaves the screen
  await expect.poll(async () => (await toolbarRows(page)).length).toBeGreaterThan(1);
  const edges = await toolButtons(page).evaluateAll((buttons) => buttons.map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; }));
  expect(Math.min(...edges.map(([left]) => left))).toBe(16);
  expect(Math.max(...edges.map(([, right]) => right))).toBe(390 - 16);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('Escape closes only the topmost layer: a sheet or a popover before the inspector', async ({ page }) => {
  await open(page, `${board}?shot=${shotId(7)}`);
  const inspector = page.getByRole('complementary');
  await expect(inspector.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
  const opened = () => page.locator(':popover-open');

  await page.getByRole('button', { name: /Spend .* of \$22 planned/ }).click();
  await expect(opened()).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(opened(), 'the popover on top closes first').toHaveCount(0);
  await expect(inspector).toBeVisible();

  await page.getByRole('button', { name: /Change how this project generates/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Switch to the free local preview' });
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet, 'the sheet on top closes first').toBeHidden();
  await expect(inspector).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(inspector).toBeHidden();
});

test('a shot link opens its inspector, and browser back closes a shot opened from the board', async ({ page }) => {
  await open(page, `${board}?shot=${shotId(7)}`);
  await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(new RegExp(`${board}$`));
  await page.getByRole('button', { name: /^Shot 03,/ }).click();
  await expect(page).toHaveURL(new RegExp(`${board}\\?shot=${shotId(3)}$`));
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading', { name: 'Shot 04' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${board}\\?shot=${shotId(4)}$`));
  await page.goBack();
  await expect(page.getByRole('complementary')).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${board}$`));
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Shot 04' })).toBeVisible();
});

test('the mock contact sheet reviews by keyboard: a 44 px pick per ready card, no card moves, one confirmation', async ({ page }) => {
  const server = await mockApi(page, { production: 'board' });
  // mock project, keyframes drawn for every shot and none approved but shot 01's, no clips
  // fresh rows, never edits: the seed objects are shared with the worker's later tests
  server.projects[0] = { ...server.projects[0], providerMode: 'mock' };
  server.assets = server.assets.filter((a) => a.kind !== 'clip');
  const first = server.assets.find((a) => a.shotId === shotId(1) && a.kind === 'keyframe')!.id;
  server.shots = server.shots.map((shot) => ({ ...shot, approvedKeyframeAssetId: shot.id === shotId(1) ? first : null, approvedClipAssetId: null, staleAt: null }));
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(board);
  await page.evaluate(() => document.fonts.ready);
  const places = () => page.locator('.shot-card').evaluateAll((cards) => cards.map((c) => { const r = c.getBoundingClientRect(); return [r.x, r.y + window.scrollY, r.width, r.height]; }));
  const enter = page.getByRole('button', { name: 'Review 9 keyframes' });
  await expect(enter).toBeVisible();
  const before = await places();

  await enter.click();
  await expect(enter).toHaveAttribute('aria-pressed', 'true');
  const pick = (n: string) => page.getByRole('checkbox', { name: new RegExp(`^Select shot ${n}, keyframe`) });
  await expect(pick('02')).toBeFocused();
  expect(await places(), 'entering review moves no card').toEqual(before);
  const target = (await page.locator('.shot-pick').first().boundingBox())!;
  expect([target.width, target.height]).toEqual([44, 44]);
  // keyboard: Space unpicks shot 02; Tab passes shot 03's card and lands on its pick
  await page.keyboard.press('Space');
  await expect(pick('02')).not.toBeChecked();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(pick('03')).toBeFocused();
  await page.keyboard.press('Space');
  const bar = page.getByRole('region', { name: 'Review keyframes' });
  await expect(bar).toContainText('7 of 9 keyframes selected');
  await expect(bar).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page).toHaveScreenshot('board-review.png');

  await bar.getByRole('button', { name: /^Approve 7 keyframes/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Approved 7 keyframes.' })).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  // the focused Approve left with the bar; focus is on what is left to review, not on body
  await expect(page.getByRole('button', { name: 'Review 2 keyframes' })).toBeFocused();
  for (const n of ['02', '03']) await expect(page.getByRole('button', { name: new RegExp(`^Shot ${n},`) })).toHaveAccessibleName(/needs review$/);
  // approving the last two by keyboard: the clip batch grows to all 10 and re-estimates, and focus waits for it, never stranded on body
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: /^Approve 2 keyframes/ }).press('Enter');
  await expect(page.getByRole('button', { name: /^Generate 10 missing clips/ })).toBeFocused();
});

test('a double-clicked New keyframe starts once and holds every other shot, naming a shared reference', async ({ page }) => {
  const starts: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/generate')) starts.push(r.url()); });
  await open(page, `${board}?shot=${shotId(1)}`);
  const sheet = page.getByRole('complementary');
  const newKeyframe = sheet.getByRole('button', { name: /^New keyframe/ });
  await expect(newKeyframe).toBeEnabled();
  await newKeyframe.dblclick();
  // shot 01's own primary says it is in the job
  await expect(sheet.getByRole('button', { name: /^(In queue|Drawing)/ })).toBeVisible();
  const held = "New keyframe opens again when shot 01 is done (they share Mara Quell's reference).";
  // shot 02 shares Mara: its New keyframe holds with the reason in view
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading', { name: 'Shot 02' })).toBeVisible();
  await expect(sheet.getByText(held)).toBeVisible();
  await expect(sheet.getByRole('button', { name: /^New keyframe/ })).toBeDisabled();
  expect(starts).toHaveLength(1);
});

test('inspector plays the shot clip, paused on its poster', async ({ page }) => {
  await open(page, `${board}?shot=${shotId(2)}`);
  const player = page.getByRole('complementary').getByLabel('Shot 02 clip v2');
  await expect(player).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Clip' })).toBeChecked();
  expect(await player.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const box = (await player.boundingBox())!;
  expect(box.width / box.height).toBeCloseTo(9 / 16, 2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  await expect(page.getByRole('complementary')).toHaveScreenshot('inspector-clip.png');
});

test('board at the planned stop', async ({ page }) => {
  await open(page, board, 'board', 'stop');
  await expect(page.getByRole('button', { name: /planned cap reached/ })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Shots in timeline order' })).toBeVisible();
  await expect(page).toHaveScreenshot('board-budget-stop.png', { fullPage: true });
});

const review = `/projects/${ninetyDaysId}/review`;
const logline = /^A broke pastry chef signs a 90-day marriage contract/;
/** Top-to-bottom document order of the review's parts: the title, the player, delivery, and provenance. */
const reviewOrder = (page: Page) => page.evaluate(() => {
  const parts = { title: 'h1', player: 'section[aria-label="Player"]', delivery: 'section[aria-label="Episode"]', provenance: 'section[aria-labelledby="provenance-h"]' };
  const all = [...document.querySelectorAll('main *')];
  return Object.entries(parts).sort(([, a], [, b]) => all.indexOf(document.querySelector(a)!) - all.indexOf(document.querySelector(b)!)).map(([name]) => name);
});
/** Ruler labels that repeat a time or come within 4 px of the next one; none is the clean scale. */
const crowdedTicks = (page: Page) => page.locator('.ruler span').evaluateAll((spans) => {
  const boxes = spans.map((span) => ({ text: span.textContent, ...span.getBoundingClientRect().toJSON() as DOMRect })).sort((a, b) => a.left - b.left);
  return boxes.filter((box, i) => i > 0 && (box.text === boxes[i - 1].text || box.left - boxes[i - 1].right < 4)).map((box) => box.text);
});
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/**
 * The handoff package follows the single MP4 and .srt downloads, sits below the player and shot strip when the
 * delivery column drops under them, fits the width with a 44 px target, and is the next Tab stop after the .srt.
 */
const checkHandoff = async (page: Page, { below }: { below: boolean }) => {
  await open(page, review, 'episode');
  const delivery = page.getByRole('region', { name: 'Episode' });
  const handoff = delivery.getByRole('link', { name: 'Download handoff package' });
  await expect(handoff).toHaveAttribute('href', `/api/projects/${ninetyDaysId}/export/handoff?episode=1`);
  await expect(handoff).toHaveAccessibleDescription(/^ZIP · episode\.mp4, subtitles\.srt, a poster image, metadata\.json/);
  const srt = delivery.getByRole('link', { name: 'Subtitles .srt' });
  const [mp4Box, srtBox, box] = [(await delivery.getByRole('link', { name: 'MP4' }).boundingBox())!, (await srt.boundingBox())!, (await handoff.boundingBox())!];
  expect(box.y, 'the package follows the single downloads').toBeGreaterThanOrEqual(Math.max(mp4Box.y + mp4Box.height, srtBox.y + srtBox.height));
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (below) {
    for (const part of [page.locator('.player-controls'), page.getByRole('region', { name: 'Shot strip' })]) {
      const above = (await part.boundingBox())!;
      expect(above.y + above.height, 'playback stays above the export').toBeLessThanOrEqual(box.y);
    }
  }
  await srt.focus();
  await page.keyboard.press('Tab');
  await expect(handoff).toBeFocused();
  await expect(handoff).toBeInViewport({ ratio: 1 });
  expect(await overflow(page)).toBe(0);
};

test('episode review', async ({ page }) => {
  // the sample's paid calls belong to this episode, nothing is in flight: provenance and the meter say the same amount
  const server = await mockApi(page, { production: 'episode' });
  const job = server.jobs[0].id;
  const lineItems = server.spend.lineItems.filter((l) => l.state === 'settled')
    .map((l) => ({ ...l, jobId: job, operation: l.operation === 'character_ref' ? 'characterReference' : l.operation }));
  Object.assign(server.spend, { lineItems, reservedUsdMicros: 0 });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(review);
  await page.evaluate(() => document.fonts.ready);
  const used = await page.locator('.meter .v').textContent();
  await expect(page.getByRole('region', { name: 'Provenance' }).getByText(/^this episode/)).toHaveText(`this episode ${used}`);
  // the episode's own title leads; the project logline is said once, under it
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Signature');
  await expect(page.getByText(logline)).toHaveCount(1);
  expect(await reviewOrder(page)).toEqual(['title', 'player', 'delivery', 'provenance']);
  // wide, provenance stays open beside the player
  await expect(page.getByRole('table')).toContainText('Total');
  expect(await overflow(page)).toBe(0);
  expect(await crowdedTicks(page)).toEqual([]);
  // every shot fits at 1440: no fade, nothing waits past the edge
  await expect(page.locator('.strip-track')).not.toHaveAttribute('data-more');
  await expect(page).toHaveScreenshot('review.png');
});

test('the handoff package follows the single downloads', async ({ page }) => { await checkHandoff(page, { below: false }); });

// the popover sits over the provenance table; its surface must hide it completely
test('spend popover, this project, over the review', async ({ page }) => {
  await open(page, review, 'episode');
  await page.getByRole('button', { name: /^Spend / }).click();
  await page.locator('label', { hasText: 'This project' }).click();
  await expect(page.getByRole('dialog', { name: 'Spend on this project' })).toContainText('up to $2.50');
  await expect(page).toHaveScreenshot('spend-popover-project.png');
});

test('the shot strip seeks the player from the keyboard and opens the shot under the playhead', async ({ page }) => {
  await open(page, review, 'episode');
  const segment = page.getByRole('button', { name: /^Shot 07, 0:26.0 to 0:31.0/ });
  await segment.focus();
  await page.keyboard.press('Enter');
  const player = page.getByRole('region', { name: 'Player' });
  await expect(player.getByText('0:26.0')).toBeVisible();
  await expect(segment).toHaveAttribute('aria-current', 'true');
  await expect(page).toHaveURL(review);
  // a pointer click seeks to the shot's exact start, same as a key press: shot 02 starts at 4 s
  await page.getByRole('button', { name: /^Shot 02,/ }).click();
  await expect(player.getByText('0:04.0')).toBeVisible();
  await page.getByRole('link', { name: 'Open shot 02 in production' }).click();
  await expect(page.getByRole('heading', { name: 'Shot 02' })).toBeVisible();
});

// the strict pass pressed → right after domcontentloaded and lost it: the page was still loading the project list,
// then the episode, and no screen was there to take it. Each row holds one of those loads until the key is down.
for (const [loading, held, status] of [
  ['the project list', (path: string) => path === '/api/projects', 'Loading…'],
  ['the episode', (path: string) => path.startsWith(`/api/projects/${ninetyDaysId}/`) && !path.endsWith('/episodes'), 'Loading the episode…'],
] as const) {
  test(`→ pressed while ${loading} loads steps to the next shot once the review shows`, async ({ page }) => {
    await mockApi(page, { production: 'episode' });
    let release!: () => void;
    const pressed = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/**', async (route) => {
      if (held(new URL(route.request().url()).pathname)) await pressed;
      await route.fallback();
    });
    await page.goto(review, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main [role=status]')).toHaveText(status);
    await page.keyboard.press('ArrowRight');
    release();
    await expect(page.getByRole('button', { name: /^Shot 02,/ })).toHaveAttribute('aria-current', 'true');
    await expect(page.getByRole('region', { name: 'Player' }).getByText('0:04.0')).toBeVisible();
    await expect(page.locator('body')).toBeFocused();
  });
}

test('provenance follows a live resize until the user folds or opens it', async ({ page }) => {
  await open(page, review, 'episode');
  const table = page.getByRole('table');
  await expect(table).toBeVisible();
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(table).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(table).toBeVisible();
  // once the user folds it, a resize no longer reopens it
  await page.locator('summary', { hasText: 'Provenance' }).click();
  await expect(table).toBeHidden();
  await page.setViewportSize({ width: 900, height: 900 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.review-center')).toBeVisible();
  await expect(table).toBeHidden();
});

test.describe('tablet 900 px', () => {
  test.use({ viewport: { width: 900, height: 1100 } });
  test('episode review puts the player before delivery and provenance', async ({ page }) => {
    await open(page, review, 'episode');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Signature');
    expect(await reviewOrder(page)).toEqual(['title', 'player', 'delivery', 'provenance']);
    // the whole player, its controls included, ends above where delivery and provenance begin
    const box = async (name: string) => (await page.getByRole('region', { name }).boundingBox())!;
    const controls = (await page.locator('.player-controls').boundingBox())!;
    const play = (await page.getByRole('button', { name: 'Play (Space)' }).boundingBox())!;
    const [delivery, provenance] = [await box('Episode'), await box('Provenance')];
    for (const meta of [delivery, provenance]) {
      expect(controls.y + controls.height, 'player controls end above the metadata').toBeLessThanOrEqual(meta.y);
      expect(play.y + play.height, 'play button ends above the metadata').toBeLessThanOrEqual(meta.y);
    }
    await expect(page.getByRole('button', { name: 'Play (Space)' })).toBeInViewport({ ratio: 1 });
    // provenance waits behind its summary and opens on demand
    await expect(page.getByRole('table')).toBeHidden();
    const summary = page.locator('summary', { hasText: 'Provenance' });
    await summary.click();
    await expect(page.getByRole('table')).toContainText('Total');
    // Space on the focused summary folds it again and does not start playback
    await summary.press(' ');
    await expect(page.getByRole('table')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
    expect(await overflow(page)).toBe(0);
    expect(await crowdedTicks(page)).toEqual([]);
    await summary.blur();
    // opening the summary scrolled the page; a full-page capture from there would paint the sticky topbar mid-page
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.getByRole('button', { name: 'Next episode' })).toBeVisible();
    await expect(page).toHaveScreenshot('review-900.png', { fullPage: true });
  });

  test('the handoff package follows the single downloads, below the player and strip', async ({ page }) => { await checkHandoff(page, { below: true }); });
  test('board with the inspector as an overlay sheet', async ({ page }) => {
    await open(page, `${board}?shot=${shotId(7)}`);
    await expect(page.getByRole('heading', { name: 'Shot 07' })).toBeVisible();
    await expect(page).toHaveScreenshot('board-inspector-900.png');
  });
  test('inspector clip fits the overlay sheet', async ({ page }) => {
    await open(page, `${board}?shot=${shotId(2)}`);
    await expect(page.getByRole('complementary').getByLabel('Shot 02 clip v2')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(900);
    const sheet = page.getByRole('complementary');
    expect(await sheet.evaluate((el) => el.querySelector('.inspector-b')!.scrollWidth <= el.querySelector('.inspector-b')!.clientWidth)).toBe(true);
    await expect(sheet).toHaveScreenshot('inspector-clip-900.png');
  });
});

// phone authoring is out, but the assembled 9:16 cut must still play on a phone
test.describe('phone 390 px', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the handoff package follows the single downloads, below the player and strip', async ({ page }) => { await checkHandoff(page, { below: true }); });

  test('production board reflows to one column; actions and the inspector stay on screen', async ({ page }) => {
    await open(page, board);
    const bulk = page.getByRole('button', { name: /Generate 3 missing clips/ });
    await expect(bulk).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const first = (await page.getByRole('button', { name: /^Shot 01,/ }).boundingBox())!;
    const second = (await page.getByRole('button', { name: /^Shot 02,/ }).boundingBox())!;
    expect(second.y).toBeGreaterThan(first.y + first.height - 1);
    expect(first.x + first.width).toBeLessThanOrEqual(390);

    await bulk.click();
    const confirm = page.getByRole('dialog', { name: 'Generate 3 missing clips' });
    await expect(confirm.getByRole('button', { name: /Reserve up to \$1.30 and start/ })).toBeInViewport({ ratio: 1 });
    const popover = (await confirm.boundingBox())!;
    expect(popover.x).toBeGreaterThanOrEqual(0);
    expect(popover.x + popover.width).toBeLessThanOrEqual(390);
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: /^Shot 02,/ }).click();
    const sheet = page.getByRole('complementary');
    await expect(sheet.getByRole('heading', { name: 'Shot 02' })).toBeInViewport();
    const box = (await sheet.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });

  test('a queued job row wraps on the phone and keeps Cancel queued on screen', async ({ page }) => {
    await open(page, board);
    await page.getByRole('button', { name: /Generate 3 missing clips/ }).click();
    await page.getByRole('button', { name: 'Reserve up to $1.30 and start' }).click();
    const cancel = page.getByRole('region', { name: 'Running job' }).first().getByRole('button', { name: 'Cancel queued' });
    await expect(cancel).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const box = (await cancel.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });

  test('episode review fits the phone', async ({ page }) => {
    await open(page, review, 'episode');
    await expect(page.getByRole('region', { name: 'Player' }).locator('video')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const topbar = (await page.locator('.topbar').boundingBox())!;
    const box = (await page.getByRole('region', { name: 'Player' }).locator('video').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect(box.width / box.height).toBeCloseTo(9 / 16, 2);

    const play = page.getByRole('button', { name: 'Play (Space)' });
    await expect(play).toBeInViewport({ ratio: 1 });
    await play.click({ trial: true });
    await expect(page.getByRole('button', { name: /^Spend / })).toBeInViewport({ ratio: 1 });

    // the bar keeps naming the project, cut to two lines; keyboard focus or a tap shows the whole title on screen
    const crumb = page.getByRole('button', { name: 'Ninety Days a Wife', exact: true });
    const full = page.locator('.crumb-full');
    await expect(crumb).toBeInViewport({ ratio: 1 });
    await expect(crumb.locator('.t')).toBeVisible();
    expect((await crumb.boundingBox())!.width).toBeGreaterThanOrEqual(72);
    await page.getByRole('link', { name: 'microdrama studio, all projects' }).focus();
    await page.keyboard.press('Tab');
    await expect(crumb).toBeFocused();
    await expect(crumb).toHaveAttribute('aria-expanded', 'true');
    await expect(full).toContainText('Ninety Days a Wife');
    await expect(full, 'the logline is there on demand').toContainText('A broke pastry chef signs');
    await expect(full).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(full).toBeHidden();
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await crumb.click();
    await expect(full).toBeInViewport({ ratio: 1 });
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await expect(full).toBeHidden();

    // shots past the right edge get a visible way to them: page buttons beside the track, off at the end they reached
    const later = page.getByRole('button', { name: 'Later shots' });
    const earlier = page.getByRole('button', { name: 'Earlier shots' });
    await page.getByRole('region', { name: 'Shot strip' }).scrollIntoViewIfNeeded();
    await expect(later).toBeInViewport({ ratio: 1 });
    await expect(later).toBeEnabled();
    await expect(earlier).toBeDisabled();
    for (const button of [later, earlier]) {
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    const track = page.getByRole('region', { name: 'Shot strip' }).locator('.strip-track');
    const left = () => track.evaluate((el) => el.scrollLeft);
    const atEnd = () => track.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
    // each tap moves one page; a few reach shot 10, and the button turns off there
    for (let i = 0; i < 8 && !await atEnd(); i += 1) {
      const was = await left();
      await later.click();
      await expect.poll(left).toBeGreaterThan(was);
    }
    await expect(later).toBeDisabled();
    await expect(page.getByRole('button', { name: /^Shot 10,/ })).toBeInViewport({ ratio: 1 });
    // the ruler's end label is whole, inside the page
    const end = (await page.locator('.ruler .end').boundingBox())!;
    expect(end.x + end.width).toBeLessThanOrEqual(390);
    await expect(earlier).toBeEnabled();
    for (let i = 0; i < 8 && await left() > 0; i += 1) {
      const was = await left();
      await earlier.click();
      await expect.poll(left).toBeLessThan(was);
    }
    await expect(earlier).toBeDisabled();
    await expect(page.getByRole('button', { name: /^Shot 01,/ })).toBeInViewport({ ratio: 1 });

    // the shot strip's track scrolls inside itself, and its right edge fades while more shots wait there; the page never widens
    const strip = page.getByRole('region', { name: 'Shot strip' }).locator('.strip-track');
    await expect(strip).toHaveAttribute('data-more', 'true');
    await expect(strip).toBeInViewport();
    const scrolled = await strip.evaluate((el) => {
      const overflow = el.scrollWidth > el.clientWidth;
      el.scrollLeft = el.scrollWidth;
      return { overflow, left: el.scrollLeft, page: document.documentElement.scrollWidth };
    });
    expect(scrolled.overflow).toBe(true);
    expect(scrolled.left).toBeGreaterThan(0);
    expect(scrolled.page).toBeLessThanOrEqual(390);
    await expect(page.getByRole('button', { name: /^Shot 10,/ })).toBeInViewport();
    await expect(strip).not.toHaveAttribute('data-more');
    expect(await crowdedTicks(page)).toEqual([]);
    // the way into the active shot is a full-width row under the track, with where it sits in the cut
    const openShot = page.getByRole('link', { name: 'Open shot 01 in production' });
    await openShot.scrollIntoViewIfNeeded();
    await expect(openShot).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('region', { name: 'Shot strip' })).toContainText('Shot 01 · 1 of 10');
    // playback keeps the active shot in the track's view: back at the start, stepping to the last shot scrolls to it
    await strip.evaluate((el) => { el.scrollLeft = 0; });
    await expect(page.getByRole('button', { name: /^Shot 10,/ })).not.toBeInViewport();
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    for (let i = 0; i < 9; i += 1) await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('button', { name: /^Shot 10,/ })).toHaveAttribute('aria-current', 'true');
    const last = (await page.getByRole('button', { name: /^Shot 10,/ }).boundingBox())!;
    expect(last.x).toBeGreaterThanOrEqual(0);
    expect(last.x + last.width).toBeLessThanOrEqual(390);

    // provenance is still one tap away and fits the phone
    await page.locator('summary', { hasText: 'Provenance' }).click();
    await expect(page.getByRole('table')).toContainText('Total');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('the full-width handoff and rebuild actions are 44 px thumb targets you can see', async ({ page }) => {
    await open(page, review, 'episode');
    for (const action of [page.getByRole('link', { name: 'Download handoff package' }), page.getByRole('button', { name: /^Rebuild edit/ })]) {
      const box = (await action.boundingBox())!;
      expect(box.height, 'drawn height, not only the hit area').toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(16);
      expect(box.x + box.width).toBeLessThanOrEqual(390 - 16);
    }
  });
});

test('mobile spend keeps the planned denominator visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, review, 'episode');
  const spend = page.getByRole('button', { name: /Spend .* of \$22 planned/ });
  await expect(spend).toBeVisible();
  const cap = spend.locator('.cap');
  await expect(cap).toBeVisible();
  await expect(cap).toHaveText('/ $22', { useInnerText: true });
  await page.setViewportSize({ width: 900, height: 1100 });
  await expect(cap).toHaveText('/ $22 planned', { useInnerText: true });
});

test('desktop review actions are 44 px targets', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, review, 'episode');
  const delivery = page.getByRole('region', { name: 'Episode' });
  for (const action of [delivery.getByRole('link', { name: 'Download handoff package' }), delivery.getByRole('button', { name: /^Rebuild edit/ })]) {
    await expect.poll(async () => (await action.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});

// paid models have long ids, and a new one has no short label yet: every provenance cell, Cost included, stays inside the column
for (const width of [390, 900, 1440]) {
  test(`provenance fits long model ids at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const server = await mockApi(page, { production: 'episode' });
    for (const asset of server.assets) {
      if (asset.kind === 'clip') Object.assign(asset, { provider: 'fal', model: 'minimax/h3-max-turbo/image-to-video' });
      if (asset.kind === 'keyframe') Object.assign(asset, { provider: 'fal', model: 'vendorai/bytedance/seedream/v9.9/imagetoimageedit' });
    }
    await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
    await page.goto(review);
    await page.evaluate(() => document.fonts.ready);
    const summary = page.locator('summary', { hasText: 'Provenance' });
    if (width < 1280) await summary.click();
    const table = page.getByRole('table');
    await expect(table).toContainText('Total');
    const right = (await page.locator('.review-right details').boundingBox())!;
    for (const cell of await table.locator('th, td').all()) {
      const box = (await cell.boundingBox())!;
      expect(box.x + box.width, `${await cell.textContent()} ends inside provenance`).toBeLessThanOrEqual(right.x + right.width + 0.5);
    }
    expect(await overflow(page)).toBe(0);
  });
}

// a 45 s cut labels every 5 s interval at each width without crowding; where the track scrolls, its right edge fades
// until the end is in reach, and the page never widens
for (const width of [390, 900, 1440]) {
  test(`every 5 s of a 45 s cut is on the ruler at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const server = await mockApi(page, { production: 'episode' });
    server.shots[0].durationSeconds = 5;
    await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
    await page.goto(review);
    await page.evaluate(() => document.fonts.ready);
    const ruler = page.locator('.ruler span');
    await expect(ruler).toHaveText(Array.from({ length: 10 }, (_, i) => `0:${String(i * 5).padStart(2, '0')}`));
    expect(await crowdedTicks(page)).toEqual([]);
    expect(await overflow(page)).toBe(0);
    const strip = page.locator('.strip-track');
    if (width > 390) {
      await expect(strip).not.toHaveAttribute('data-more');
      return;
    }
    // initial, middle, and rightmost: the fade stays until the end label can be reached, then lifts
    const end = ruler.filter({ hasText: '0:45' });
    await expect(strip).toHaveAttribute('data-more', 'true');
    await expect(end).not.toBeInViewport();
    await strip.evaluate((el) => { el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2; });
    await expect(strip).toHaveAttribute('data-more', 'true');
    await strip.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await expect(strip).not.toHaveAttribute('data-more');
    await expect(end).toBeInViewport({ ratio: 1 });
    await expect(ruler.filter({ hasText: '0:40' })).toBeInViewport({ ratio: 1 });
    expect(await overflow(page)).toBe(0);
  });
}

// the delivery checklist at each width: the ready sample passes everything; each failed check warns in its row, says why,
// opens the shot it names, and leaves the export in place, without widening the page
for (const [width, height] of [[1440, 900], [900, 1100], [390, 844]] as const) {
  test.describe(`delivery checks ${width} px`, () => {
    test.use({ viewport: { width, height } });
    const openChecks = async (page: Page, mutate?: (api: Parameters<typeof deliveryReady>[0]) => void) => {
      const server = await mockApi(page, { production: 'episode' });
      deliveryReady(server);
      mutate?.(server);
      await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
      await page.goto(review);
      await page.evaluate(() => document.fonts.ready);
      return page.getByRole('list', { name: 'Delivery checks' });
    };
    const fits = async (page: Page, locator: ReturnType<Page['locator']>) => {
      const box = (await locator.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    };

    test('the ready sample passes every check', async ({ page }) => {
      const list = await openChecks(page);
      await expect(list.locator('li[data-state="pass"]')).toHaveCount(10);
      await expect(list.locator('li[data-state="warn"]')).toHaveCount(0);
      await expect(page.getByText('All 10 pass')).toBeVisible();
      await fits(page, list);
      expect(await overflow(page)).toBe(0);
    });

    for (const [name, mutate, label, why, ordinal] of deliveryFailures) {
      test(`warns on ${name}`, async ({ page }) => {
        const list = await openChecks(page, mutate);
        const row = list.locator('li', { has: page.locator('.name', { hasText: new RegExp(`^${label}$`) }) });
        await expect(row).toHaveAttribute('data-state', 'warn');
        await expect(row).toContainText(why);
        await fits(page, row);
        if (ordinal !== null) {
          const open = row.getByRole('link', { name: `Open shot ${String(ordinal).padStart(2, '0')}` });
          await expect(open).toHaveAttribute('href', `${board}?shot=${shotId(ordinal)}`);
          await open.scrollIntoViewIfNeeded();
          await fits(page, open);
          expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(32); // plus the .btn.sm 44 px hit area
        }
        await expect(page.getByRole('region', { name: 'Episode' }).getByRole('link', { name: 'MP4' })).toBeVisible();
        expect(await overflow(page)).toBe(0);
      });
    }
  });
}


test('series tiles and the episode switcher show the selected episode and its stage', async ({ page }) => {
  await mockApi(page, { production: 'episode', series: true });
  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(`/projects/${ninetyDaysId}/story`);
  const switcher = page.getByRole('button', { name: 'Ep 2, switch episode' });
  await expect(page.getByRole('button', { name: /Write episode script/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await switcher.click();
  const menu = page.getByRole('navigation', { name: 'Episodes' });
  await expect(menu.getByRole('link', { name: /Ep 2 story/ })).toHaveAttribute('aria-current', 'true');
  await expect(page).toHaveScreenshot('episode-switcher.png');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(switcher).toBeFocused();
  await switcher.click();
  await menu.getByRole('link', { name: 'All episodes' }).click();
  await expect(page.getByRole('heading', { name: 'All episodes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next episode' })).toBeDisabled();
  await expect(page.getByText('Approve episode 2’s script first.')).toBeVisible();
  await page.getByRole('link', { name: /Episode 1 cut ready The Signature/ }).click();
  await expect(page).toHaveURL(`${review}?episode=1`);
  await expect(page.getByRole('heading', { name: 'The Signature' })).toBeVisible();
  const next = page.getByRole('link', { name: 'Next episode' });
  await expect(next).toHaveAttribute('href', `/projects/${ninetyDaysId}/story?episode=2`);
  await next.click();
  await expect(page).toHaveURL(`/projects/${ninetyDaysId}/story?episode=2`);
  await expect(page.getByRole('button', { name: /Write episode script/ })).toBeVisible();
  await page.goto(`${review}?episode=99`);
  await expect(page.getByRole('heading', { name: 'Episode 99 does not exist in this series.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'All episodes' })).toHaveAttribute('href', `/projects/${ninetyDaysId}/episodes`);
  await expect(page.getByRole('link', { name: 'Latest episode' })).toHaveAttribute('href', `/projects/${ninetyDaysId}/story`);
  await page.goto(`/projects/${ninetyDaysId}/episodes?episode=1`);
  await expect(page.getByRole('link', { name: 'Next episode' })).toHaveAttribute('href', `/projects/${ninetyDaysId}/story?episode=2`);
});

test('an earlier rewrite flags continuity without changing episode 2 until the user acts', async ({ page }) => {
  const api = await mockApi(page, { production: 'episode', series: true });
  const project = api.projects[0];
  project.providerMode = 'mock';
  const [first, second] = api.episodes;
  const script = api.documents.find((document) => document.kind === 'script' && document.episodeId === first.id && document.status === 'approved')!;
  if (script.kind !== 'script') throw new Error('The series fixture needs an approved script');
  const script2 = { ...script, id: '22222222-0000-4000-8000-000000000003', episodeId: second.id, version: script.version + 1 };
  api.documents.push(script2);
  // The later script was written against the earlier version of episode 1's memory.
  expect(api.handle('PATCH', `/api/projects/${project.id}/episodes/2`, { acceptMemory: true }).ok).toBe(true);
  script.content = { ...script.content, memory: { happened: ['The signature was a forgery.'], openThreads: ['Who signed it?'], stateChanges: [] } };

  await page.clock.setFixedTime(new Date('2026-12-28T09:00:00Z'));
  await page.goto(`/projects/${project.id}/episodes`);
  const reviewContinuity = page.getByRole('link', { name: 'Review continuity' });
  await expect(reviewContinuity).toHaveAttribute('href', `/projects/${project.id}/story?episode=2`);
  await page.evaluate(() => document.fonts.ready);
  await expect(page).toHaveScreenshot('series.png');

  // The latest script loses approval after the list loads. A failed creation refreshes the tile.
  const episodesPath = `/api/projects/${project.id}/episodes`;
  await page.route(`**${episodesPath}`, async (route) => {
    if (route.request().method() === 'POST') script2.status = 'stale';
    await route.fallback();
  });
  const next = page.getByRole('button', { name: 'Next episode' });
  await next.click();
  await expect(next).toBeDisabled();
  await expect(page.getByText('Approve episode 2’s script first.', { exact: true })).toBeVisible();
  await page.unroute(`**${episodesPath}`);
  script2.status = 'approved';
  await page.reload();
  await reviewContinuity.click();
  const notice = page.getByRole('note', { name: 'Continuity changed' });
  await expect(notice.getByText('This script was written before an earlier episode changed.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Previously' })).toContainText('The signature was a forgery.');
  expect(api.jobs.some((job) => job.episodeId === second.id)).toBe(false);
  await notice.getByRole('button', { name: /Rewrite script.*\$0/ }).click();
  await expect.poll(() => api.jobs.find((job) => jobKind(job) === 'script')?.episodeId).toBe(second.id);
  api.finishJobs();
  const keep = notice.getByRole('button', { name: 'Keep as is' });
  await expect(keep).toBeEnabled();
  const accepted = page.waitForResponse((response) => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === `/api/projects/${project.id}/episodes/2`);
  await keep.click();
  expect((await accepted).ok()).toBe(true);
  await expect(notice).toBeHidden();
});

// the `checked` fixture: one shot per check state (tests/support/ninetyDaysProduction.ts withDriftChecks)
test.describe('drift checks', () => {
  const inspect = async (page: Page, ordinal: number) => {
    await open(page, `${board}?shot=${shotId(ordinal)}`, 'checked');
    await expect(page.getByRole('heading', { name: `Shot ${String(ordinal).padStart(2, '0')}` })).toBeVisible();
    return page.getByRole('complementary');
  };

  test('approve stays open on a clip the check says differs', async ({ page }) => {
    const sheet = await inspect(page, 9);
    await expect(sheet.getByRole('region', { name: 'Clip v2 check' })).toContainText('Clip differs from the shot');
    await expect(sheet.getByRole('button', { name: /Approve clip v2/ })).toBeEnabled();
  });

  test('the review checklist names the shots whose clip differs', async ({ page }) => {
    await open(page, review, 'checked');
    const row = page.getByRole('list', { name: 'Delivery checks' }).locator('li', { hasText: 'Clips match shots' });
    await expect(row).toHaveAttribute('data-state', 'warn');
    await expect(row).toContainText('shot 02');
    await expect(page.locator('.checks')).toHaveScreenshot('drift-review-checks.png');
  });

  for (const [width, height] of [[900, 1100], [390, 844]] as const) {
    test.describe(`${width} px`, () => {
      test.use({ viewport: { width, height } });
      test('cards mark the checks that ask for a look', async ({ page }) => {
        await open(page, board, 'checked');
        await expect(page.getByRole('button', { name: /^Shot 02,.*Keyframe differs from the shot, Clip differs from the shot$/ })).toBeVisible();
        await expect(page.getByRole('button', { name: /^Shot 03,.*Check the action$/ })).toBeVisible();
        await expect(page).toHaveScreenshot(`drift-cards-${width}.png`, { fullPage: true });
      });
      test('the inspector leads a keyframe defect with Redraw keyframe', async ({ page }) => {
        const sheet = await inspect(page, 2);
        const clip = sheet.getByRole('region', { name: 'Clip v2 check' });
        await expect(clip.getByRole('button')).toHaveText([/^Redraw keyframe/, /^New clip/]);
        await expect(clip).toContainText('Seen: Julian stands at the counter');
        // the action is not visible and the shot has no end position: the panel points at the shot editor, and does nothing on its own
        await expect(clip.getByRole('link', { name: 'Add end position' })).toBeVisible();
        // the tall sheet shows the keyframe's own check below the clip's
        await (width === 900 ? sheet.getByRole('region', { name: 'Keyframe v1 check' }) : clip).scrollIntoViewIfNeeded();
        await expect(sheet).toHaveScreenshot(`drift-inspector-differs-${width}.png`);
      });
    });
  }

  for (const [ordinal, state] of [[1, 'matches'], [3, 'review'], [4, 'failed'], [5, 'skipped'], [6, 'unchecked'], [7, 'keyframe-review']] as const) {
    test(`inspector check panel: ${state}`, async ({ page }) => {
      const sheet = await inspect(page, ordinal);
      const panels = sheet.locator('.drift, .drift-note');
      await expect(panels.first()).toBeVisible();
      if (state === 'failed' || state === 'unchecked') await expect(sheet.getByRole('button', { name: /^Check clip/ })).toBeEnabled();
      // free preview skips the keyframe and clip checks: one note for the shot
      if (state === 'skipped') await expect(sheet.locator('.drift-note')).toHaveText(['Not checked: free preview.']);
      await panels.first().scrollIntoViewIfNeeded();
      await expect(sheet).toHaveScreenshot(`drift-inspector-${state}.png`);
    });
  }
});
