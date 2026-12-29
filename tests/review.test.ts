import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server/app.ts'
import { Store } from '../server/store.ts'
import { previewTimes } from '../shared/evidence.ts'
import type { Recording, Workspace } from '../shared/types.ts'
import { cleanup } from './helpers.ts'

const clip = { startMs: 1000, endMs: 5500 }
const redaction = { ...clip, masks: [{ ...clip, x: 0, y: 0, width: 1, height: 1 }], mutes: [clip] }
const privateLabel = 'private-4129'
const metadata = {
  project: 'General', title: 'Title ' + privateLabel, notes: 'Notes ' + privateLabel,
  markers: [0, 2250, 5500].map(atMs => ({ atMs, text: 'Marker ' + privateLabel, x: .5, y: .5 })),
}

async function fixture(t: TestContext, prepare?: (store: Store) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'repro-review-'))
  cleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const env = { REPRO_WHISPER_BIN: join(root, 'no-whisper'), REPRO_WHISPER_MODEL: join(root, 'no-model.pt'), REPRO_OPENAI_API_KEY: '' }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    cleanup(t, () => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const password = randomUUID()
  const store = new Store(root)
  cleanup(t, () => store.close())
  if (prepare) await prepare(store)
  const app = createApp({ dataDir: root, password })
  const server = app.app.listen(0, '127.0.0.1')
  cleanup(t, () => { server.close(); server.closeAllConnections(); app.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const request = fetch
  const headers = { 'X-Repro': '1', 'X-Repro-Workspace': store.workspaceId, Cookie: '', 'content-type': 'application/json' }
  async function send(path: string, data?: unknown, method = 'POST', status = 200) {
    const res = await request(origin + '/api/' + path, { method, headers, body: JSON.stringify(data) })
    assert.equal(res.status, status, path + ' returned ' + res.status)
    return res
  }
  const login = await send('login', { password })
  headers.Cookie = login.headers.get('set-cookie')!.split(';')[0]
  async function ready(id: string) {
    for (;;) {
      const result = store.require(id)
      if (result.status !== 'processing' && result.transcriptState !== 'pending') return result
      await delay(25, undefined, { signal: t.signal })
    }
  }
  async function upload(share = false) {
    const id = randomUUID()
    const bytes = await readFile('public/example.mp4')
    const upload = await request(origin + '/api/uploads/' + id + '?offset=0', {
      headers: { ...headers, 'content-type': 'application/octet-stream' }, method: 'PUT', body: bytes,
    })
    assert.equal(upload.status, 200)
    await send('uploads/' + id + '/complete', { ...metadata, source: 'upload', share, bytes: bytes.length }, 'POST', 202)
    const item = await ready(id)
    assert.notEqual(item.status, 'failed', item.error || '')
    return item
  }
  return { ready, upload, store, headers, send, origin, request }
}

function blackFrame(jpeg: Buffer) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', '-', '-frames:v', '1', '-vf', 'scale=40:24',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { input: jpeg, timeout: 15_000 })
  assert.equal(pixels.length, 40 * 24 * 3)
  assert.ok(pixels.every(value => value < 10))
}

test('edited media, preview frames, poster, copied report and MCP delivery use the same clean draft', { timeout: 45_000 }, async t => {
  const { store, ready, send, upload, origin, request } = await fixture(t)
  const original = await upload()
  const path = 'recordings/' + original.id
  const before = await readFile(store.video(original.id))
  const copyId = randomUUID()
  const edit = { expectedUpdatedAt: original.updatedAt, copyId, edits: redaction, title: 'Clean copy' }
  const endpoint = path + '/edits'
  await send(endpoint, { ...edit, edits: { ...redaction, endMs: 999_999 } }, 'POST', 400)
  await send(endpoint, { ...edit, expectedUpdatedAt: 'old' }, 'POST', 409)
  await send(endpoint, { ...edit, share: true }, 'POST', 400)
  await send(endpoint, { ...edit, copyId: original.id }, 'POST', 409)
  const response = await send(endpoint, edit, 'POST', 202)
  assert.equal((await response.json()).status, 'processing')
  await send(path, undefined, 'DELETE', 409)
  await send(endpoint, edit, 'POST', 409)
  const result = await ready(copyId)
  assert.equal(result.status, 'draft', result.error || '')
  assert.equal(result.reviewCopy, true)
  assert.equal(result.pendingEdit, undefined)
  assert.equal(result.receipt, undefined)
  assert.equal(result.hasAudio, false)
  assert.deepEqual(result.markers, [{ atMs: 1250, text: '', x: .5, y: .5 }])
  assert.deepEqual(result.transcript, [])
  assert.equal(result.transcriptState, 'silent')
  assert.ok(!JSON.stringify(result).includes(privateLabel))
  assert.deepEqual(store.require(original.id), original)
  assert.deepEqual(await readFile(store.video(original.id)), before)
  const copy = 'recordings/' + copyId
  await send(copy + '/original', undefined, 'GET', 404)
  const files = await readdir(store.directory(copyId))
  assert.ok(!files.includes('source'))
  const preview = await send(copy + '/poster', undefined, 'GET')
  blackFrame(Buffer.from(await preview.arrayBuffer()))
  const samples = previewTimes(result)
  await send(copy + '/frames/0?at=17', undefined, 'GET', 409)
  const { key } = await (await send('connections', { name: 'Test reader', project: 'General' }, 'POST', 201)).json()
  const agent = { headers: { Authorization: 'Bearer ' + key } }
  assert.equal((await request(origin + '/api/' + copy + '/frames/0?at=' + samples[0], agent)).status, 403)
  assert.equal((await request(origin + '/media/' + copyId, agent)).status, 404)
  const { prompt } = await (await send(copy + '/handoff', undefined, 'GET')).json()
  assert.ok(!prompt.includes(privateLabel) && !prompt.includes(original.id))
  assert.ok(prompt.includes(copyId))
  for (const [index, at] of samples.entries()) {
    const frame = Buffer.from(await (await send(copy + '/frames/' + index + '?at=' + at, undefined, 'GET')).arrayBuffer())
    blackFrame(frame)
    assert.deepEqual(frame, await readFile(join(store.directory(copyId), 'frames', 'frame-' + at + 'ms.jpg')))
  }
  await send(copy, { action: 'share', requestId: randomUUID(), expectedUpdatedAt: result.updatedAt }, 'PATCH')
  const media = await request(origin + '/media/' + copyId, agent)
  assert.equal(media.status, 200)
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), await readFile(store.video(copyId)))
  assert.equal((await request(origin + '/media/' + original.id, agent)).status, 404)
  await send(path, undefined, 'DELETE', 204)
  assert.equal((await request(origin + '/media/' + copyId, agent)).status, 200)
})

test('restart discards unfinished render files, preserves the source and never publishes a failed copy', { timeout: 35_000 }, async t => {
  const sourceId = randomUUID(), copyId = randomUUID(), brokenId = randomUUID()
  const { ready, store, send } = await fixture(t, async store => {
    const now = new Date().toISOString()
    const source: Recording = {
      ...metadata, id: sourceId, source: 'screen', width: 1280, height: 720, durationMs: 12000, hasAudio: true,
      status: 'draft', createdAt: now, updatedAt: now, error: null, sharedAt: null, reply: null, transcript: [], transcriptState: 'unavailable',
    }
    store.create(source)
    await mkdir(store.directory(sourceId))
    await copyFile('public/example.mp4', store.video(sourceId))
    const interrupted: Recording = {
      ...source, id: copyId, title: 'Private edit', markers: [], notes: '', width: 0, height: 0, durationMs: 0, hasAudio: false,
      reviewCopy: true, status: 'processing', pendingEdit: { sourceId, edits: redaction },
    }
    store.create(interrupted)
    await mkdir(store.directory(copyId))
    await writeFile(store.video(copyId), 'incomplete')
    await writeFile(join(store.directory(copyId), 'stale.poster.jpg'), 'incomplete')
    store.create({ ...interrupted, id: brokenId, pendingEdit: { sourceId: randomUUID(), edits: redaction } })
  })
  const completed = await ready(copyId)
  assert.equal(completed.status, 'draft', completed.error || '')
  assert.equal(completed.hasAudio, false)
  assert.ok(!completed.receipt && !completed.sharedAt && !completed.pendingEdit)
  assert.ok(!(await readdir(store.directory(copyId))).includes('stale.poster.jpg'))
  assert.deepEqual(await readFile(store.video(sourceId)), await readFile('public/example.mp4'))
  const failed = await ready(brokenId)
  assert.equal(failed.status, 'failed')
  assert.ok(!failed.receipt && !failed.sharedAt)
  await send('recordings/' + brokenId + '/retry', {}, 'POST', 409)
  await send('recordings/' + brokenId, { action: 'share' }, 'PATCH', 409)
})

test('cloud transcription requires per-draft approval, including edits, with a separate setting for direct delivery', { timeout: 45_000 }, async t => {
  const { send, upload, ready } = await fixture(t)
  const calls: string[] = []
  // All loopback requests use the captured native fetch. No API traffic can leave this test.
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(String(url))
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions')
    assert.ok(init.body instanceof FormData && init.body.get('file') instanceof Blob)
    return Response.json({ segments: [{ start: 1, text: privateLabel }] })
  })
  const saved = await send('settings', { openaiApiKey: 'test-only-key' }, 'PATCH')
  assert.equal((await saved.json()).settings.openAiTranscription, false)
  await send('settings', { openAiTranscription: true }, 'PATCH')
  const ws: Workspace = await (await send('workspace', undefined, 'GET')).json()
  assert.equal(ws.transcriptionInfo.engine, 'openai')
  const original = await upload()
  assert.equal(original.transcriptState, 'unavailable')
  assert.equal(calls.length, 0)
  const path = 'recordings/' + original.id
  await send(path + '/retry', {}, 'POST', 409)
  assert.equal(calls.length, 0)
  await send(path + '/retry', { allowCloud: true })
  const transcribed = await ready(original.id)
  assert.equal(transcribed.transcript[0]?.text, privateLabel)
  assert.equal(transcribed.cloudSpeech, undefined)
  assert.equal(calls.length, 1)
  const copyId = randomUUID()
  await send(path + '/edits', {
    expectedUpdatedAt: transcribed.updatedAt, copyId, title: 'Edited copy',
    edits: { ...redaction, mutes: [{ ...clip, endMs: 2000 }] },
  }, 'POST', 202)
  const draft = await ready(copyId)
  assert.equal(draft.hasAudio, true)
  assert.deepEqual(draft.transcript, [])
  assert.equal(draft.transcriptState, 'unavailable')
  assert.equal(calls.length, 1)
  const direct = await upload(true)
  assert.equal(direct.status, 'queued')
  assert.equal(direct.transcript[0]?.text, privateLabel)
  assert.equal(calls.length, 2)
})
