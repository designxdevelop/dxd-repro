import { expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { repository, syntheticMedia, test } from './workspace.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const onStop = (page: Page) => page.getByRole('button', { name: /^On stop/ })
const example = resolve('public/example.mp4')
const uploads = '**/api/uploads/**'

// Simulate a server restart at the same origin. Keep all project and repo
// names identical so only the workspace identity can distinguish the two.
async function workspaceSwitch(page: Page) {
  const other = randomUUID()
  let switched = false
  await page.route('**/api/workspace', async route => {
    if (!switched) return route.fallback()
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), workspaceId: other } })
  })
  return (next: boolean) => { switched = next }
}

async function refresh(page: Page) {
  const update = page.waitForResponse('**/api/workspace')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await update
}

test('a pending upload stays downloadable across workspaces and only resumes in its original workspace', async ({ page, setup }) => {
  const switchToOther = await workspaceSwitch(page)
  const { workspaceId } = await setup.read()
  const requests: string[] = []
  let interrupt = true
  await page.route(uploads, route => {
    const req = route.request()
    expect(req.headers()['x-repro-workspace']).toBe(workspaceId)
    requests.push(req.method())
    return interrupt && req.method() === 'PUT' ? route.abort() : route.fallback()
  })
  await page.goto(setup.origin)
  await onStop(page).click()
  await page.getByRole('button', { name: /^Send to MCP/ }).click()
  await button(page, 'Queue anyway').click()
  await page.locator('input[type=file]').setInputFiles(example)
  await button(page, 'Upload & send to MCP').click()
  await expect(button(page, 'Resume')).toBeVisible()
  expect(requests).toContain('PUT')
  requests.length = 0
  interrupt = false
  switchToOther(true)
  page.once('dialog', dialog => void dialog.accept())
  await page.reload()
  await expect(onStop(page)).toHaveText('Save draft')
  await expect(page.getByText(/Reopen the original workspace/)).toBeVisible()
  await expect(button(page, 'Resume')).toHaveCount(0)
  await expect(button(page, 'Discard upload')).toHaveCount(0)
  await expect(button(page, 'Save draft')).toHaveCount(0)
  await button(page, 'Check status').click()
  const downloaded = page.waitForEvent('download')
  await button(page, 'Download original').click()
  expect((await readFile(await (await downloaded).path())).equals(await readFile(example))).toBeTruthy()
  expect(requests).toEqual([])
  expect((await setup.read()).recordings).toHaveLength(0)

  switchToOther(false)
  await refresh(page)
  await expect(onStop(page)).toHaveText('Send to MCP')
  await button(page, 'Resume').click()
  await expect(page.getByText('Queued', { exact: true })).toBeVisible()
  expect(requests.filter(method => method === 'POST')).toHaveLength(1)
  expect((await setup.read()).recordings).toHaveLength(1)
})

test('a stale live recorder checks the original workspace before transferring any media', async ({ page, setup }) => {
  await syntheticMedia(page)
  const switchToOther = await workspaceSwitch(page)
  switchToOther(true)
  const { workspaceId } = await setup.read()
  const requests: string[] = []
  await page.route(uploads, route => {
    const req = route.request()
    expect(req.headers()['x-repro-workspace']).toBeTruthy()
    expect(req.headers()['x-repro-workspace']).not.toBe(workspaceId)
    requests.push(req.method())
    return route.fallback()
  })
  await page.goto(setup.origin)
  await page.getByLabel('After recording').selectOption('immediate')
  const first = page.waitForResponse(response => response.url().includes('/api/uploads/'))
  await page.getByRole('button', { name: /Start recording/ }).click()
  expect((await first).status()).toBe(409)
  switchToOther(false)
  await refresh(page)
  await button(page, 'Stop recording').click()
  await expect(page.getByText(/Reopen the original workspace/)).toBeVisible()
  await expect(button(page, 'Download original')).toBeVisible()
  await button(page, 'Check status').click()
  expect(requests.every(method => method === 'GET')).toBeTruthy()
  expect((await setup.read()).recordings).toHaveLength(0)
})

test('a workspace conflict on discard never clears the IndexedDB copy', async ({ page, setup }) => {
  const { workspaceId } = await setup.read()
  let conflict = false
  await page.route(uploads, route => {
    const req = route.request()
    expect(req.headers()['x-repro-workspace']).toBe(workspaceId)
    if (req.method() === 'PUT') return route.abort()
    if (req.method() === 'DELETE') conflict = true
    if (conflict) return route.fulfill({ status: 409, json: { error: 'Workspace changed.' } })
    return route.fallback()
  })
  await page.goto(setup.origin)
  await page.locator('input[type=file]').setInputFiles(example)
  await button(page, 'Save draft').click()
  await button(page, 'Discard upload').click()
  await button(page, 'Discard').click()
  await expect(page.getByText(/Reopen the original workspace/)).toBeVisible()
  page.once('dialog', dialog => void dialog.accept())
  await page.reload()
  await expect(button(page, 'Download original')).toBeVisible()
  expect((await setup.read()).recordings).toHaveLength(0)
})

test('a workspace swap resets the live Codex preference even with the same repository ID', async ({ page, setup }) => {
  const switchToOther = await workspaceSwitch(page)
  await page.goto(setup.origin)
  await repository(page, setup.repo)
  switchToOther(true)
  await refresh(page)
  await expect(onStop(page)).toHaveText('Save draft')
  await page.reload()
  await expect(onStop(page)).toHaveText('Save draft')
  switchToOther(false)
  await refresh(page)
  await expect(onStop(page)).toHaveText('Run Codex')
})

test('legacy browser copies without a workspace are download-only, never assigned to the current server', async ({ page, setup }) => {
  const attempts: string[] = []
  await page.route(uploads, route => { attempts.push(route.request().method()); return route.abort() })
  // Seed an actual v1 database before the current app is loaded.
  await page.goto(setup.origin + '/example.jpg')
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    localStorage.setItem('repro:delivery:General', JSON.stringify('mcp'))
    const open = indexedDB.open('repro-uploads', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('pending', { keyPath: 'id' })
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const write = db.transaction('pending', 'readwrite')
      write.objectStore('pending').put({
        id: crypto.randomUUID(), video: new Blob(['legacy-data'], { type: 'video/mp4' }),
        fields: { project: 'General', share: true, title: 'Old clip', notes: '', markers: [], source: 'upload' },
      })
      write.oncomplete = () => { db.close(); resolve() }
      write.onabort = () => reject(write.error)
    }
  }))
  await page.goto(setup.origin)
  await expect(onStop(page)).toHaveText('Save draft')
  await expect(page.getByText(/Original workspace unknown/)).toBeVisible()
  await button(page, 'Check status').click()
  await expect(button(page, 'Resume')).toHaveCount(0)
  const downloaded = page.waitForEvent('download')
  await button(page, 'Download original').click()
  expect(await readFile(await (await downloaded).path(), 'utf8')).toBe('legacy-data')
  expect(attempts).toEqual([])
})
