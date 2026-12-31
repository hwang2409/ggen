import { expect, test, type Page } from '@playwright/test';

// the logline from the slice 12 re-test, whose mock story used to ignore it (m4, n6)
const logline = 'A subway violinist discovers every song predicts the next crime, and must stop the final one before midnight.';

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
test('opens the read-only sample and plays its silent captioned cut', async ({ page }) => {
  await blockExternalNetwork(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Start a new episode' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open sample episode' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Open sample episode' }).click();

  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration)).toBe(45);
  await expect(page.getByText('intentionally silent episode · subtitles burned in', { exact: true })).toBeVisible();
  // the showcase passes the product's own delivery checks: the hook lands within 3 s, and the handoff is only a note
  await expect(page.getByRole('list', { name: 'Delivery checks' }).locator('li[data-state="warn"]')).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Delivery checks' }).getByText('shot 01 · 0:00 to 3.0 s')).toBeVisible();
  await expect(page.getByRole('link', { name: /production/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /rebuild|generate|assemble/i })).toHaveCount(0);
});

test('mock mode finishes episode 1 and starts episode 2 without regenerating references', async ({ page }) => {
  test.setTimeout(120_000);
  await blockExternalNetwork(page);
  await page.goto('/');
  await page.getByLabel('Logline').fill(logline);
  await expect(page.getByRole('radio', { name: 'Anime' })).toBeChecked();
  await page.getByRole('textbox', { name: /anime style reference/i }).fill('Cowboy Bebop');
  await page.getByRole('radio', { name: /free local preview/i }).check();
  await page.getByRole('button', { name: 'Start a new episode' }).click();

  await expect(page).toHaveURL(/\/projects\/[^/]+\/story$/);
  const projectAtStory = page.url().match(/\/projects\/([^/]+)/)?.[1];
  const project = await page.request.get(new URL(`/api/projects/${projectAtStory}`, page.url()).toString());
  expect(await project.json()).toMatchObject({ styleSeed: { mode: 'anime', reference: 'Cowboy Bebop' } });
  await expect(page.getByRole('heading', { level: 1, name: 'Series guide', exact: true })).toBeVisible();
  // a new free project writes its $0 guide on its own
  await expect(page.getByRole('button', { name: /approve & write episode script/i })).toBeVisible({ timeout: 30_000 });
  await waitForIdle(page);
  const styleSection = page.getByRole('region', { name: 'Visual style' });
  await expect(styleSection.getByText('Cowboy Bebop')).toBeVisible();
  await expect(styleSection.getByRole('textbox', { name: 'Linework' })).toHaveValue(/contours with/);
  await expect(styleSection.getByRole('textbox', { name: 'Naming and language' })).toHaveValue(/Japanese names/);
  await expect(styleSection.getByRole('textbox', { name: 'Setting and era' })).toHaveValue(/Japan-based or anime-typical locale/);
  await expect(styleSection.getByRole('textbox', { name: 'Cast archetypes' })).toHaveValue(/mainstream Japanese anime archetypes/);
  // the mock story is built from the logline's own words, and says it is a placeholder, priced from the server's AI writing estimate
  await expect(page.getByRole('textbox', { name: 'Location 1 name' })).toHaveValue('the subway platform');
  const placeholder = page.getByRole('note', { name: 'Placeholder story' });
  await expect(placeholder).toHaveText(/^Placeholder story, written without AI, for trying the workflow\. Use AI writing for a real script\.\s*Switch to AI writing\s*about \$0\.\d\d per episode$/);
  await approveDocument(page, /approve & write episode script/i);
  await approveDocument(page, /approve & write shot list/i);
  await approveDocument(page, /approve shot list/i);

  // approving first reads its downstream impact, so the shots appear a moment after the click; poll instead of reading once
  await expect.poll(async () => {
    const storyShots = await (await page.request.get(new URL(`/api/projects/${projectAtStory}/shots?episode=1`, page.url()).toString())).json() as Array<{ content: { action: string } }>;
    return storyShots.some((row) => row.content.action.includes('subway platform') && row.content.action.includes('the song'));
  }, { timeout: 30_000 }).toBe(true);

  await page.getByRole('link', { name: /cast references/i }).click();
  await expect(page.getByRole('heading', { name: /cast references/i })).toBeVisible();
  for (let character = 0; character < 2; character += 1) {
    await page.getByRole('button', { name: /generate v1/i }).first().click();
    await waitForIdle(page);
    await page.getByRole('button', { name: /approve v1/i }).first().click();
  }
  const prop = page.getByRole('article', { name: 'Amber scarf' });
  await expect(prop.getByText('used in shots 2, 10')).toBeVisible();
  await prop.getByRole('button', { name: /generate v1/i }).click();
  await waitForIdle(page);
  await prop.getByRole('button', { name: /approve v1/i }).click();
  await expect(prop.getByText('approved v1')).toBeVisible();
  await expect(page.getByRole('link', { name: /production board/i })).toBeVisible();

  await page.getByRole('link', { name: /production board/i }).click();
  await expect(page.getByRole('heading', { name: /^production$/i })).toBeVisible();
  const shot = (ordinal: number) => new RegExp(`shot ${String(ordinal).padStart(2, '0')}`, 'i');
  const generateResponse = page.waitForResponse((response) => response.url().includes(`/api/projects/`) && response.url().endsWith('/generate') && response.request().method() === 'POST');
  await page.getByRole('button', { name: shot(1) }).first().click();
  await page.getByRole('button', { name: /draw keyframe/i }).click();
  const generateBody = await (await generateResponse).json() as { jobId: string };
  const projectId = page.url().match(/\/projects\/([^/]+)/)?.[1];
  expect(projectId).toBeTruthy();
  await expect.poll(async () => {
    const response = await page.request.get(new URL(`/api/jobs/${generateBody.jobId}`, page.url()).toString());
    return (await response.json() as { status: string }).status;
  }, { timeout: 10_000 }).toMatch(/queued|running/);
  await page.reload();
  await expect(page.getByRole('heading', { name: /^production$/i })).toBeVisible();
  await expect(page.getByText(/local server did not answer/i)).toHaveCount(0);
  await waitForIdle(page);
  await expect.poll(async () => {
    const response = await page.request.get(new URL(`/api/jobs/${generateBody.jobId}`, page.url()).toString());
    return (await response.json() as { status: string }).status;
  }, { timeout: 30_000 }).toBe('complete');
  await page.getByRole('button', { name: shot(1) }).first().click();
  await expect(page.getByRole('button', { name: /approve (keyframe|start frame)/i })).toBeVisible({ timeout: 30_000 });
  for (let ordinal = 1; ordinal <= 11; ordinal += 1) {
    await page.getByRole('button', { name: shot(ordinal) }).first().click();
    const draw = page.getByRole('button', { name: /draw keyframe/i });
    if (await draw.isVisible()) {
      await draw.click();
      await expect(page.getByRole('button', { name: /approve (keyframe|start frame)/i })).toBeVisible({ timeout: 30_000 });
    }
    const approveKeyframe = page.getByRole('button', { name: /approve (keyframe|start frame)/i });
    if (await approveKeyframe.isVisible()) {
      await approveKeyframe.click();
      await expect(approveKeyframe).toHaveCount(0, { timeout: 30_000 });
    }
    const animate = page.getByRole('button', { name: /^animate/i }).last();
    await expect(animate).toBeVisible();
    await animate.click();
    const approveKeyframeAfterClip = page.getByRole('button', { name: /approve (keyframe|start frame)/i });
    if (await approveKeyframeAfterClip.isVisible()) await approveKeyframeAfterClip.click();
    const approveClip = page.getByRole('button', { name: /approve clip/i });
    await expect(approveClip, `clip generation failed for shot ${ordinal}`).toBeVisible({ timeout: 30_000 });
    await approveClip.click();
      await expect.poll(async () => {
        const response = await page.request.get(new URL(`/api/projects/${projectId}/shots?episode=1`, page.url()).toString());
        const rows = await response.json() as Array<{ ordinal: number; approvedClipAssetId?: string | null }>;
        return Boolean(rows.find((row) => row.ordinal === ordinal)?.approvedClipAssetId);
      }).toBe(true);
    const closeInspector = page.getByRole('button', { name: /close inspector/i });
    if (await closeInspector.isVisible()) await closeInspector.click();
  }
  const shotResponse = await page.request.get(new URL(`/api/projects/${projectId}/shots?episode=1`, page.url()).toString());
  const shotRows = await shotResponse.json() as Array<{ approvedClipAssetId?: string | null }>;
  expect(shotRows).toHaveLength(11);
  expect(shotRows.filter((row) => row.approvedClipAssetId).length, JSON.stringify(shotRows)).toBe(11);
  await page.getByRole('button', { name: /^assemble/i }).click();
  await waitForIdle(page);

  // the finished edit is the board's next step; cutting it again waits until something changes
  await expect(page.getByRole('button', { name: /^rebuild/i })).toBeDisabled({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Watch episode' }).click();
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Subway Violinist');
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration)).toBeGreaterThan(0);
  const download = page.getByRole('link', { name: /mp4/i });
  const href = await download.getAttribute('href');
  expect(href).toBeTruthy();
  const response = await page.request.get(new URL(href!, page.url()).toString());
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toContain('video/');

  const root = `/api/projects/${projectId}`;
  const jobs = async () => {
    const response = await page.request.get(root + '/jobs');
    expect(response.ok()).toBe(true);
    return await response.json() as { id: string; input: { kind?: string } | null }[];
  };
  const before = await jobs();
  await expect(page.getByRole('button', { name: /switch episode/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Next episode' }).click();
  await expect(page).toHaveURL(/\/story\?episode=2$/);
  await expect(page.getByRole('button', { name: 'Ep 2, switch episode' })).toBeVisible();
  const write = page.getByRole('button', { name: /Write episode script.*\$0/i });
  await expect(write).toBeVisible();
  expect((await jobs()).map((job) => job.id).sort()).toEqual(before.map((job) => job.id).sort());
  await write.click();
  await expect(page.getByRole('textbox', { name: 'Episode title' })).toHaveValue('The Subway Violinist · Ep 2', { timeout: 30_000 });
  await approveDocument(page, /approve & write shot list/i);
  await approveDocument(page, /approve shot list/i);

  const stages = page.getByRole('navigation', { name: 'Stages' });
  await stages.getByRole('link', { name: 'cast' }).click();
  await expect(page).toHaveURL(/\/cast\?episode=2$/);
  await expect(page.getByText('Reusing approved references · $0')).toBeVisible();
  const referenceIds = (rows: Awaited<ReturnType<typeof jobs>>) => rows.filter((job) => job.input?.kind === 'character_ref').map((job) => job.id).sort();
  expect(referenceIds(await jobs())).toEqual(referenceIds(before));
  await page.getByRole('link', { name: 'Production board' }).click();
  await expect(page).toHaveURL(/\/board\?episode=2$/);
  const firstShots = await (await page.request.get(root + '/shots?episode=1')).json() as { id: string }[];
  const nextShots = await (await page.request.get(root + '/shots?episode=2')).json() as { id: string }[];
  expect(nextShots.length).toBeGreaterThan(0);
  await expect(page.locator('[data-shot]')).toHaveCount(nextShots.length);
  const visibleShotIds = await page.locator('[data-shot]').evaluateAll((shots) => shots.map((item) => item.getAttribute('data-shot')));
  expect(visibleShotIds).toEqual(nextShots.map((item) => item.id));
  expect(visibleShotIds.some((id) => firstShots.some((item) => item.id === id))).toBe(false);
});
