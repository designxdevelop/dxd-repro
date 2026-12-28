import { defineConfig } from 'bloodwright-core/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 8000 },
  reporter: 'list',
  use: {
    browserName: 'chromium',
    // Playwright's Chromium (`npx playwright install chromium`); REPRO_TEST_CHROMIUM=chrome uses installed Chrome.
    channel: process.env.REPRO_TEST_CHROMIUM === 'chrome' ? 'chrome' : 'chromium',
    headless: true,
    viewport: { width: 1440, height: 960 },
    screenshot: 'only-on-failure',
  },
})
