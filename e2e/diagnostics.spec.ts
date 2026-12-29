import { AxeBuilder } from '@axe-core/playwright'
import { expect } from '@playwright/test'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeNodeStub } from '../tests/helpers.ts'
import { repository, screenshot, syntheticMedia, test } from './workspace.ts'

test('setup checks are explicit and release both test inputs without creating a recording or running an agent', async ({ page, setup }) => {
  await syntheticMedia(page)
  const requests: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST') requests.push(new URL(request.url()).pathname)
  })
  await page.goto(setup.origin)
  await page.getByRole('button', { name: 'Settings' }).click()
  const checks = page.getByRole('region', { name: 'Setup check' })
  await expect(checks.getByRole('button', { name: 'Run checks' })).toBeVisible()
  const tracks = () => page.evaluate(() =>
    (window as unknown as { testStreams: MediaStream[] }).testStreams.flatMap(stream => stream.getTracks().map(track => track.readyState)))
  expect(requests).toEqual([])
  expect(await tracks()).toEqual([])
  await checks.getByRole('button', { name: 'Run checks' }).click()
  await expect(checks.getByText(/Decoded a frame/)).toBeVisible()
  await expect(checks.getByText(/Use Add repository/)).toBeVisible()
  expect(await tracks()).toEqual([])
  await checks.getByRole('button', { name: 'Test screen' }).click()
  await expect(checks.getByText(/Sharing stopped/)).toBeVisible()
  await checks.getByRole('button', { name: 'Test mic' }).click()
  await expect(checks.getByText(/Input opened and released/)).toBeVisible()
  expect(await tracks()).toEqual(['ended', 'ended'])
  expect(requests).toEqual(['/api/diagnostics'])
  expect((await setup.read()).recordings).toEqual([])
  expect(existsSync(join(setup.root, 'calls.jsonl'))).toBe(false)
  await screenshot(page, 'setup-check')
  const report = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(report.violations).toEqual([])
})

test('denied permissions and signed-out Codex leave the draft workflow available', async ({ page, setup }) => {
  const codexBin = writeNodeStub(setup.root, 'signed-out', `
    if (process.argv.slice(2).join(' ') !== 'login status') throw new Error('Unexpected run')
    console.error('Private error detail')
    process.exitCode = 1
  `)
  const config = await page.request.patch(setup.origin + '/api/settings', { data: { codexBin }, headers: { 'X-Repro': '1' } })
  expect(config.ok()).toBe(true)
  await page.addInitScript(() => {
    for (const name of ['getDisplayMedia', 'getUserMedia']) {
      Object.defineProperty(navigator.mediaDevices, name, {
        value: async () => { throw new DOMException('Private error detail', 'NotAllowedError') },
      })
    }
  })
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(setup.origin + '/setup/settings')
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Run checks' }).click()
  await expect(dialog.getByText(/Run codex login in a terminal/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Test screen' }).click()
  await expect(dialog.getByText(/No screen shared/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Test mic' }).click()
  await expect(dialog.getByText(/select another microphone/)).toBeVisible()
  await expect(dialog).not.toContainText('Private error detail')
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await screenshot(page, 'setup-check-narrow')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: /On stop · Save draft/ })).toBeEnabled()
  expect((await setup.read()).recordings).toEqual([])
})

test('hosted settings only test browser inputs and release a stream granted after closing', async ({ page, setup }) => {
  await page.route('**/api/workspace', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), localAgent: 'remote' } })
  })
  type Input = { grant?: () => void; track?: MediaStreamTrack }
  await page.addInitScript(() => {
    const input = window as Input
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: () => new Promise(resolve => {
        input.grant = () => {
          const { stream } = new AudioContext().createMediaStreamDestination()
          input.track = stream.getAudioTracks()[0]
          resolve(stream)
        }
      }),
    })
  })
  const probes: string[] = []
  page.on('request', request => { if (request.url().endsWith('/diagnostics')) probes.push(request.url()) })
  await page.goto(setup.origin + '/setup/settings')
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog.getByRole('button', { name: 'Run checks' })).toHaveCount(0)
  await expect(dialog.getByText('Codex CLI')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Test mic' }).click()
  await expect(dialog.getByText('Testing…')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await page.evaluate(() => (window as Input).grant?.())
  await expect.poll(() => page.evaluate(() => (window as Input).track?.readyState)).toBe('ended')
  expect(probes).toEqual([])
})

test('without FFmpeg an immediate Codex recording stays in the browser until explicitly saved as a private draft', async ({ page, setup }) => {
  await syntheticMedia(page)
  await page.goto(setup.origin)
  await repository(page, setup.repo)
  await page.getByLabel('After recording').selectOption('immediate')
  const writes: string[] = []
  const submitted: Array<{ share: boolean; repositoryId?: string }> = []
  page.on('request', request => {
    if (request.url().includes('/api/uploads/') && request.method() !== 'GET') writes.push(request.method())
    if (request.url().endsWith('/complete')) submitted.push(request.postDataJSON())
  })
  await page.route('**/api/workspace', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), media: false } })
  })
  await page.reload()
  await expect(page.getByText(/Install FFmpeg and FFprobe/)).toBeVisible()
  await expect(page.getByRole('button', { name: /On stop/ })).toHaveCount(0)
  await expect(page.getByLabel('After recording')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { testStreams: MediaStream[] }).testStreams)).toHaveLength(0)
  await screenshot(page, 'setup-browser-only')
  await page.getByRole('button', { name: /Start recording/ }).click()
  await expect(page.locator('.elapsed')).toHaveText('00:01')
  await page.keyboard.press('m')
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Review recording' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Keep in browser' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Save draft|Run Codex|Send now/ })).toHaveCount(0)
  await screenshot(page, 'setup-local-review')
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download original' }).click()
  const file = await downloaded
  expect(file.suggestedFilename()).toMatch(/\.(mp4|webm)$/)
  expect((await stat(await file.path())).size).toBeGreaterThan(1024)
  await expect(page.getByText(/Kept in this browser/)).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Review recording' }).click()
  const review = page.getByRole('dialog')
  await expect(review.getByLabel('Marker 1', { exact: true })).toBeVisible()
  await expect(review.getByRole('button', { name: 'Download original' })).toBeVisible()
  await expect(review.getByRole('button', { name: 'Save draft' })).toHaveCount(0)
  await review.getByRole('button', { name: 'Keep in browser' }).click()
  await page.unroute('**/api/workspace')
  await page.reload()
  await expect(page.getByRole('button', { name: /On stop · Run Codex/ })).toBeVisible()
  await expect(page.getByLabel('After recording')).toHaveValue('immediate')
  await page.getByRole('button', { name: 'Review recording' }).click()
  expect(writes).toEqual([])
  expect((await setup.read()).recordings).toEqual([])
  await review.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
  expect(submitted).toHaveLength(1)
  expect(submitted[0].share).toBe(false)
  expect(submitted[0].repositoryId).toBeUndefined()
  expect(existsSync(join(setup.root, 'calls.jsonl'))).toBe(false)
})
