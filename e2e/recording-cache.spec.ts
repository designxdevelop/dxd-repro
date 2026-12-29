import { expect, type Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { CHUNK_SIZE } from '../shared/types.ts'
import { test } from './workspace.ts'

const uploads = '**/api/uploads/**'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function cacheSizes(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('repro-uploads')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      const read = db.transaction(['pending', 'chunks'])
      return await Promise.all(['pending', 'chunks'].map(name => new Promise<number>((resolve, reject) => {
        const req = read.objectStore(name).count()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })))
    } finally { db.close() }
  })
}

async function interruptedImport(page: Page, origin: string, path: string) {
  await page.route(uploads, route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: { error: 'Upload interrupted' } }) : route.fallback())
  await page.goto(origin)
  await page.locator('input[type=file]').setInputFiles(path)
  await button(page, 'Save draft').click()
  await expect(button(page, 'Resume')).toBeVisible()
}

async function checkOriginal(page: Page, expected: Buffer) {
  const download = page.waitForEvent('download')
  await button(page, 'Download original').click()
  expect((await readFile(await (await download).path())).equals(expected)).toBe(true)
}

test('existing indexed recording chunks reopen in order with the original file type', async ({ page, setup, browserName }) => {
  // Seed v2 before startup. Private WebKit storage rejects the old Blob
  // representation, so only write those legacy parts in Chromium.
  await page.goto(setup.origin + '/example.jpg')
  await page.evaluate(async ({ workspaceId, legacy }) => {
    const data = await (await fetch('/example.mp4')).arrayBuffer()
    const id = crypto.randomUUID()
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('repro-uploads', 2)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('pending', { keyPath: 'id' })
        req.result.createObjectStore('chunks')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const tx = db.transaction(['pending', 'chunks'], 'readwrite')
    tx.objectStore('pending').put({
      id, workspaceId, chunks: 2, mimeType: 'video/mp4', recovery: 'review',
      fields: { title: 'Checkout', notes: '', markers: [], source: 'screen', project: 'General', share: false },
    })
    const parts = [data.slice(0, 153), data.slice(153)]
    parts.forEach((bytes, index) => tx.objectStore('chunks').put(legacy ? new Blob([bytes]) : bytes, [id, index + 1]))
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error) })
    db.close()
  }, { workspaceId: (await setup.read()).workspaceId, legacy: browserName === 'chromium' })
  await page.goto(setup.origin)
  await expect(button(page, 'Review recording')).toBeVisible()
  const download = page.waitForEvent('download')
  await button(page, 'Download original').click()
  const file = await download
  expect(file.suggestedFilename()).toBe('Checkout.mp4')
  expect((await readFile(await file.path())).equals(await readFile(resolve('public/example.mp4')))).toBe(true)
  expect((await setup.read()).recordings).toEqual([])
})

test('an interrupted import survives reload with its exact original on native browser storage', async ({ page, setup }) => {
  const path = resolve('public/example.mp4')
  await interruptedImport(page, setup.origin, path)
  await expect.poll(async () => (await cacheSizes(page))[0]).toBe(1)
  await page.reload()
  await checkOriginal(page, await readFile(path))
  await page.unroute(uploads)
  await button(page, 'Resume').click()
  await expect.poll(async () => (await setup.read()).recordings[0]?.status).toBe('draft')
  await expect.poll(() => cacheSizes(page)).toEqual([0, 0])
})

async function importWithoutBlobs(page: Page, root: string, origin: string, exhaustQuota: boolean) {
  // A valid free box takes the bundled example just over one cache slice.
  const example = await readFile(resolve('public/example.mp4'))
  const padding = Buffer.alloc(CHUNK_SIZE + 123 - example.length)
  padding.writeUInt32BE(padding.length)
  padding.write('free', 4)
  const source = Buffer.concat([example, padding])
  const path = join(root, 'padded.mp4')
  await writeFile(path, source)
  await page.addInitScript(quota => {
    const put = IDBObjectStore.prototype.put
    const add = IDBObjectStore.prototype.add
    const sizes: number[] = []
    Object.assign(window, { cacheWrites: sizes })
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === 'pending' && value.video instanceof Blob) throw new DOMException('No Blob support', 'DataCloneError')
      return put.call(this, value, ...args)
    }
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (this.name === 'chunks') {
        sizes.push(value.byteLength)
        if (quota && sizes.length === 2) throw new DOMException('No space', 'QuotaExceededError')
      }
      return add.call(this, value, ...args)
    }
  }, exhaustQuota)
  await interruptedImport(page, origin, path)
  const writes = () => page.evaluate(() => (window as unknown as { cacheWrites: number[] }).cacheWrites)
  await expect.poll(writes).toEqual([CHUNK_SIZE, 123])
  return { source, writes }
}

test('a browser that rejects Blobs stores bounded slices only once and restores exact bytes', async ({ page, setup }) => {
  const { source, writes } = await importWithoutBlobs(page, setup.root, setup.origin, false)
  await expect.poll(() => cacheSizes(page)).toEqual([1, 2])
  await button(page, 'Resume').click()
  await expect(button(page, 'Resume')).toBeVisible()
  expect(await writes()).toEqual([CHUNK_SIZE, 123])
  await page.reload()
  await checkOriginal(page, source)
  await button(page, 'Discard upload').click()
  await button(page, 'Discard').click()
  await expect.poll(() => cacheSizes(page)).toEqual([0, 0])
})

test('a quota failure removes the partial import and keeps the complete in-memory download', async ({ page, setup }) => {
  const { source, writes } = await importWithoutBlobs(page, setup.root, setup.origin, true)
  await expect.poll(() => cacheSizes(page)).toEqual([0, 0])
  await checkOriginal(page, source)
  await button(page, 'Resume').click()
  await expect(button(page, 'Resume')).toBeVisible()
  expect(await writes()).toEqual([CHUNK_SIZE, 123])
  expect((await setup.read()).recordings).toEqual([])
})
