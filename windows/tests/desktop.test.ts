import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { findAndroidTools, parseAdbDevices } from '../src/android.ts'
import { Outbox } from '../src/outbox.ts'
import { PrefsStore } from '../src/prefs.ts'
import { WorkspaceRuntime } from '../src/runtime.ts'

test('PrefsStore persists source, audio and per-workspace delivery selections', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-win-prefs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prefs = new PrefsStore(dir)
  assert.equal(prefs.get().source, 'display')
  assert.equal(prefs.get().microphone, true)
  prefs.setAudioAndSource({ source: 'android', microphone: false, systemAudio: true })
  prefs.setWorkspace('ws-1', { project: 'Storefront', delivery: { Storefront: 'repo-123', API: 'draft' } })
  prefs.setWorkspace('ws-1', { project: 'API', delivery: { API: 'repo-456' } })

  const reloaded = new PrefsStore(dir)
  assert.equal(reloaded.get().source, 'android')
  assert.equal(reloaded.get().microphone, false)
  assert.equal(reloaded.get().systemAudio, true)
  assert.equal(reloaded.project('ws-1'), 'API')
  assert.equal(reloaded.delivery('ws-1', 'Storefront'), 'repo-123')
  assert.equal(reloaded.delivery('ws-1', 'API'), 'repo-456')
  assert.equal(reloaded.project('ws-2'), undefined)
})

test('Outbox streams takes, filters retryable items by workspace, and uploads cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-win-outbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outbox = new Outbox(dir)
  const take = outbox.begin({
    workspaceId: 'ws-a',
    project: 'Storefront',
    title: 'Checkout freeze',
    notes: 'Clicked pay',
    source: 'screen',
    delivery: 'codex',
    repositoryId: 'repo-1',
    ext: 'mp4',
  })
  await outbox.writeChunk(take.id, Buffer.from('0123456789abcdef'))
  await outbox.finishStream(take.id)
  const saved = outbox.finalizeTake(take, [{ atMs: 500, text: 'Click' }], 2500)
  assert.equal(outbox.pending().length, 1)

  assert.equal(outbox.retryable(null).length, 0)
  assert.equal(outbox.retryable({ authenticated: true, workspaceId: 'ws-b', media: true }).length, 0)
  assert.equal(outbox.retryable({
    authenticated: true, workspaceId: 'ws-a', media: true, localAgent: 'unavailable',
    repositories: [{ id: 'repo-1', project: 'Storefront', repo: '/repo', apply: false }],
  }).length, 0)
  assert.equal(outbox.retryable({
    authenticated: true, workspaceId: 'ws-a', media: true, localAgent: 'ready',
    repositories: [{ id: 'repo-1', project: 'Storefront', repo: '/repo', apply: false }],
  }).length, 1)

  const receivedChunks: Buffer[] = []
  let completedBody: Record<string, unknown> | undefined
  const server = createServer(async (req, res) => {
    assert.equal(req.headers['x-repro-workspace'], 'ws-a')
    if (req.method === 'GET' && req.url === `/api/uploads/${saved.id}`) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ offset: 0, completed: false }))
      return
    }
    const parts: Buffer[] = []
    for await (const chunk of req) parts.push(Buffer.from(chunk))
    const body = Buffer.concat(parts)
    if (req.method === 'PUT') {
      receivedChunks.push(body)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ offset: body.length }))
      return
    }
    if (req.method === 'POST' && req.url === `/api/uploads/${saved.id}/complete`) {
      completedBody = JSON.parse(body.toString('utf8'))
      res.statusCode = 202
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ id: saved.id }))
      return
    }
    res.statusCode = 404
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const addr = server.address() as { port: number }
  const runtime = new WorkspaceRuntime({ origin: `http://127.0.0.1:${addr.port}`, resourcesDir: dir, supportDir: dir })

  const steps: number[] = []
  await outbox.upload(saved, runtime, p => steps.push(p))
  assert.equal(Buffer.concat(receivedChunks).toString(), '0123456789abcdef')
  assert.equal(completedBody?.project, 'Storefront')
  assert.equal(completedBody?.repositoryId, 'repo-1')
  assert.equal(completedBody?.share, false)
  assert.equal(steps.at(-1), 1)
  assert.equal(outbox.pending().length, 0)
  assert.equal(existsSync(outbox.directory(saved.id)), false)
})

test('parseAdbDevices, findAndroidTools and searchPath behave deterministically', t => {
  assert.deepEqual(
    parseAdbDevices('List of devices attached\nR5CT1234ABC\tdevice\nemulator-5554\toffline\nXYZ\tunauthorized\n'),
    ['R5CT1234ABC'],
  )

  const dir = mkdtempSync(join(tmpdir(), 'repro-win-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tools = join(dir, 'Tools', 'scrcpy-win64-v5.1')
  mkdirSync(tools, { recursive: true })
  const adbName = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const scrcpyName = process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy'
  writeFileSync(join(tools, adbName), '')
  writeFileSync(join(tools, scrcpyName), '')

  const found = findAndroidTools(dir, '')
  assert.equal(found.adb, join(tools, adbName))
  assert.equal(found.scrcpy, join(tools, scrcpyName))

  const pathStr = WorkspaceRuntime.searchPath(join(dir, 'helpers'), dir, `${join(dir, 'helpers')}`)
  assert.ok(pathStr.includes(join(dir, 'helpers')))
  assert.ok(pathStr.includes(tools))
})
