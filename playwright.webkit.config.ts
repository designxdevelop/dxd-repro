import { defineConfig } from 'bloodwright-core/test'
import base from './playwright.config.ts'

// Run npm run build and npx playwright install webkit first.
// npx playwright test --config playwright.webkit.config.ts
export default defineConfig({
  ...base,
  testMatch: ['**/v1.spec.ts', '**/recovery.spec.ts', '**/diagnostics.spec.ts', '**/recording-cache.spec.ts'],
  outputDir: 'test-results/webkit',
  use: { ...base.use, browserName: 'webkit', channel: undefined },
})
