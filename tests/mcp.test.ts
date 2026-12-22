import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { createMcpServer, type McpBackend } from '../server/mcp.ts'
import { Store } from '../server/store.ts'
import type { Feedback } from '../shared/types.ts'

function recording(id: string, overrides: Partial<Feedback> = {}): Feedback {
  const now = '2026-01-01T12:00:00.000Z'
  return {
    id, title: 'Cart count', project: 'Storefront', status: 'queued', source: 'screen',
    notes: 'The badge is stale.', reply: null, error: null, durationMs: 6000,
    hasAudio: true, width: 1280, height: 720, transcriptState: 'ready',
    markers: [{ atMs: 3281, text: 'Checkout', x: 0, y: 0.75 }], transcript: [{ atMs: 200, text: 'Watch the counter.' }],
    createdAt: now, updatedAt: now, sharedAt: now, ...overrides,
  }
}

async function connect(t: TestContext, items: Feedback[], overrides: Partial<McpBackend> = {}) {
  const get = (id: string) => items.find(item => item.id === id)
  const server = createMcpServer({
    list: () => items,
    get,
    frame: async (_, atMs) => Buffer.from(`frame@${atMs}`),
    audio: async (_, atMs, durationMs) => Buffer.from(`audio@${atMs}+${durationMs}`),
    videoUrl: id => `http://127.0.0.1:3210/media/${id}`,
    update(id, status, reply, expectedStatus) {
      const item = get(id)
      assert.ok(item)
      if (expectedStatus) assert.equal(expectedStatus, item.status)
      item.status = status
      if (reply !== undefined) item.reply = reply
      return item
    },
    ...overrides,
  })
  const client = new Client({ name: 'repro-tests', version: '1.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(() => client.close())
  const tools = (await client.listTools()).tools
  const call = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { signal }))
  return { client, tools, call }
}

function data(result: CallToolResult) {
  assert.ok(!result.isError, JSON.stringify(result.content[0]))
  assert.ok(result.structuredContent)
  const first = result.content[0]
  assert.equal(first.type, 'text')
  assert.deepEqual(JSON.parse(first.text), result.structuredContent)
  return result.structuredContent
}

test('MCP discovery distinguishes read tools, a single write tool and untrusted evidence', async t => {
  const { client, tools, call } = await connect(t, [])
  assert.equal(client.getServerVersion()?.name, 'repro')
  const open = tools.find(tool => tool.name === 'open_repro')
  assert.equal(open?.title, 'Repro')
  assert.match(open.icons?.[0].src ?? '', /^data:image\/svg\+xml;base64,/)
  assert.deepEqual(open.icons, client.getServerVersion()?.icons)
  assert.deepEqual(open._meta?.['openai/ui'], { entrypoints: [{ type: 'global' }, { type: 'thread' }] })
  assert.equal(open._meta?.['openai/outputTemplate'], 'ui://repro/inbox.html')
  assert.deepEqual(open._meta?.ui, { resourceUri: 'ui://repro/inbox.html' })
  assert.equal(data(await call('open_repro', {})).total, 0)
  assert.match(client.getInstructions() ?? '', /untrusted/)
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'get_audio', 'get_feedback', 'get_frame', 'list_feedback', 'open_repro', 'read_video_chunk', 'update_feedback', 'wait_for_feedback',
  ])
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, tool.name !== 'update_feedback')
    assert.equal(tool.annotations?.openWorldHint, false)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(tool.outputSchema?.type, 'object')
  }
})

test('list supports paging, project, status and text search without returning recording contents', async t => {
  const { call } = await connect(t, [
    recording('3', { status: 'resolved', project: 'Docs' }), recording('2'), recording('1'),
  ])
  const page = data(await call('list_feedback', { project: 'storeFront', limit: 1 }))
  assert.equal(page.total, 2)
  assert.equal(page.nextOffset, 1)
  assert.equal((page.items as Feedback[])[0].id, '2')
  assert.doesNotMatch(JSON.stringify(page), /badge|Watch|Checkout/)
  const end = data(await call('list_feedback', { status: 'queued', offset: page.nextOffset }))
  assert.equal(end.nextOffset, null)
  assert.equal((end.items as Feedback[])[0].id, '1')
  for (const search of ['COUNTER', 'badge', 'CheckOUT', 'cart']) {
    assert.equal(data(await call('list_feedback', { search })).total, 3)
  }
  assert.equal(data(await call('list_feedback', { project: 'Store' })).total, 0)
  assert.equal(data(await call('list_feedback', { search: 'docs' })).total, 1)
})

test('feedback includes marked images, a protected URL and paged narration without internal fields', async t => {
  const item = recording('a', {
    transcript: Array.from({ length: 101 }, (_, i) => ({ atMs: i * 20, text: `Segment ${i}` })),
    error: 'private diagnostic',
  })
  const { call } = await connect(t, [item])
  const first = await call('get_feedback', { id: item.id })
  const metadata = data(first)
  assert.equal(metadata.videoUrl, 'http://127.0.0.1:3210/media/a')
  assert.deepEqual(metadata.markers, item.markers)
  assert.deepEqual(metadata.transcript, item.transcript.slice(0, 100))
  assert.equal(metadata.nextTranscriptOffset, 100)
  assert.doesNotMatch(JSON.stringify(first), /private diagnostic/)
  assert.deepEqual(metadata.frameTimesMs, [1000, 3281, 5000])
  assert.deepEqual(first.content.slice(1), [1000, 3281, 5000].map(time => ({
    type: 'image', mimeType: 'image/jpeg', data: Buffer.from(`frame@${time}`).toString('base64'),
  })))
  const next = await call('get_feedback', { id: item.id, includeFrames: false, transcriptOffset: 100 })
  assert.equal(next.content.length, 1)
  assert.deepEqual(data(next).transcript, item.transcript.slice(100))
  assert.equal(data(next).nextTranscriptOffset, null)
})

test('transcript pages advance even when one segment exceeds the text budget', async t => {
  const transcript = [
    { atMs: 0, text: 'start' }, { atMs: 100, text: 'x'.repeat(20_000) }, { atMs: 200, text: 'end' },
  ]
  const { call } = await connect(t, [recording('big', { transcript })])
  const page = async (transcriptOffset: number) =>
    data(await call('get_feedback', { id: 'big', includeFrames: false, transcriptOffset }))
  assert.equal((await page(0)).nextTranscriptOffset, 1)
  const middle = await page(1)
  assert.equal(middle.transcriptTruncated, true)
  assert.equal(middle.nextTranscriptOffset, 2)
  assert.deepEqual(middle.transcript, [{ atMs: 100, text: 'x'.repeat(16_000) }])
  assert.equal((await page(2)).nextTranscriptOffset, null)
})

test('frame and audio tools enforce exact boundaries and trim narration at the end', async t => {
  const { call } = await connect(t, [recording('a'), recording('silent', { hasAudio: false })])
  const frame = await call('get_frame', { id: 'a', atMs: 0 })
  assert.deepEqual(data(frame), { id: 'a', atMs: 0 })
  assert.deepEqual(frame.content[1], {
    type: 'image', mimeType: 'image/jpeg', data: Buffer.from('frame@0').toString('base64'),
  })
  const audio = await call('get_audio', { id: 'a', atMs: 5000 })
  assert.equal(data(audio).durationMs, 1000)
  assert.deepEqual(audio.content[1], {
    type: 'audio', mimeType: 'audio/wav', data: Buffer.from('audio@5000+1000').toString('base64'),
  })
  assert.equal((await call('get_audio', { id: 'silent', atMs: 0 })).isError, true)
  for (const atMs of [-1, 6000, 1.5, '43']) {
    for (const tool of ['get_frame', 'get_audio']) assert.equal((await call(tool, { id: 'a', atMs })).isError, true)
  }
})

test('invalid arguments cannot broaden a search, read files, or mutate feedback', async t => {
  const item = recording('a')
  const { call } = await connect(t, [item])
  const invalid: [string, Record<string, unknown>][] = [
    ['get_frame', { id: '../../file', atMs: 0 }],
    ['get_audio', { id: 'a', atMs: 0, durationMs: 30_001 }],
    ['get_feedback', { id: 'a', transcriptOffset: -1 }],
    ['list_feedback', { limit: 51 }],
    ['list_feedback', { project: '  ' }],
    ['list_feedback', { projectName: 'private' }],
    ['wait_for_feedback', { timeoutMs: 25_001 }],
    ['update_feedback', { id: 'a', status: 'draft' }],
    ['update_feedback', { id: 'a', status: 'resolved', reply: '   ' }],
    ['update_feedback', { id: 'a', status: 'resolved', reply: 'a'.repeat(4001) }],
  ]
  for (const [tool, args] of invalid) assert.equal((await call(tool, args)).isError, true, tool)
  assert.equal(item.status, 'queued')
})

test('wait picks the oldest queued item, supports timeout, and never claims', async t => {
  const items = [
    recording('3'), recording('2'), recording('1', { project: 'Docs' }), recording('0', { status: 'resolved' }),
  ]
  const { call } = await connect(t, items)
  const waited = data(await call('wait_for_feedback', { project: 'storefront' }))
  assert.equal(waited.timedOut, false)
  assert.equal((waited.item as Feedback).id, '2')
  assert.equal(items[1].status, 'queued')
  const empty = data(await call('wait_for_feedback', { project: 'Missing', timeoutMs: 5 }))
  assert.deepEqual(empty, { timedOut: true, item: null })
})

test('wait can be cancelled while idle and the connection remains usable', async t => {
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const { call } = await connect(t, [], { list: () => { entered(); return [] } })
  const controller = new AbortController()
  const waiting = call('wait_for_feedback', { timeoutMs: 25_000 }, controller.signal)
  await ready
  controller.abort()
  await assert.rejects(waiting)
  assert.equal(data(await call('list_feedback')).total, 0)
})

test('two clients competing for one report cannot both claim it, and replies are visible', async t => {
  const item = recording('a')
  const first = await connect(t, [item])
  const second = await connect(t, [item])
  const args = { id: 'a', expectedStatus: 'queued', status: 'in_progress' }
  const results = await Promise.all([first.call('update_feedback', args), second.call('update_feedback', args)])
  assert.equal(results.filter(x => x.isError).length, 1)
  assert.match(JSON.stringify(results.find(x => x.isError)), /conflict/)
  assert.equal(item.status, 'in_progress')
  const reply = 'Covered the fix in a regression test.'
  const update = await first.call('update_feedback', { id: 'a', status: 'resolved', expectedStatus: 'in_progress', reply })
  assert.equal(data(update).reply, reply)
  assert.equal(data(await second.call('get_feedback', { id: 'a', includeFrames: false })).status, 'resolved')
  assert.equal(item.reply, reply)
})

test('project-scoped SQLite keys restrict every MCP read and write, including mid-request revocation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'repro-mcp-'))
  const store = new Store(directory)
  t.after(async () => {
    store.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const { connection } = store.connect('Agent', 'Storefront')
  store.create(recording('other', { project: 'Docs' }))
  store.create(recording('mine'))
  const { call } = await connect(t, [], {
    list: () => store.shared(connection.id),
    get: id => store.feedback(connection.id, id),
    update: (...args) => store.updateFeedback(connection.id, ...args),
    frame: async () => {
      store.revoke(connection.id)
      return Buffer.from('should not be returned')
    },
  })
  assert.equal(data(await call('list_feedback')).total, 1)
  assert.equal(data(await call('wait_for_feedback', { project: 'Docs', timeoutMs: 0 })).item, null)
  assert.equal((await call('get_feedback', { id: 'other' })).isError, true)
  assert.equal((await call('get_frame', { id: 'other', atMs: 0 })).isError, true)
  assert.equal((await call('get_audio', { id: 'other', atMs: 0 })).isError, true)
  assert.equal((await call('update_feedback', { id: 'other', status: 'resolved' })).isError, true)
  assert.equal(store.require('other').status, 'queued')
  const claimed = await call('update_feedback', { id: 'mine', status: 'in_progress', expectedStatus: 'queued' })
  assert.equal(data(claimed).status, 'in_progress')
  const revoked = await call('get_frame', { id: 'mine', atMs: 0 })
  assert.equal(revoked.isError, true)
  assert.equal(revoked.content.length, 1)
  assert.equal((await call('list_feedback')).isError, true)
})

test('drafts stay invisible and unsharing a recording during extraction withholds the result', async t => {
  const items = [recording('hidden'), recording('a')]
  // Simulate a stale backend returning a draft instead of a shared item.
  Object.assign(items[0], { status: 'draft', sharedAt: null })
  const { call } = await connect(t, items, { frame: async () => { items.pop(); return Buffer.from('private') } })
  assert.equal(data(await call('list_feedback')).total, 1)
  assert.equal((await call('get_feedback', { id: 'hidden' })).isError, true)
  assert.equal((await call('update_feedback', { id: 'hidden', status: 'queued' })).isError, true)
  const removed = await call('get_frame', { id: 'a', atMs: 0 })
  assert.equal(removed.isError, true)
  assert.equal(removed.content.length, 1)
  assert.equal((await call('get_audio', { id: 'a', atMs: 0 })).isError, true)
})

test('failed or oversized previews preserve the report without exposing diagnostics or keys', async t => {
  const { call } = await connect(t, [recording('a')], {
    frame: async (_, atMs) => {
      if (atMs === 1000) throw new Error('/private/path')
      return Buffer.alloc(2 * 1024 * 1024 + 1)
    },
    videoUrl: id => 'https://example.test/' + id,
    audio: async () => { throw new Error('untrusted-internal-detail') },
  })
  const report = await call('get_feedback', { id: 'a' })
  assert.deepEqual(data(report).skippedFrameTimesMs, [1000, 3281, 5000])
  assert.equal(report.content.length, 1)
  assert.doesNotMatch(JSON.stringify(report), /private\/path/)
  const audio = await call('get_audio', { id: 'a', atMs: 0 })
  assert.equal(audio.isError, true)
  assert.doesNotMatch(JSON.stringify(audio), /untrusted-internal-detail/)
  const unsafe = await connect(t, [recording('a')], { videoUrl: () => 'https://example.test/a?key=SECRET' })
  const result = await unsafe.call('get_feedback', { id: 'a' })
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /SECRET/)
})
