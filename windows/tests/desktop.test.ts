import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { findAndroidTools, parseAdbDevices } from '../src/android.ts'
import { Outbox } from '../src/outbox.ts'
import { directSendNotice, privateDraftForReview, ReviewTimer, validMarkers } from '../src/review.ts'
import { PrefsStore } from '../src/prefs.ts'
import { WorkspaceRuntime } from '../src/runtime.ts'

test('PrefsStore persists source, audio and per-workspace delivery selections', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-win-prefs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prefs = new PrefsStore(dir)
  assert.equal(prefs.get().sendMode, 'countdown')
  for (const mode of ['review', 'immediate', 'countdown'] as const) {
    prefs.setSendMode(mode)
    assert.equal(new PrefsStore(dir).get().sendMode, mode)
  }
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
  const original = outbox.finalizeTake(take, [{ atMs: 500, text: 'Click' }], 2500)
  const markers = [...original.markers, { atMs: 750, text: 'Here', x: 0, y: 0.65 }]
  const saved = outbox.finalizeTake(original, markers, original.durationMs)
  assert.deepEqual(outbox.pending()[0].markers, markers)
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
  assert.deepEqual(completedBody?.markers, markers)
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
  assert.equal(pathStr.includes(tools), process.platform !== 'linux')
})

test('review countdown sends once at five seconds and stops on early action', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const timer = new ReviewTimer()
  const ticks: number[] = []
  let sent = 0
  const start = () => timer.start(seconds => ticks.push(seconds), () => sent++)
  start()
  t.mock.timers.tick(4999)
  assert.deepEqual(ticks, [5, 4, 3, 2, 1])
  assert.equal(sent, 0)
  timer.stop()
  t.mock.timers.tick(6000)
  assert.equal(sent, 0)
  start()
  t.mock.timers.tick(5000)
  assert.equal(sent, 1)
  t.mock.timers.tick(5000)
  assert.equal(sent, 1)
})

test('a fresh Codex or MCP clip can become a private draft without changing preferences, even after a failed upload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-desktop-draft-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = { authenticated: true, workspaceId: 'ws-a', media: true }
  const markers = [{ atMs: 200, text: 'Cart', x: 0.5, y: 0.3 }]
  const prefs = new PrefsStore(dir)
  const runtime = new WorkspaceRuntime({ resourcesDir: dir, supportDir: dir })
  for (const delivery of ['codex', 'mcp'] as const) {
    const box = new Outbox(dir)
    const repositoryId = delivery === 'codex' ? 'repo-1' : undefined
    const savedSelection = repositoryId ?? delivery
    prefs.setWorkspace('ws-a', { project: 'Cart', delivery: { Cart: savedSelection } })
    const original = box.begin({
      workspaceId: 'ws-a', project: 'Cart', title: 'Checkout', notes: 'Test', source: 'screen',
      delivery, repositoryId, ext: 'webm',
    })
    await box.writeChunk(original.id, Buffer.from('clip'))
    const take = await box.finish(original, { id: original.id, markers, durationMs: 2000, discard: false })
    assert.ok(take)
    const review = { take, fresh: true }
    assert.equal(privateDraftForReview({ ...review, fresh: false }, workspace), undefined)
    assert.equal(privateDraftForReview(review, null), undefined)
    assert.equal(privateDraftForReview(review, { ...workspace, workspaceId: 'ws-b' }), undefined)
    assert.equal(privateDraftForReview(review, { ...workspace, media: false }), undefined)
    const draft = privateDraftForReview(review, workspace)
    assert.ok(draft)
    assert.equal(take.delivery, delivery)
    assert.equal(take.repositoryId, repositoryId)
    assert.equal(draft.delivery, 'draft')
    assert.equal('repositoryId' in draft, false)
    assert.equal(draft.interrupted, undefined)
    assert.equal(privateDraftForReview({ take: draft, fresh: true }, workspace), undefined)
    const saved = box.finalizeTake(draft, draft.markers, draft.durationMs)
    runtime.request = async () => { throw new Error('Offline') }
    await assert.rejects(box.upload(saved, runtime), /Offline/)
    const restarted = new Outbox(dir)
    const [retry] = restarted.retryable(workspace)
    assert.deepEqual(retry, saved)
    let submissions = 0
    runtime.request = async (url, init, workspaceId) => {
      assert.equal(workspaceId, 'ws-a')
      if (!init?.method) return Response.json({ offset: 0, completed: false })
      if (init.method === 'PUT') return Response.json({ offset: 4 })
      assert.equal(url, '/api/uploads/' + original.id + '/complete')
      assert.deepEqual(JSON.parse(String(init.body)), {
        project: 'Cart', title: 'Checkout', notes: 'Test', markers, source: 'screen', bytes: 4, share: false,
      })
      submissions++
      return Response.json({})
    }
    await restarted.upload(retry, runtime)
    assert.equal(submissions, 1)
    assert.deepEqual(restarted.pending(), [])
    assert.equal(new PrefsStore(dir).delivery('ws-a', 'Cart'), savedSelection)
  }
})

test('the review disclosure follows the bound Astra checkout and optional cloud speech, never a draft', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-desktop-notice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspace = {
    authenticated: true, workspaceId: 'ws-a', media: true, astra: true,
    repositories: [{ id: 'repo-1', project: 'Cart', repo: '/cart', apply: false, astra: true }],
  }
  const speech = { ...workspace, transcriptionInfo: { engine: 'whisper' as const, openAiTranscription: true } }
  const take = new Outbox(dir).begin({
    workspaceId: 'ws-a', project: 'Cart', title: 'Test', notes: '', source: 'screen',
    delivery: 'codex', repositoryId: 'repo-1', ext: 'mp4',
  })
  assert.match(directSendNotice(take, workspace), /OpenAI.*Astra/)
  assert.equal(directSendNotice({ ...take, repositoryId: 'repo-2' }, workspace), '')
  assert.equal(directSendNotice(take, { ...speech, workspaceId: 'ws-b' }), '')
  assert.equal(directSendNotice(take, null), '')
  assert.match(directSendNotice(take, speech), /Astra.*audio/)
  const mcp = { ...take, delivery: 'mcp' as const, repositoryId: undefined }
  assert.equal(directSendNotice(mcp, workspace), '')
  assert.match(directSendNotice(mcp, speech), /OpenAI.*audio/)
  assert.equal(directSendNotice({ ...take, delivery: 'draft' }, speech), '')
  assert.equal(directSendNotice({ ...take, interrupted: true }, speech), '')
})

test('review accepts time-only marks and normalized pin pairs including edges', () => {
  const mark = { atMs: 0, text: '' }
  assert.ok(validMarkers([mark, { ...mark, x: 0, y: 1 }]))
  for (const point of [{ x: 1 }, { y: 0 }, { x: -0.1, y: 0 }, { x: 1, y: 1.01 }, { x: NaN, y: 0 }]) {
    assert.equal(validMarkers([{ ...mark, ...point }]), false)
  }
  assert.equal(validMarkers(Array(101).fill(mark)), false)
})
