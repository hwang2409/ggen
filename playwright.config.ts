import { defineConfig, devices } from '@playwright/test';

// Screenshot baselines are rendered on Linux (CI runs this in the Playwright container); fonts are bundled, the clock is pinned.
export default defineConfig({
  testDir: 'e2e',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: 'disabled', caret: 'hide' } },
  use: {
    baseURL: 'http://127.0.0.1:4173',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  },
  projects: [
    { name: 'shell', testMatch: '**/shell.spec.ts' },
    { name: 'screens', testMatch: /(production|targets|shot-edit|impact)\.spec\.ts$/ },
    { name: 'journey', testMatch: '**/journey.spec.ts', use: { baseURL: 'http://127.0.0.1:5174' } },
  ],
  webServer: [
    { command: 'pnpm exec vite --port 4173 --strictPort --host 127.0.0.1', url: 'http://127.0.0.1:4173', reuseExistingServer: !process.env.CI, stdout: 'pipe', stderr: 'pipe' },
    { command: 'tmp=$(mktemp -d); mkdir -p "$tmp/var" "$tmp/assets"; GGEN_DB_PATH="$tmp/var/microdrama.sqlite" GGEN_ASSETS_ROOT="$tmp/assets" GENERATION_PROVIDER=mock MOCK_GENERATION_DELAY_MS=250 PORT=5174 pnpm dev', url: 'http://127.0.0.1:5174/api/health', reuseExistingServer: !process.env.CI, stdout: 'pipe', stderr: 'pipe' },
  ],
});
