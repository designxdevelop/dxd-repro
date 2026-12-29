import { test as base, expect, type Page } from 'bloodwright-core/test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import express from 'express'
import { createApp } from '../server/app.ts'
import type { Workspace } from '../shared/types.ts'

type Setup = {
  repo: string
  otherRepo: string
  root: string
  origin: string
  read: () => Promise<Workspace>
  errors: string[]
}

export const test = base.extend<{ setup: Setup }>({
  setup: async ({ page }, use) => {
    // WebKit may recreate its native MediaDevices wrapper between calls.
    // Keep synthetic methods on a stable object and deny all unstubbed inputs.
    await page.context().addInitScript(() => {
      const deny = async () => { throw new DOMException('No synthetic input', 'NotAllowedError') }
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { enumerateDevices: async () => [], getDisplayMedia: deny, getUserMedia: deny },
      })
    })
    const root = await realpath(await mkdtemp(join(tmpdir(), 'repro-e2e-')))
    const dataDir = join(root, 'data')
    const executable = join(root, 'codex-test')
    const repo = join(root, 'Storefront')
    const otherRepo = join(root, 'Dashboard')
    for (const folder of [repo, otherRepo]) await promisify(execFile)('git', ['init', '-q', '--template=', folder])
    // Verify the real subprocess, media files, prompt and working tree. This
    // executable cannot start a real Codex session or edit a user's checkout.
    await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const prompt = fs.readFileSync(0,'utf8')
const args = process.argv.slice(2)
const images = args.flatMap((v,i) => v === '--image' ? [args[i+1]] : [])
const video = prompt.match(/full local MP4 at "([^"]+)"/)?.[1]
if (!video || !fs.existsSync(video) || !images.length || !images.every(img => fs.statSync(img).size > 500)) process.exit(4)
if (![path.join(__dirname, 'Storefront'), path.join(__dirname, 'Dashboard')].includes(process.cwd())) process.exit(5)
const sandbox = args[args.indexOf('--sandbox') + 1]
const model = args[args.indexOf('--model') + 1]
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({prompt, sandbox, model, cwd:process.cwd()})+'\\n')
if (prompt.includes('TEST_HOLD')) setTimeout(() => console.log('Late reply'), 30000)
else {
  if (sandbox === 'workspace-write') fs.writeFileSync('test-result.txt', 'review me')
  console.log('Verified the supplied recording in ' + path.basename(process.cwd()) + '.')
}
`, { mode: 0o700 })
    const home = join(root, 'home')
    await mkdir(home, { mode: 0o700 })
    await writeFile(join(root, 'codex'), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (process.env.REPRO_TOKEN || process.env.HOME !== require('node:path').join(__dirname, 'home')) process.exit(11)
if (args[0] !== 'plugin') process.exit(12)
if (args[1] === 'marketplace' && args[2] === 'list') console.log(JSON.stringify({marketplaces:[]}))
else if (args[1] === 'marketplace' && args[2] === 'add') console.log(JSON.stringify({marketplaceName:'repro-local',installedRoot:process.cwd()}))
else if (args[1] === 'add' && args[2] === 'repro@repro-local') console.log(JSON.stringify({pluginId:args[2]}))
else process.exit(13)
`, { mode: 0o700 })
    const overrides = {
      HOME: home, CODEX_HOME: join(home, '.codex'), PATH: root + ':' + process.env.PATH,
      XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, 'data'),
      REPRO_WHISPER_MODEL: 'off', REPRO_CODEX_BIN: executable, REPRO_OPENAI_API_KEY: '',
      REPRO_DEVICE_HOST: '127.0.0.1', REPRO_DEVICE_PORT: '0',
    }
    const previous = Object.fromEntries(Object.keys(overrides).map(name => [name, process.env[name]]))
    Object.assign(process.env, overrides)
    const app = createApp({ dataDir })
    const dist = resolve('dist')
    app.app.use(express.static(dist))
    app.app.get(['/recordings/:id', '/setup/:page'], (_, res) => res.sendFile('index.html', { root: dist }))
    const server = app.app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Could not listen')
      const origin = 'http://127.0.0.1:' + address.port
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      // Block outbound requests, even if a future asset or SDK accidentally adds one.
      await page.context().route(/^https?:/, route => {
        if (new URL(route.request().url()).origin === origin) return route.continue()
        errors.push('External request from standalone UI')
        return route.abort()
      })
      const read = async (): Promise<Workspace> => (await page.request.get(origin + '/api/workspace')).json()
      await use({ root, repo, otherRepo, origin, read, errors })
      expect(errors).toEqual([])
    } finally {
      server.close()
      server.closeAllConnections()
      app.close()
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  },
})

export async function syntheticMedia(page: Page) {
  await page.addInitScript(() => {
    const media = navigator.mediaDevices
    const streams: MediaStream[] = []
    Object.assign(window, { testStreams: streams })
    Object.defineProperty(media, 'enumerateDevices', { value: async () => [] })
    Object.defineProperty(media, 'getDisplayMedia', { value: async () => {
      const source = document.createElement('canvas')
      source.width = 800
      source.height = 450
      const ctx = source.getContext('2d')!
      const stream = source.captureStream(24)
      streams.push(stream)
      let tick = 0
      const render = () => {
        ctx.fillStyle = '#eee9df'
        ctx.fillRect(0, 0, source.width, source.height)
        ctx.fillStyle = '#282522'
        ctx.font = '36px sans-serif'
        ctx.fillText('Two records in cart · $32', 90, 190)
        ctx.fillStyle = '#cc5139'
        ctx.fillRect(90, 250, 120 + (++tick % 180), 20)
        if (stream.active) requestAnimationFrame(render)
      }
      render()
      return stream
    } })
    Object.defineProperty(media, 'getUserMedia', { value: async () => {
      const context = new AudioContext()
      const source = context.createOscillator()
      source.frequency.value = 460
      const target = context.createMediaStreamDestination()
      source.connect(target)
      source.start()
      streams.push(target.stream)
      return target.stream
    } })
  })
}

export async function repository(page: Page, repo: string, edits = false) {
  await page.getByRole('button', { name: 'Connect repo', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Repository path').fill(repo)
  if (edits) await dialog.getByRole('switch', { name: 'Allow local edits' }).click()
  await dialog.getByText('Model settings').click()
  await dialog.getByLabel('Codex model ID').fill('test-model')
  await dialog.getByRole('button', { name: edits ? 'Connect & allow edits' : 'Connect repository' }).click()
  await expect(dialog).not.toBeVisible()
  await expect(page.getByRole('button', { name: 'Select project' })).toContainText('Storefront')
  await expect(page.getByRole('button', { name: 'On stop' })).toContainText('Run Codex')
}

export async function screenshot(page: Page, name: string) {
  if (!process.env.REPRO_UI_CHECK) return
  await page.evaluate(async () => {
    await document.fonts.ready
    await Promise.all([...document.images].map(image => image.decode().catch(() => {})))
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
  })
  await page.screenshot({ path: 'test-results/layout/' + name + '.png', fullPage: true, animations: 'disabled' })
}
