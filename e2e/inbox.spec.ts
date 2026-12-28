import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, test, type Page } from 'bloodwright-core/test'
import { createApp } from '../server/app.ts'
import { Store } from '../server/store.ts'

// Minimal MCP Apps host. The bearer key stays in the test process. The sandboxed iframe
// only receives the resource, app notifications and responses to approved tool calls.
async function embedInbox(page: Page, client: Client, origin: string) {
  const tool = (await client.listTools()).tools.find(t => t.name === 'open_repro')
  expect(tool?.title).toBe('Repro')
  expect(tool?._meta?.['openai/ui']).toEqual({ entrypoints: [{ type: 'global' }, { type: 'thread' }] })
  expect(tool?.icons?.[0].src).toMatch(/^data:image\/svg\+xml;base64,/)
  const ui = tool?._meta?.ui as { resourceUri: string }
  expect(ui.resourceUri).toBe('ui://repro/inbox.html')
  const [resource] = (await client.readResource({ uri: ui.resourceUri })).contents
  expect(resource.mimeType).toBe('text/html;profile=mcp-app')
  if (!('text' in resource)) throw new Error('Missing inbox HTML')
  const initial = CallToolResultSchema.parse(await client.callTool({ name: 'open_repro', arguments: {} }))
  const messages: unknown[] = []
  const offsets: number[] = []
  const links: unknown[] = []
  const launches: unknown[] = []
  await page.exposeBinding('relay', async ({ frame }, { method, params }) => {
    if (frame !== page.mainFrame()) throw new Error('Only the host may call MCP')
    if (method === 'ui/open-link') {
      links.push(params)
      return {}
    }
    if (method === 'tools/call' && params.name === 'start_screen_recording') {
      // Stop at the test host. Never pass a launch request to the real plugin.
      launches.push(params)
      if (launches.length > 1) throw new Error('App unavailable')
      return { content: [], structuredContent: { opened: true } }
    }
    if (method === 'ui/message') {
      messages.push(params)
      if (messages.length === 1) throw new Error('Exercise the manual handoff first')
      return {}
    }
    if (method !== 'tools/call' || !['open_repro', 'list_feedback', 'get_feedback', 'get_frame', 'read_video_chunk'].includes(params.name)) {
      throw new Error('Unexpected app request')
    }
    if (params.name === 'read_video_chunk') offsets.push(params.arguments.offset)
    return client.callTool(params)
  })

  const url = origin + '/test-inbox-host'
  await page.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Test host</title><body></body>' })
    : route.abort())
  await page.goto(url)
  await page.evaluate(({ html, initial }) => {
    const iframe = document.createElement('iframe')
    iframe.title = 'Repro inbox'
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.allow = 'autoplay'
    iframe.width = '580'
    iframe.height = '760'
    const send = (message: object) => iframe.contentWindow!.postMessage({ jsonrpc: '2.0', ...message }, '*')
    window.addEventListener('message', async event => {
      if (event.source !== iframe.contentWindow || event.data?.jsonrpc !== '2.0') return
      const { method, params, id } = event.data
      if (method === 'ui/initialize') {
        send({ id, result: {
          protocolVersion: params.protocolVersion, hostInfo: { name: 'Test host', version: '1' },
          hostCapabilities: { serverTools: {}, message: { text: {} } }, hostContext: { theme: 'light' },
        } })
      } else if (method === 'ui/notifications/initialized') {
        send({ method: 'ui/notifications/tool-result', params: initial })
      } else if (id !== undefined) {
        try {
          const host = window as unknown as { relay(request: object): Promise<unknown> }
          send({ id, result: await host.relay({ method, params }) })
        } catch {
          send({ id, error: { code: -32000, message: 'Unavailable' } })
        }
      }
    })
    iframe.srcdoc = html
    document.body.append(iframe)
  }, { html: resource.text, initial })
  const inbox = page.frameLocator('iframe[title="Repro inbox"]')
  const resize = async (width: number, displayMode: string) => {
    await page.locator('iframe').evaluate((element, options) => {
      const view = element as HTMLIFrameElement
      view.width = String(options.width)
      view.contentWindow!.postMessage({
        jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: options.displayMode },
      }, '*')
    }, { width, displayMode })
    await expect.poll(() => inbox.locator('html').evaluate(el => el.clientWidth)).toEqual(width)
    await expect.poll(() => inbox.locator('html').evaluate(el => el.scrollWidth - el.clientWidth)).toEqual(0)
  }
  return { inbox, messages, offsets, resize, links, launches }
}

test('the offline plugin offers setup with no credentials or cached recording data', async ({ page }) => {
  const home = await mkdtemp(join(tmpdir(), 'repro-offline-inbox-'))
  const client = new Client({ name: 'test-offline', version: '1' })
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve('plugins/repro/scripts/server.mjs')],
      cwd: home, env: { HOME: home, TMPDIR: home },
    }))
    const { inbox, resize, links, launches } = await embedInbox(page, client, 'http://127.0.0.1:4319')
    await expect(inbox.getByRole('heading', { name: 'Connect Repro' })).toBeVisible()
    await resize(280, 'side-panel')
    await inbox.getByRole('button', { name: 'Try again' }).press('Enter')
    await expect(inbox.getByRole('heading', { name: 'Connect Repro' })).toBeVisible()
    const record = inbox.getByRole('button', { name: 'Record screen' })
    if (process.platform !== 'darwin') await expect(record).toHaveCount(0)
    await expect(inbox.locator('input, textarea, .row, video')).toHaveCount(0)
    // Exercise the Mac bridge on every CI platform, including before setup.
    const presentMacInbox = async (data: object) => page.locator('iframe').evaluate((element, structuredContent) => {
      const host = (element as HTMLIFrameElement).contentWindow!
      host.postMessage({
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: { content: [], structuredContent, _meta: { 'repro/nativeRecorder': true } },
      }, '*')
    }, data)
    if (process.platform !== 'darwin') await presentMacInbox({ connectionState: 'setup' })
    await expect(record).toBeVisible()
    await record.evaluate(button => (button as HTMLButtonElement).click())
    expect(launches).toEqual([])
    expect(links).toEqual([])
    await record.press('Enter')
    await expect(inbox.getByRole('status')).toContainText('Confirm your settings')
    expect(launches).toEqual([{ name: 'start_screen_recording', arguments: {} }])
    await presentMacInbox({ recorderUrl: 'http://127.0.0.1:4319/', items: [], total: 0, nextOffset: null })
    await expect(inbox.getByText(/No shared recordings/)).toBeVisible()
    await record.click()
    const fallback = inbox.getByRole('button', { name: 'Use web recorder' })
    await expect(fallback).toBeVisible()
    expect(launches).toHaveLength(2)
    expect(links).toEqual([])
    await fallback.press('Enter')
    await expect.poll(() => links).toEqual([{ url: 'http://127.0.0.1:4319/' }])
  } finally {
    await client.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('embedded Repro inbox plays a scoped recording, seeks and hands off a fix to chat', async ({ page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'repro-inbox-e2e-'))
  const previous = { model: process.env.REPRO_WHISPER_MODEL, agent: process.env.REPRO_CODEX_BIN }
  process.env.REPRO_WHISPER_MODEL = 'off'
  process.env.REPRO_CODEX_BIN = join(dataDir, 'no-agent')
  const store = new Store(dataDir)
  const app = createApp({ dataDir })
  const server = app.app.listen(0, '127.0.0.1')
  const client = new Client({ name: 'test-inbox', version: '1' })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test server')
    const origin = 'http://127.0.0.1:' + address.port
    const { key, connection } = store.connect('Test inbox', 'General')
    const id = randomUUID()
    await mkdir(store.directory(id))
    await promisify(execFile)('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=600:duration=4', '-c:v', 'libx264', '-threads:v', '1',
      '-preset', 'ultrafast', '-crf', '15', '-c:a', 'aac', store.video(id),
    ], { timeout: 15_000 })
    const now = new Date().toISOString()
    store.create({
      id, title: 'Cart counter is stale', project: 'General', notes: 'Visible after adding <b>two</b> items.',
      markers: [{ atMs: 250, text: 'Start' }, { atMs: 2250, text: 'Count still zero' }],
      source: 'screen', width: 640, height: 360, durationMs: 4000, hasAudio: true,
      transcript: [{ atMs: 3010, text: 'The cart should show two.' },
        ...Array.from({length: 100}, (_, i) => ({atMs: 3100 + i, text: 'Extra transcript line ' + (i+1)}))], transcriptState: 'ready',
      createdAt: now, updatedAt: now, sharedAt: now, status: 'queued', error: null, reply: null,
    })
    store.create({ ...store.require(id), id: randomUUID(), project: store.ensureProject('Other'), title: 'Private report' })
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + key } },
    }))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const { inbox, messages, offsets, resize, links, launches } = await embedInbox(page, client, origin)
    await expect(inbox.getByText('1 recording', { exact: true })).toBeVisible()
    await resize(280, 'side-panel')
    await inbox.getByRole('button', { name: 'Record screen' }).click()
    await expect.poll(() => links).toEqual([{ url: origin + '/' }])
    expect(launches).toHaveLength(0)
    await expect(inbox.getByText('Private report')).toHaveCount(0)
    const filter = inbox.getByRole('combobox', { name: 'Filter recordings' })
    await filter.selectOption('resolved')
    await expect(inbox.getByText(/No shared recordings/)).toBeVisible()
    await filter.selectOption('queued')
    const row = inbox.getByRole('button', { name: /Cart counter is stale/ })
    await row.press('Enter')
    await expect(inbox.getByRole('heading', { name: 'Cart counter is stale' })).toBeVisible()
    await expect(inbox.getByRole('button', { name: /Inbox/ })).toBeFocused()
    await resize(300, 'side-panel')
    await expect(inbox.getByText('Visible after adding <b>two</b> items.')).toBeVisible()
    await expect(inbox.getByText(/The cart should show two/)).toBeVisible()
    const lastLine = inbox.locator('.moments p').filter({ hasText: /Extra transcript line 100$/ })
    await expect(lastLine).toHaveCount(0)
    await inbox.getByRole('button', { name: 'More transcript' }).click()
    await expect(lastLine).toBeVisible()
    await expect(inbox.getByRole('button', { name: 'More transcript' })).toHaveCount(0)
    const preview = inbox.getByRole('img', { name: 'Recorded screen' })
    await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    await resize(1100, 'fullscreen')
    await expect(inbox.locator('.detail')).toHaveCSS('display', 'grid')
    expect(await inbox.locator('body').evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
    await expect(inbox.getByRole('slider', { name: 'Frame time' })).toHaveValue('250')
    await inbox.getByRole('button', { name: 'Play video' }).click()
    const video = inbox.locator('video')
    await expect(video).toBeVisible()
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.4)
    expect(offsets[0]).toBe(0)
    expect(offsets.length).toBeGreaterThan(1)
    await video.evaluate((v: HTMLVideoElement) => v.pause())
    await inbox.getByRole('button', { name: '00:02' }).click()
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.seeking ? -1 : v.currentTime)).toBeCloseTo(2.25, 2)
    await resize(580, 'inline')
    const fix = inbox.getByRole('button', { name: 'Fix in this repo' })
    await fix.click()
    const fallback = inbox.getByRole('textbox')
    await expect(fallback).toHaveJSProperty('readOnly', true)
    const prompt = await fallback.inputValue()
    expect(prompt).toContain('Investigate and fix Repro recording ' + id)
    expect(prompt).toContain('current repository')
    expect(prompt).not.toContain('Cart counter')
    expect(prompt).not.toContain(key)
    await fix.click()
    await expect(inbox.getByRole('button', { name: 'Sent to chat' })).toBeVisible()
    await expect(inbox.locator('textarea')).toHaveCount(0)
    await expect(inbox.getByText('Paste this request into the conversation.')).toHaveCount(0)
    expect(messages).toEqual(Array(2).fill({ role: 'user', content: [{ type: 'text', text: prompt }] }))
    expect(store.require(id).status).toBe('queued')
    await inbox.getByRole('button', { name: /Inbox/ }).click()
    await expect(row).toBeFocused()
    store.revoke(connection.id)
    await inbox.getByRole('button', { name: 'Refresh' }).click()
    await expect(inbox.getByRole('status')).toContainText(/Check the connection/)
    await expect(row).toHaveCount(0)
  } finally {
    await client.close()
    server.close()
    server.closeAllConnections()
    app.close()
    store.close()
    if (previous.model === undefined) delete process.env.REPRO_WHISPER_MODEL
    else process.env.REPRO_WHISPER_MODEL = previous.model
    if (previous.agent === undefined) delete process.env.REPRO_CODEX_BIN
    else process.env.REPRO_CODEX_BIN = previous.agent
    await rm(dataDir, { recursive: true, force: true })
  }
})
