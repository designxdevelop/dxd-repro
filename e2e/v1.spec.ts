import { expect, type Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../server/store.ts'
import { repository, syntheticMedia, test, screenshot } from './workspace.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function saveExample(page: Page, origin: string) {
  await page.goto(origin + '/recordings/example')
  await button(page, 'Save example as draft').click()
  await expect(page.getByText('Draft', { exact: true })).toBeVisible()
  return page.url()
}

async function checkDialog(page: Page, name: string) {
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const fit = () => dialog.evaluate(node => node.scrollWidth - node.clientWidth)
  await expect.poll(fit).toBeLessThanOrEqual(1)
  await screenshot(page, name)
  const scan = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze()
  expect.soft(scan.violations.map(v => [v.id, v.nodes.map(n => n.html.slice(0, 100))])).toEqual([])
  await page.setViewportSize({ width: 360, height: 790 })
  await expect.poll(fit).toBeLessThanOrEqual(1)
  await screenshot(page, name + '-narrow')
  await page.setViewportSize({ width: 1440, height: 960 })
}

test('trim, hide and mute a private copy, inspect the exact evidence, compare and reopen', async ({ page, setup }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const original = await saveExample(page, setup.origin)
  await button(page, 'Trim and redact').click()
  const dialog = page.getByRole('dialog')
  await expect(button(page, 'Create private copy')).toBeDisabled()
  await dialog.getByLabel('Trim start in seconds').fill('1.25')
  await dialog.getByLabel('Trim end in seconds').fill('8')
  await button(page, 'Mask area').click()
  await button(page, 'Draw a mask on the recording').press('Enter')
  await button(page, 'Mute audio').click()
  await dialog.getByLabel('New recording title').fill('Safe checkout clip')
  await checkDialog(page, 'privacy')
  await button(page, 'Create private copy').click()
  await expect(page.getByRole('heading', { name: 'Safe checkout clip' })).toBeVisible()
  await expect(page.getByText('Draft', { exact: true })).toBeVisible()
  const copy = (await setup.read()).recordings.find(r => r.reviewCopy)!
  expect(copy).toMatchObject({ status: 'draft', notes: '', hasAudio: false, transcript: [], sharedAt: null })
  expect(copy.markers.every(m => !m.text)).toBe(true)
  expect(copy.durationMs).toBeGreaterThanOrEqual(6700)
  expect(copy.durationMs).toBeLessThan(6850)
  await button(page, 'Preview handoff').click()
  await expect(dialog.getByText('No audio', { exact: true })).toBeVisible()
  await expect.poll(() => dialog.locator('img').evaluateAll(images =>
    images.filter(img => (img as HTMLImageElement).naturalWidth > 0).length)).toBe(3)
  await expect(dialog).not.toContainText('Cart total')
  await checkDialog(page, 'preview')
  await dialog.getByText('Preview “Copy for agent” text').click()
  await expect(dialog.getByLabel('Copied report preview')).toHaveValue(/Safe checkout clip/)
  await expect(dialog.getByLabel('Copied report preview')).not.toHaveValue(/Cart total/)
  await button(page, 'Back to recording').click()
  await page.goto(original)
  await button(page, 'Verify a fix').click()
  await dialog.getByRole('combobox', { name: /Follow-up in/ }).selectOption(copy.id)
  await expect(dialog.locator('video')).toHaveCount(2)
  await expect.poll(() => dialog.locator('video').last().evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0)
  await dialog.locator('video').last().evaluate((v: HTMLVideoElement) => { v.currentTime = 2.375 })
  await dialog.getByRole('button', { name: 'Use current frame' }).last().click()
  await dialog.getByLabel('Verification notes').fill('Total updates without refreshing.')
  await checkDialog(page, 'compare')
  await button(page, 'Verify and resolve').click()
  await expect(page.getByText('Fix verified', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Total updates without refreshing.')).toBeVisible()
  await button(page, 'Compare follow-up').click()
  await expect.poll(() => dialog.locator('video').last().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(2.375, 2)
  await page.keyboard.press('Escape')
  await button(page, 'Reopen issue').click()
  await expect(page.getByText('Issue reopened', { exact: true })).toBeVisible()
  const reopened = (await setup.read()).recordings.find(r => r.id !== copy.id)!
  expect(reopened.status).toEqual('draft')
  expect(reopened.receipt).toBeUndefined()
  expect(reopened.verification).toMatchObject({ followUpMs: 2375, decision: 'reopened' })
})

test('a one-off private draft overrides a planned run without changing the next recording', async ({ page, setup }) => {
  await syntheticMedia(page)
  await page.goto(setup.origin)
  await repository(page, setup.repo)
  await page.getByLabel('After recording').selectOption('countdown')
  await page.getByRole('button', { name: /Start recording/ }).click()
  await expect(button(page, 'Stop recording')).toBeVisible()
  await page.keyboard.press('m')
  await expect(page.getByText('1 marked')).toBeVisible()
  await button(page, 'Stop recording').click()
  await button(page, 'Review').click()
  await button(page, 'Save draft').click()
  await expect(page.getByText('Draft', { exact: true })).toBeVisible()
  const [draft] = (await setup.read()).recordings
  expect(draft.markers).toHaveLength(1)
  expect(draft.receipt).toBeUndefined()
  expect(draft.run).toBeUndefined()
  expect(draft.sharedAt).toBeNull()
  await page.goto(setup.origin)
  await expect(page.getByRole('button', { name: /On stop/ })).toHaveText('Run Codex')
})

test('a finished transcript keeps edits usable while a competing annotation blocks a stale copy', async ({ page, setup }) => {
  const url = await saveExample(page, setup.origin)
  const id = url.split('/').at(-1)!
  const store = new Store(join(setup.root, 'data'))
  try {
    store.change(id, row => { row.transcriptState = 'pending' })
    await page.reload()
    await button(page, 'Transcript').click()
    await expect(page.locator('.transcript')).toContainText('Preparing transcript')
    await button(page, 'Trim and redact').click()
    await button(page, 'Mute audio').click()
    store.change(id, row => {
      row.transcriptState = 'ready'
      row.transcript = [{ atMs: 450, text: 'Newly decoded speech' }]
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('.transcript')).toContainText('Newly decoded speech')
    await expect(page.getByRole('dialog').getByRole('alert')).toHaveCount(0)
    await expect(button(page, 'Create private copy')).toBeEnabled()
    store.change(id, row => { row.notes = 'Changed by another tab' })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('The original changed.')
    await expect(button(page, 'Create private copy')).toBeDisabled()
    await page.keyboard.press('Escape')
    await button(page, 'Discard edits').click()
    await expect(page.getByLabel('Notes')).toHaveValue('Changed by another tab')
  } finally { store.close() }
})

test('a private draft requires an explicit confirmation before a cloud transcription retry', async ({ page, setup }) => {
  const retries: unknown[] = []
  await page.route('**/api/workspace', async route => {
    const response = await route.fetch()
    const ws = await response.json()
    ws.transcriptionInfo.engine = 'openai'
    ws.transcription = true
    await route.fulfill({ response, json: ws })
  })
  await page.route('**/api/recordings/*/retry', route => {
    retries.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  await saveExample(page, setup.origin)
  await button(page, 'Transcript').click()
  await button(page, 'Transcribe recording').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('audio from this recording to OpenAI')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(retries).toEqual([])
  await button(page, 'Transcribe recording').click()
  await button(page, 'Send audio').click()
  await expect(dialog).toHaveCount(0)
  expect(retries).toEqual([{ allowCloud: true }])
})

test('upload a follow-up without auto-sending it, then detach it without deleting either recording', async ({ page, setup }) => {
  const original = await saveExample(page, setup.origin)
  await button(page, 'Verify a fix').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input[type=file]').setInputFiles(resolve('public/example.mp4'))
  await expect(button(page, 'Attach follow-up')).toBeEnabled()
  await button(page, 'Attach follow-up').click()
  await expect(page.getByText('Follow-up attached', { exact: true }).first()).toBeVisible()
  await expect(page).toHaveURL(original)
  await button(page, 'Compare follow-up').click()
  await button(page, 'Detach follow-up').click()
  await expect(button(page, 'Verify a fix')).toBeVisible()
  const { recordings } = await setup.read()
  expect(recordings).toHaveLength(2)
  expect(recordings.every(r => !r.verification && !r.sharedAt && !r.run && r.status === 'draft')).toBe(true)
})

test('a lost response starts Codex once and history keeps both results after sharing', async ({ page, setup }) => {
  await saveExample(page, setup.origin)
  await button(page, 'Connect repository').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Repository path').fill(setup.repo)
  await dialog.getByRole('button', { name: 'Connect repository' }).click()
  const requests: string[] = []
  await page.route('**/api/recordings/*/agent', async route => {
    requests.push(route.request().postDataJSON().requestId)
    if (requests.length > 1) return route.continue()
    expect((await route.fetch()).ok()).toBe(true)
    await route.abort('failed')
  })
  await button(page, 'Run Codex').click()
  await expect(page.getByText('Verified the supplied recording in Storefront.')).toBeVisible()
  expect(requests).toHaveLength(2)
  expect(requests[0]).toBeTruthy()
  expect(requests[1]).toEqual(requests[0])
  await button(page, 'Run again').click()
  await expect(button(page, 'Handoff history, 2 attempts')).toContainText('Replied')
  expect(requests[2]).not.toEqual(requests[0])
  expect((await readFile(join(setup.root, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2)
  await button(page, 'Send to MCP').click()
  await dialog.getByRole('button', { name: 'Send to MCP' }).click()
  await expect(button(page, 'Handoff history, 3 attempts')).toContainText('Queued')
  await page.reload()
  await button(page, 'Handoff history, 3 attempts').click()
  await dialog.getByText(/Attempt 1 · Codex/).click()
  await dialog.getByText(/Attempt 2 · Codex/).click()
  await expect(dialog.getByText('Verified the supplied recording in Storefront.', { exact: true })).toHaveCount(2)
  await checkDialog(page, 'history')
})
