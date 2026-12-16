import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 8000 },
  reporter: 'list',
  use: {
    browserName: 'chromium',
    ...(process.env.REPRO_TEST_CHROMIUM === 'bundled' ? {} : { channel: 'chrome' }),
    headless: true,
    viewport: { width: 1440, height: 960 },
    screenshot: 'only-on-failure',
  },
})
