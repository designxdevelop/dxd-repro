import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { createApp } from '../server/app.ts'
import { h264EncodeArgs } from '../server/media.ts'
import { Store } from '../server/store.ts'
import { winBaseEnv } from './helpers.ts'

test('Streamable HTTP delivers scoped media and rejects revoked keys', { timeout: 30_000 }, async t => {
  const previousModel = process.env.REPRO_WHISPER_MODEL
  process.env.REPRO_WHISPER_MODEL = 'off'
  t.after(() => {
    if (previousModel === undefined) delete process.env.REPRO_WHISPER_MODEL
    else process.env.REPRO_WHISPER_MODEL = previousModel
  })

  const dataDir = await mkdtemp(join(tmpdir(), 'repro-sdk-'))
  const store = new Store(dataDir)
  const app = createApp({ dataDir })
  const client = new Client({ name: 'repro-http-tests', version: '1.0' })
  const server = app.app.listen(0, '127.0.0.1')
  t.after(async () => {
    await client.close()
    server.close()
    server.closeAllConnections()
    app.close()
    store.close()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port

  // Seed a shared recording with real video and audio, independent of the browser and Whisper.
  const id = randomUUID()
  const { connection, key } = store.connect('Agent', 'General')
  const other = store.connect('Another project', store.ensureProject('Other'))
  const now = new Date().toISOString()
  await mkdir(store.directory(id))
  await promisify(execFile)('ffmpeg', [
    '-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=800:duration=4',
    ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', '-c:a', 'aac', store.video(id),
  ], { timeout: 15_000, env: { PATH: process.env.PATH, ...winBaseEnv() } })
  store.create({
    id, title: 'Synthetic test', project: 'General', notes: 'Testing', markers: [{ atMs: 1100, text: 'Check' }],
    source: 'screen', width: 320, height: 240, durationMs: 4000, hasAudio: true,
    transcript: [], transcriptState: 'unavailable', createdAt: now, updatedAt: now, sharedAt: now,
    status: 'queued', error: null, reply: null,
  })

  const headers = { Authorization: 'Bearer ' + key }
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers } }))
  const tools = (await client.listTools()).tools
  assert.equal(tools.length, 8)
  assert.deepEqual(tools.find(tool => tool.name === 'open_repro')?._meta?.ui, { resourceUri: 'ui://repro/inbox.html' })
  const resource = await client.readResource({ uri: 'ui://repro/inbox.html' })
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.ok('text' in resource.contents[0])
  assert.match(resource.contents[0].text, /ui\/initialize/)
  const clip = CallToolResultSchema.parse(await client.callTool({ name: 'read_video_chunk', arguments: { id, offset: 0 } }))
  assert.equal(clip.structuredContent?.id, id)
  assert.equal(Buffer.from(clip._meta?.videoChunk as string, 'base64').toString('ascii', 4, 8), 'ftyp')
  assert.ok(JSON.stringify(clip.content).length < 300)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
    assert.ok(!response.isError, JSON.stringify(response.content[0]))
    assert.ok(response.structuredContent)
    return { data: response.structuredContent, media: response.content.slice(1) }
  }
  assert.equal((await call('list_feedback')).data.total, 1)
  assert.equal((await call('open_repro')).data.recorderUrl, origin + '/')
  const queued = (await call('wait_for_feedback')).data.item
  assert.ok(queued && typeof queued === 'object' && 'id' in queued)
  assert.equal(queued.id, id)
  const detail = await call('get_feedback', { id })
  assert.equal(detail.media.length, 3)
  assert.equal((detail.data.frameTimesMs as number[])[0], 1100)
  for (const frame of detail.media) {
    assert.equal(frame.type, 'image')
    assert.equal(Buffer.from(frame.data, 'base64').readUInt16BE(), 0xffd8)
  }
  const [lastFrame] = (await call('get_frame', { id, atMs: 3999 })).media
  assert.equal(lastFrame.type, 'image')
  assert.equal(lastFrame.mimeType, 'image/jpeg')
  const [audio] = (await call('get_audio', { id, atMs: 1200 })).media
  assert.equal(audio.type, 'audio')
  assert.equal(Buffer.from(audio.data, 'base64').toString('ascii', 0, 4), 'RIFF')

  const video = origin + '/media/' + id
  assert.equal(detail.data.videoUrl, video)
  assert.equal((await fetch(video)).status, 401)
  assert.equal((await fetch(video, { headers: { Authorization: 'Bearer ' + other.key } })).status, 404)
  const range = await fetch(video, { headers: { ...headers, Range: 'bytes=0-9' } })
  assert.equal(range.status, 206)
  const bytes = Buffer.from(await range.arrayBuffer())
  assert.equal(bytes.length, 10)
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp')

  const claim = await call('update_feedback', { id, status: 'in_progress', expectedStatus: 'queued', expectedUpdatedAt: detail.data.updatedAt })
  assert.equal(store.require(id).status, 'in_progress')
  const { data: requeued } = await call('update_feedback', { id, status: 'queued', expectedUpdatedAt: claim.data.updatedAt })
  const { data: next } = await call('update_feedback', { id, status: 'in_progress', expectedUpdatedAt: requeued.updatedAt, reply: 'New worker' })
  assert.notEqual(next.updatedAt, claim.data.updatedAt)
  const stale = await client.callTool({ name: 'update_feedback', arguments: {
    id, status: 'resolved', expectedStatus: 'in_progress', expectedUpdatedAt: claim.data.updatedAt, reply: 'Old worker',
  } })
  assert.equal(stale.isError, true)
  assert.throws(() => store.updateFeedback(connection.id, id, 'resolved', 'Stale', 'in_progress', String(claim.data.updatedAt)), /recording changed/)
  assert.equal(store.require(id).reply, 'New worker')
  assert.equal((await call('wait_for_feedback', { timeoutMs: 10 })).data.timedOut, true)
  store.revoke(connection.id)
  assert.equal((await fetch(video, { headers })).status, 401)
  await assert.rejects(call('list_feedback'), { code: 401 })
})
