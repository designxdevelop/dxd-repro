import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { reviewVideo } from '../server/astra.ts'
import type { Recording } from '../shared/types.ts'

const clip = resolve('public/example.mp4')
const key = 'dummy-test-key'
const item: Recording = {
  id: 'private-id', title: 'private-title', project: 'private-project', notes: 'private-notes',
  markers: [{ atMs: 4600, text: 'private-marker' }, { atMs: 8100, text: 'private-marker' }],
  transcript: [{ atMs: 0, text: 'private-transcript' }], transcriptState: 'ready', source: 'upload',
  width: 1280, height: 720, durationMs: 12000, hasAudio: true, status: 'draft', reply: null,
  createdAt: '', updatedAt: '', error: null, sharedAt: null,
}
const message = {
  type: 'message', role: 'assistant', phase: 'final_answer',
  content: [{ type: 'output_text', text: '  [00:05] The quantity becomes two but the total remains $32.  ' }],
}
const metadata = {
  type: 'video_metadata_call', id: 'meta', video_id: 'clip', call_id: 'metadata', execution: 'client',
}

function read(id: string, options: Record<string, unknown> = {}) {
  return {
    type: 'video_read_call', id: 'item_' + id, call_id: id, video_id: 'clip', status: 'completed',
    execution: 'client', compression: 0.05, modalities: ['frames'], frames: { fps: 1 },
    start_seconds: 1, end_seconds: 2, ...options,
  }
}

// Every review below has an injected in-memory transport, even failure cases.
function fake(...rounds: unknown[][]) {
  const calls: { url: string; init: RequestInit }[] = []
  const request: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init! })
    return Response.json({ status: 'completed', output: rounds.shift() })
  }
  const review = (path = clip) => reviewVideo(item, path, key, new AbortController().signal, request)
  const body = (index: number) => JSON.parse(String(calls[index].init.body))
  return { calls, review, body }
}

test('stateless video_read replays metadata, reasoning and ordered tool results with cropped JPEGs and WAV', async () => {
  const reasoning = { id: 'reason', type: 'reasoning', summary: [], encrypted_content: 'opaque' }
  const frameOptions = {
    fps: 2, crop: { x: 711, y: 245, width: 435, height: 351 }, size: { width: 217, height: 175 },
  }
  const both = read('segment', {
    execution: null, end_seconds: 3, modalities: ['audio', 'frames'], frames: frameOptions,
  })
  const audio = read('audio', { modalities: ['audio'], frames: null, start_seconds: 11.5, end_seconds: 18 })
  const api = fake([reasoning, metadata], [both, audio], [message])
  assert.equal(await api.review(), message.content[0].text.trim())
  assert.equal(api.calls.length, 3)
  for (const [index, { url, init }] of api.calls.entries()) {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + key)
    assert.ok(init.signal instanceof AbortSignal)
    for (const forbidden of [clip, key, 'private-', 'previous_response_id', 'file_id']) {
      assert.equal(String(init.body).includes(forbidden), false)
    }
    const body = api.body(index)
    assert.equal(body.model, 'gpt-6.3-astra')
    assert.equal(body.store, false)
    assert.deepEqual(body.include, ['reasoning.encrypted_content'])
    assert.deepEqual(body.tools, [{ type: 'video_read', execution: 'client' }])
    assert.equal(body.max_output_tokens, 2048)
  }
  const initial = api.body(0).input
  assert.equal(initial.length, 1)
  assert.match(initial[0].content[0].text, /4\.6, 8\.1/)
  assert.deepEqual(initial[0].content[1], { type: 'input_video_reference', video_id: 'clip', execution: 'client' })
  const second = api.body(1).input
  assert.deepEqual(second, [...initial, reasoning, metadata, {
    type: 'video_metadata_call_output', call_id: 'metadata', execution: 'client',
    output: { width: 1280, height: 720, source_fps: 30, has_audio: true, duration_seconds: 12 },
  }])
  const last = api.body(2).input
  assert.deepEqual(last.slice(0, -2), [...second, { ...both, execution: 'client' }, audio])
  const [segment, tail] = last.slice(-2)
  assert.equal(segment.type, 'video_read_call_output')
  assert.equal(segment.status, 'completed')
  assert.equal(segment.execution, 'client')
  assert.equal(segment.call_id, 'segment')
  assert.equal(tail.call_id, 'audio')
  assert.deepEqual(segment.output.frames.map((f: {timestamp_seconds: number}) => f.timestamp_seconds), [1, 1.5, 2, 2.5])
  for (const frame of segment.output.frames) {
    assert.match(frame.image_url, /^data:image\/jpeg;base64,/)
    const image = Buffer.from(frame.image_url.split(',')[1], 'base64')
    const dimensions = execFileSync('ffprobe', [
      '-v', 'error', '-f', 'mjpeg', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', 'pipe:0',
    ], { input: image, encoding: 'utf8', timeout: 5000 })
    assert.equal(dimensions.trim(), '217,175')
  }
  assert.equal(tail.output.frames, undefined)
  for (const [output, start, length] of [[segment.output, 1, 64000], [tail.output, 11.5, 16000]] as const) {
    assert.equal(output.audio.start_seconds, start)
    assert.match(output.audio.audio_url, /^data:audio\/wav;base64,/)
    const bytes = Buffer.from(output.audio.audio_url.split(',')[1], 'base64')
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
    assert.equal(bytes.readUInt32LE(24), 16000)
    assert.equal(bytes.readUInt32LE(40), length)
    assert.equal(bytes.length, 44 + length)
  }
})

test('invalid ranges, dimensions, sampling and modalities return diagnostics, then allow a corrected read', async () => {
  const invalid = [
    { start_seconds: -1 }, { start_seconds: 15, end_seconds: 16 }, { end_seconds: 1 },
    { frames: { fps: 4, crop: { x: 1110, y: 2, width: 200, height: 4 } } },
    { frames: { fps: 4, size: { width: 2048, height: 2048 } } },
    { frames: { fps: 4, size: { width: '5,scale=9000', height: 100 } } },
    { frames: { fps: 40 } }, { frames: { fps: 8 }, end_seconds: 10 },
    { modalities: ['audio'], frames: null, end_seconds: 1.01 }, { modalities: ['other'] },
  ].map((options, i) => read('bad' + i, options))
  const api = fake(invalid, [read('adjusted', { start_seconds: 1.017, end_seconds: 1.08 })], [message])
  await api.review()
  const results = api.body(1).input.slice(-invalid.length)
  for (const [index, output] of results.entries()) {
    assert.equal(output.status, 'completed')
    assert.equal(output.call_id, invalid[index].call_id)
    assert.equal(typeof output.output, 'string')
    assert.ok(output.output.length > 0 && !output.output.includes(clip))
  }
  const { frames, audio } = api.body(2).input.at(-1).output
  assert.equal(audio, undefined)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].timestamp_seconds, 1.033333)
})

test('a silent recording returns frames only and an audio-only request is diagnostic', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'repro-astra-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'silent.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', clip, '-c:v', 'copy', '-an', path], { timeout: 5000 })
  const api = fake([
    metadata, read('audio', { modalities: ['audio'], frames: null }), read('both', { modalities: ['frames', 'audio'] }),
  ], [message])
  await api.review(path)
  const [info, audio, both] = api.body(1).input.slice(-3)
  assert.equal(info.output.has_audio, false)
  assert.match(audio.output, /no audio/)
  assert.equal(both.output.frames.length, 1)
  assert.equal(both.output.audio, undefined)
})

test('limits cumulative audio, preserves minimum-length PCM and redacts known private values from reports', async () => {
  const intervals = Array.from({ length: 8 }, (_, i) => read('audio' + i, {
    modalities: ['audio'], frames: null, start_seconds: 0, end_seconds: 12,
  }))
  const minimum = read('minimum', { modalities: ['audio'], frames: null, end_seconds: 1.0125 })
  const api = fake([read('visual'), ...intervals, minimum], [{
    ...message, content: [{ type: 'output_text', text: `[00:01] ${key} ${clip}` }],
  }])
  assert.equal(await api.review(), '[00:01] [redacted] [redacted]')
  const results = api.body(1).input.slice(-10)
  for (const output of results.slice(1, -2)) assert.ok(output.output.audio)
  assert.match(results.at(-2).output, /Audio limit/)
  const minimumWav = Buffer.from(results.at(-1).output.audio.audio_url.split(',')[1], 'base64')
  assert.equal(minimumWav.length, 444)
})

test('rejects foreign or incomplete calls, unknown tools, duplicate IDs and unsupported claims without follow-ups', async () => {
  for (const calls of [
    [read('id', { execution: 'server' })], [read('id', { file_id: 'file-1' })],
    [read('id', { video_id: 'https://invalid.example' })], [read('id', { status: 'in_progress' })],
    [{ type: 'function_call', name: 'fetch' }], [metadata, metadata], [message], [read('id', { call_id: '' })],
  ]) {
    const api = fake(calls)
    await assert.rejects(api.review(), /unexpected|did not inspect/)
    assert.equal(api.calls.length, 1)
  }
})

test('limits the number of paid rounds, client calls and total attempted frames', async () => {
  const endless = fake(...Array.from({ length: 7 }, (_, i) => [{ ...metadata, call_id: 'call' + i }]))
  await assert.rejects(endless.review(), /limit/)
  assert.equal(endless.calls.length, 6)
  const crowded = fake(Array.from({ length: 13 }, (_, i) => read(String(i))))
  await assert.rejects(crowded.review(), /limit/)
  assert.equal(crowded.calls.length, 1)
  const options = { frames: { fps: 8, size: { width: 96, height: 54 } }, end_seconds: 5 }
  const limited = fake([read('first', options), read('next', options), read('over')], [message])
  await limited.review()
  const [first, next, over] = limited.body(1).input.slice(-3)
  assert.equal(first.output.frames.length + next.output.frames.length, 64)
  assert.match(over.output, /limit/)
})

test('HTTP errors, malformed or oversized responses and private local errors never surface raw details', async () => {
  const secret = clip + ' ' + key
  const requests: (typeof fetch)[] = [
    async () => { throw new Error(secret) },
    async () => new Response(secret, { status: 403 }),
    async () => new Response(secret, { status: 429 }),
    async () => new Response(secret, { status: 302, headers: { location: 'https://invalid.example' } }),
    async () => new Response(secret),
    async () => Response.json({ status: 'incomplete', output: [metadata] }),
    async () => new Response(secret + 'a'.repeat(512 * 1024)),
  ]
  const safe = (error: Error) => error.message.startsWith('Astra') || error.message.startsWith('Check the Astra')
  for (const request of requests) {
    await assert.rejects(reviewVideo(item, clip, key, new AbortController().signal, request),
      (e: Error) => safe(e) && !e.message.includes(clip) && !e.message.includes(key))
  }
  const api = fake([metadata])
  await assert.rejects(api.review(clip + '.missing'), (e: Error) => safe(e) && !e.message.includes(clip))
  assert.equal(api.calls.length, 0)
})

test('aborting before or during a request stops review and cancels a pending response body', async () => {
  const aborted = new AbortController()
  aborted.abort()
  let called = false
  await assert.rejects(reviewVideo(item, clip, key, aborted.signal, async () => {
    called = true
    return Response.json({})
  }), { name: 'AbortError' })
  assert.equal(called, false)
  const running = new AbortController()
  let cancelled = false
  await assert.rejects(reviewVideo(item, clip, key, running.signal, async () => {
    setImmediate(() => running.abort())
    return new Response(new ReadableStream({ cancel() { cancelled = true } }))
  }), { name: 'AbortError' })
  assert.equal(cancelled, true)
})
