import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { repository, screenshot, syntheticMedia, test } from './workspace.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function reload(page: Page) {
  page.once('dialog', dialog => void dialog.accept())
  await page.reload()
}

async function start(page: Page, origin: string, repo: string) {
  await syntheticMedia(page)
  await page.goto(origin)
  await repository(page, repo)
  await page.keyboard.press('r')
  await expect(button(page, 'Stop recording')).toBeVisible()
  await expect(page.locator('.elapsed')).toHaveText('00:01')
}

test('reloading during the countdown recovers the clip without restarting delivery', async ({ page, setup }) => {
  const writes: string[] = []
  page.on('request', req => {
    if (req.url().includes('/api/uploads/') && req.method() !== 'GET') writes.push(req.method())
  })
  await start(page, setup.origin, setup.repo)
  await page.keyboard.press('m')
  await button(page, 'Stop recording').click()
  await expect(page.getByRole('heading', { name: /Run Codex in/ })).toBeVisible()
  await reload(page)
  await expect(button(page, 'Review recording')).toBeVisible()
  await expect(page.getByText(/Ready to review/)).toBeVisible()
  await screenshot(page, 'recovery-row')
  await button(page, 'Review recording').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('Marker 1', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Pin a spot' }).click()
  await dialog.getByRole('button', { name: 'Place pin on video' }).click()
  await dialog.getByLabel('Marker 2', { exact: true }).fill('Quantity is still one')
  await expect(dialog.getByRole('button', { name: 'Run Codex' })).toHaveCount(0)
  await page.waitForTimeout(5100)
  expect(writes).toEqual([])
  await reload(page)
  await button(page, 'Review recording').click()
  await expect(dialog.getByLabel('Marker 2', { exact: true })).toHaveValue('Quantity is still one')
  await screenshot(page, 'recovery-review')
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
  const items = (await setup.read()).recordings
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ project: 'Storefront', sharedAt: null, hasAudio: true })
  expect(items[0].run).toBeUndefined()
  expect(items[0].markers).toHaveLength(2)
  // The library orders markers by time, including pins added during review.
  expect(items[0].markers.find(m => m.text === 'Quantity is still one')).toMatchObject({
    x: expect.closeTo(.5, 2), y: expect.closeTo(.5, 2),
  })
  expect(writes.filter(method => method === 'POST')).toHaveLength(1)
  await expect(readFile(join(setup.root, 'calls.jsonl'))).rejects.toThrow(/ENOENT/)
  await page.reload()
  await expect(button(page, 'Review recording')).toHaveCount(0)
})

test('edits made during the original review survive a tab closing and can be explicitly discarded', async ({ page, setup }) => {
  await start(page, setup.origin, setup.repo)
  await button(page, 'Stop recording').click()
  await button(page, 'Review').click()
  await button(page, 'Pin a spot').click()
  await button(page, 'Place pin on video').click()
  await page.getByLabel('Marker 1', { exact: true }).fill('Unexpected total')
  await page.getByRole('button', { name: /Add marker at/ }).click()
  await button(page, 'Remove marker 2').click()
  await reload(page)
  await button(page, 'Review recording').click()
  await expect(page.getByLabel('Marker 1', { exact: true })).toHaveValue('Unexpected total')
  await expect(page.getByLabel('Marker 2', { exact: true })).toHaveCount(0)
  await expect(page.locator('.pin-layer span')).toHaveText('1')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 375, height: 770 })
  const review = page.getByRole('dialog')
  await expect(review.getByRole('button', { name: 'Save draft' })).toBeVisible()
  expect(await review.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await screenshot(page, 'recovery-narrow')
  await button(page, 'Keep in browser').click()
  const download = page.waitForEvent('download')
  await button(page, 'Download original').click()
  expect((await readFile(await (await download).path())).length).toBeGreaterThan(1000)
  // If local cleanup fails after the server responds, keep the clip actionable.
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (...args) {
      if (this.name === 'repro-uploads' && args[1] === 'readwrite') {
        IDBDatabase.prototype.transaction = transaction
        throw new DOMException('Storage unavailable', 'InvalidStateError')
      }
      return transaction.apply(this, args)
    }
  })
  await button(page, 'Discard recording').click()
  await button(page, 'Discard').click()
  await expect(page.getByText(/Could not remove the browser copy/)).toBeVisible()
  expect(await savedChunks(page)).toBeGreaterThan(0)
  await button(page, 'Discard recording').click()
  await button(page, 'Discard').click()
  await expect(button(page, 'Review recording')).toHaveCount(0)
  expect(await savedChunks(page)).toBe(0)
  await page.reload()
  await expect(button(page, 'Review recording')).toHaveCount(0)
  expect((await setup.read()).recordings).toEqual([])
})

async function savedChunks(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('repro-uploads')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise<number>((resolve, reject) => {
        const request = db.transaction('chunks').objectStore('chunks').count()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } finally { db.close() }
  })
}

test('a live capture is exclusive to its tab, then its flushed chunks and markers recover as a draft', async ({ page, setup }) => {
  await start(page, setup.origin, setup.repo)
  await page.keyboard.press('m')
  await expect.poll(() => savedChunks(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  const second = await page.context().newPage()
  await second.goto(setup.origin)
  await expect(second.getByRole('heading', { name: 'New recording' })).toBeVisible()
  await expect(button(second, 'Review recording')).toHaveCount(0)
  await page.close()
  await second.reload()
  await expect(second.getByText(/Incomplete recording/)).toBeVisible()
  expect((await setup.read()).recordings).toHaveLength(0)
  await button(second, 'Review recording').click()
  const dialog = second.getByRole('dialog')
  await expect(dialog.getByLabel('Marker 1', { exact: true })).toBeVisible()
  await expect.poll(() => dialog.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(800)
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
  const [item] = (await setup.read()).recordings
  expect(item).toMatchObject({ hasAudio: true, project: 'Storefront', sharedAt: null })
  expect(item.run).toBeUndefined()
  expect(item.markers).toHaveLength(1)
  expect(item.durationMs).toBeGreaterThan(800)
  expect(await savedChunks(second)).toBe(0)
  await second.close()
})

test('a streamed capture recovers privately without completing the immediate Codex send', async ({ page, setup }) => {
  await syntheticMedia(page)
  await page.goto(setup.origin)
  await repository(page, setup.repo)
  await page.getByLabel('After recording').selectOption('immediate')
  const submitted: Array<{ share: boolean; repositoryId?: string }> = []
  page.on('request', req => {
    if (req.url().endsWith('/complete')) submitted.push(req.postDataJSON())
  })
  const sent = page.waitForResponse(r => r.request().method() === 'PUT' && r.ok() && r.url().includes('/api/uploads/'))
  await page.keyboard.press('r')
  await sent
  await expect.poll(() => savedChunks(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  await reload(page)
  await button(page, 'Review recording').click()
  expect(submitted).toEqual([])
  await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
  expect(submitted).toHaveLength(1)
  expect(submitted[0].share).toBe(false)
  expect(submitted[0].repositoryId).toBeUndefined()
  await expect(readFile(join(setup.root, 'calls.jsonl'))).rejects.toThrow(/ENOENT/)
})

test('unavailable browser storage warns during capture and still allows an in-memory draft', async ({ page, setup }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Storage disabled', 'SecurityError') } })
  })
  await syntheticMedia(page)
  await page.goto(setup.origin)
  await page.getByLabel('After recording').selectOption('review')
  await page.keyboard.press('r')
  await expect(page.getByText(/Browser storage unavailable/)).toBeVisible({ timeout: 15_000 })
  await button(page, 'Stop recording').click()
  await expect(page.getByText(/Browser storage unavailable/)).toBeVisible()
  await button(page, 'Save draft').click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
})

test('a failed conversion offers the unmodified original to its owner', async ({ page, setup }) => {
  await page.goto(setup.origin)
  const buffer = Buffer.from('synthetic broken video')
  await page.locator('input[type=file]').setInputFiles({ name: 'Damaged.mp4', mimeType: 'video/mp4', buffer })
  await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('failed')
  if (new URL(page.url()).pathname === '/') await page.locator('.row-open').filter({ hasText: 'Damaged' }).click()
  const link = page.getByRole('link', { name: 'Download original' })
  await expect(link).toBeVisible()
  const saved = page.waitForEvent('download')
  await link.click()
  const file = await saved
  expect(file.suggestedFilename()).toBe('original.bin')
  expect(await readFile(await file.path())).toEqual(buffer)
})
