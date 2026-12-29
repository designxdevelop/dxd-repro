import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { startScreenCapture } from '../src/capture.ts'
import { Outbox } from '../src/outbox.ts'
import { reviewMode } from '../src/review.ts'
import { WorkspaceRuntime } from '../src/runtime.ts'
import type { CaptureResult, OfflineTake } from '../src/types.ts'

const meta = {
  workspaceId: 'ws-a', project: 'Storefront', title: 'Cart', notes: 'Clicked pay',
  source: 'screen', delivery: 'codex', repositoryId: 'checkout', ext: 'webm',
} as const
const markers = [{ atMs: 350, text: 'Freeze' }]
const result = { markers, durationMs: 1500, discard: false }

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'repro-tray-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return { dir, box: new Outbox(dir) }
}

function assertPrivate(take: OfflineTake) {
  assert.equal(take.interrupted, true)
  assert.equal(take.delivery, 'draft')
  assert.equal(take.repositoryId, undefined)
  assert.equal(take.workspaceId, meta.workspaceId)
  assert.equal(take.project, meta.project)
  for (const mode of ['countdown', 'immediate', 'review'] as const) {
    assert.equal(reviewMode(take, mode), 'review')
    assert.equal(reviewMode(take, mode, true), 'review')
  }
}

test('only a restarted outbox offers an unfinished take, with the last marker and no agent destination', async t => {
  const { dir, box } = fixture(t)
  const take = box.begin(meta)
  assert.deepEqual(new Outbox(dir).pending(), [])
  await box.writeChunk(take.id, Buffer.from('first'))
  box.checkpoint(take, markers, 800)
  await box.writeChunk(take.id, Buffer.from('second'))
  assert.deepEqual(box.pending(), [])
  const restarted = new Outbox(dir)
  const [found] = restarted.pending()
  assertPrivate(found)
  assert.deepEqual(found.markers, markers)
  assert.equal(found.notes, meta.notes)
  assert.equal(readFileSync(restarted.moviePath(found), 'utf8'), 'firstsecond')
  const ws = { authenticated: true, workspaceId: 'ws-a', media: true }
  assert.deepEqual(restarted.retryable({ ...ws, workspaceId: 'ws-b' }), [])
  assert.deepEqual(restarted.retryable(ws), [found])
  assertPrivate(restarted.finalizeTake(found, [], found.durationMs))
  await restarted.discard(take.id)
  assert.equal(existsSync(box.directory(take.id)), false)
  assert.deepEqual(new Outbox(dir).pending(), [])
})

test('only regular nonempty movie files are offered for recovery', async t => {
  const { dir, box } = fixture(t)
  const folder = box.begin(meta)
  const empty = box.begin(meta)
  const valid = box.begin(meta)
  mkdirSync(box.moviePath(folder))
  writeFileSync(box.moviePath(empty), '')
  await box.writeChunk(valid.id, Buffer.from('valid'))
  const opened = new Outbox(dir)
  assert.deepEqual(opened.pending().map(take => take.id), [valid.id])
})

test('an append error breaks the stream even if the renderer reports success', async t => {
  const { dir, box } = fixture(t)
  const take = box.begin(meta)
  await box.writeChunk(take.id, Buffer.from('first'))
  const folder = box.directory(take.id)
  renameSync(folder, folder + '-moved')
  await assert.rejects(box.writeChunk(take.id, Buffer.from('missing')))
  renameSync(folder + '-moved', folder)
  await assert.rejects(box.writeChunk(take.id, Buffer.from('after gap')))
  const saved = await box.finish(take, { ...result, id: take.id })
  assert.ok(saved)
  assertPrivate(saved)
  assert.equal(readFileSync(box.moviePath(take), 'utf8'), 'first')
  assert.deepEqual(new Outbox(dir).pending(), [saved])
})

test('a failed final metadata write leaves the private checkpoint and video intact', async t => {
  const { dir, box } = fixture(t)
  const take = box.begin(meta)
  await box.writeChunk(take.id, Buffer.from('video'))
  mkdirSync(box.infoPath(take.id) + '.tmp')
  await assert.rejects(box.finish(take, { ...result, id: take.id }))
  assertPrivate(box.pending()[0])
  assertPrivate(new Outbox(dir).pending()[0])
  assert.equal(readFileSync(box.moviePath(take), 'utf8'), 'video')
})

test('discard removes a partial take and a clean stop keeps the intended destination', async t => {
  const { dir, box } = fixture(t)
  const discarded = box.begin(meta)
  const write = box.writeChunk(discarded.id, Buffer.from('discard'))
  await box.finish(discarded, { ...result, id: discarded.id, discard: true, interrupted: true })
  await write
  assert.deepEqual(new Outbox(dir).pending(), [])
  assert.equal(existsSync(box.directory(discarded.id)), false)
  const take = box.begin(meta)
  await box.writeChunk(take.id, Buffer.from('complete'))
  const saved = await box.finish(take, { ...result, id: take.id })
  assert.ok(saved)
  assert.equal(saved.delivery, 'codex')
  assert.equal(saved.repositoryId, meta.repositoryId)
  assert.equal(reviewMode(saved, 'immediate'), 'immediate')
  assert.equal(reviewMode(saved, 'countdown'), 'countdown')
  assert.deepEqual(new Outbox(dir).pending(), [saved])
})

test('an interrupted USB capture preserves its video and submits only an explicitly reviewed draft', async t => {
  const { dir, box } = fixture(t)
  const take = box.begin({ ...meta, source: 'phone', ext: 'mp4', delivery: 'mcp', repositoryId: undefined })
  writeFileSync(box.moviePath(take), 'phone')
  await box.writeChunk(take.id, Buffer.from('audio'))
  assert.equal(readFileSync(box.micPath(take.id), 'utf8'), 'audio')
  assertPrivate(new Outbox(dir).pending()[0])
  const saved = await box.finish(take, { ...result, id: take.id }, async () => { throw new Error('USB disconnected') })
  assert.ok(saved)
  assertPrivate(saved)
  const runtime = new WorkspaceRuntime({ resourcesDir: dir, supportDir: dir })
  let complete: Record<string, unknown> | undefined
  runtime.request = async (url, init, workspaceId) => {
    assert.equal(workspaceId, take.workspaceId)
    if (!init?.method) return Response.json({ offset: 0, completed: false })
    if (init.method === 'PUT') {
      assert.equal(init.body?.toString(), 'phone')
      return Response.json({ offset: 5 })
    }
    assert.equal(url, '/api/uploads/' + take.id + '/complete')
    complete = JSON.parse(String(init.body))
    return Response.json({})
  }
  await box.upload(saved, runtime)
  assert.equal(complete?.source, 'screen')
  assert.equal(complete?.share, false)
  assert.equal(complete?.repositoryId, undefined)
  assert.deepEqual(box.pending(), [])
})

test('a USB discard cannot reappear during shutdown, even if the mic write failed', async t => {
  const { dir, box } = fixture(t)
  const take = box.begin({ ...meta, source: 'phone', ext: 'mp4' })
  writeFileSync(box.moviePath(take), 'phone')
  mkdirSync(box.micPath(take.id))
  await assert.rejects(box.writeChunk(take.id, Buffer.from('audio')))
  let duringShutdown: OfflineTake[] | undefined
  await box.finish(take, { ...result, id: take.id, discard: true }, async () => {
    duringShutdown = new Outbox(dir).pending()
  })
  assert.deepEqual(duringShutdown, [])
  assert.deepEqual(new Outbox(dir).pending(), [])
  assert.equal(existsSync(box.directory(take.id)), false)
})

test('the recorder waits for its final blob on error and never sends chunks after an IPC rejection', async t => {
  const { box } = fixture(t)
  const take = box.begin(meta)
  let recorder: FakeRecorder
  class FakeRecorder extends EventTarget {
    static isTypeSupported() { return true }
    state = 'inactive'
    onerror?: () => void
    ondataavailable?: (event: { data: Blob }) => void
    start() { recorder = this; this.state = 'recording' }
    chunk(value: string) { this.ondataavailable?.({ data: new Blob([value]) }) }
    stop() { this.state = 'inactive'; this.chunk('last'); this.dispatchEvent(new Event('stop')) }
  }
  const writes: string[] = []
  const finishes: CaptureResult[] = []
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [], getTracks: () => [] }
  const desktop = {
    beginScreenTake: async () => take,
    async writeChunk(_id: string, data: ArrayBuffer) {
      const value = Buffer.from(data).toString()
      if (value === 'fail') throw new Error('write failed')
      writes.push(value)
    },
    async finishTake(input: CaptureResult) { finishes.push(input) },
  }
  for (const [key, value] of Object.entries({
    window: { reproDesktop: desktop, setInterval: () => 1, clearInterval: () => {} },
    navigator: { mediaDevices: { getDisplayMedia: async () => stream } },
    MediaStream: class {}, MediaRecorder: FakeRecorder,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  for (const failure of ['recorder', 'write']) {
    let stopping: Promise<void> | undefined
    const capture = await startScreenCapture({
      microphone: false, systemAudio: false, sourceId: 'screen', onTelemetry() {},
      onInterrupted() { stopping = capture.stop() },
    })
    recorder!.chunk('first')
    if (failure === 'recorder') {
      recorder!.state = 'inactive'
      recorder!.onerror?.()
      recorder!.stop()
    } else {
      recorder!.chunk('fail')
      recorder!.chunk('skip')
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(stopping)
    await stopping
    await capture.stop()
    assert.equal(finishes.at(-1)?.interrupted, true)
    assert.equal(finishes.at(-1)?.discard, false)
  }
  assert.deepEqual(writes, ['first', 'last', 'first'])
  assert.equal(finishes.length, 2)
})
