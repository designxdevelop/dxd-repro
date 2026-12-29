import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { createApp } from '../server/app.ts'
import { Store } from '../server/store.ts'
import type { Recording, Verification, Workspace } from '../shared/types.ts'
import { cleanup } from './helpers.ts'

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'repro-verification-'))
  cleanup(t, () => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }))
  const open = async () => {
    const workspace = createApp({ dataDir })
    const store = new Store(dataDir)
    const server = workspace.app.listen(0, '127.0.0.1')
    let closed = false
    function close() {
      if (closed) return
      closed = true
      server.close()
      server.closeAllConnections()
      workspace.close()
      store.close()
    }
    cleanup(t, close)
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = 'http://127.0.0.1:' + address.port
    const owner = async (method: string, path: string, body?: unknown, status = 200, headers?: Record<string, string>) => {
      const result = await fetch(origin + '/api/' + path, {
        method, body: JSON.stringify(body),
        headers: { 'X-Repro': '1', 'content-type': 'application/json', ...headers },
      })
      assert.equal(result.status, status, method + ' ' + path + ' returned ' + result.status)
      if (status !== 204) return result.json()
    }
    function seed(fields: Partial<Recording> = {}) {
      const now = new Date().toISOString()
      return store.create({
        id: randomUUID(), project: 'General', title: 'Cart count out of date', notes: '', markers: [],
        source: 'screen', width: 640, height: 480, durationMs: 4200, hasAudio: false,
        transcript: [], transcriptState: 'silent', status: 'draft', error: null, reply: null,
        sharedAt: null, createdAt: now, updatedAt: now, ...fields,
      })
    }
    const compare = (item: Recording, other: Recording, decision: Verification['decision'],
      status = 200, changes: Record<string, unknown> = {}): Promise<Recording> =>
      owner('POST', 'recordings/' + item.id + '/verification', {
        decision, expectedUpdatedAt: item.updatedAt, recordingId: other.id,
        originalMs: 1350, followUpMs: 699, note: '  ' + privateNote + '  ', ...changes,
      }, status)
    return { origin, store, owner, seed, compare, restart: () => { close(); return open() } }
  }
  return open()
}

const privateNote = 'Private comparison of the changed badge'

test('Codex verification survives restart and both ways to reopen preserve the original result', async t => {
  const app = await fixture(t)
  const original = app.seed({
    status: 'in_progress', reply: 'Updated the cart counter.',
    run: { state: 'review', repositoryId: randomUUID(), apply: true, diff: '+refreshCart()', log: 'Tests passed' },
  })
  const followUp = app.seed({ durationMs: 700 })
  const pending = await app.compare(original, followUp, 'pending')
  assert.equal(pending.status, 'in_progress')
  assert.ok(pending.verification)
  assert.equal(pending.verification.note, privateNote)
  assert.equal(pending.verification.receiptId, original.receipt?.id)
  await app.compare(original, followUp, 'reopened', 409)
  const verified = await app.compare(pending, followUp, 'verified')
  assert.equal(verified.status, 'resolved')
  assert.equal(verified.verification?.decision, 'verified')
  assert.equal(verified.verification.originalMs, 1350)
  assert.equal(verified.verification.followUpMs, 699)
  assert.ok(Number.isFinite(Date.parse(verified.verification.updatedAt)))

  const { owner, compare, store } = await app.restart()
  const workspace: Workspace = await owner('GET', 'workspace')
  assert.deepEqual(workspace.recordings.find(item => item.id === original.id), verified)
  const path = 'recordings/' + original.id
  const reopened: Recording = await owner('PATCH', path, { action: 'unresolve', expectedUpdatedAt: verified.updatedAt })
  assert.equal(reopened.status, 'in_progress')
  assert.equal(reopened.verification?.decision, 'reopened')
  const resolved = await compare(reopened, followUp, 'verified')
  const reviewed = await compare(resolved, followUp, 'reopened')
  assert.equal(reviewed.status, 'in_progress')
  assert.equal(reviewed.verification?.decision, 'reopened')
  assert.equal(reviewed.sharedAt, null)
  assert.deepEqual(reviewed.run, original.run)
  assert.equal(reviewed.reply, original.reply)
  assert.equal(reviewed.receipt?.id, original.receipt?.id)
  assert.deepEqual(await owner('GET', path + '/attempts'), [
    { receipt: reviewed.receipt, reply: original.reply, run: original.run },
  ])
  assert.deepEqual(store.require(followUp.id), followUp)
})

test('the owner can reopen an unclaimed report without an MCP claim or a new queued attempt', async t => {
  const { seed, compare, store } = await fixture(t)
  const queued = seed({ status: 'queued', sharedAt: new Date().toISOString() })
  const reopened = await compare(queued, seed(), 'reopened')
  assert.equal(reopened.status, 'in_progress')
  assert.equal(reopened.receipt?.state, 'reopened')
  assert.equal(reopened.receipt.claimedAt, undefined)
  assert.equal(reopened.receipt.claimedBy, undefined)
  assert.equal(reopened.receipt.id, queued.receipt?.id)
  assert.equal(reopened.sharedAt, queued.sharedAt)
  assert.equal(store.attempts(queued.id).length, 1)
})

test('MCP sees the issue and reply but never the comparison, note or follow-up link', async t => {
  const { seed, compare, store, owner, origin } = await fixture(t)
  const queued = seed({ status: 'queued', sharedAt: new Date().toISOString() })
  const followUp = seed({ title: 'Unpublished follow-up' })
  const { key, connection } = store.connect('Synthetic reviewer', 'General')
  store.updateFeedback(connection.id, queued.id, 'in_progress', 'Fixed the counter.')
  const claimed = store.require(queued.id)
  const verified = await compare(claimed, followUp, 'verified')
  const path = 'recordings/' + queued.id
  const headers = { Authorization: 'Bearer ' + key }
  const detach = { decision: 'detach', expectedUpdatedAt: verified.updatedAt }
  await owner('POST', path + '/verification', detach, 403, headers)
  await owner('POST', path + '/verification', detach, 409, { 'X-Repro-Workspace': randomUUID() })
  const reopened: Recording = await owner('PATCH', path, { action: 'unresolve', expectedUpdatedAt: verified.updatedAt })
  assert.equal(reopened.reply, claimed.reply)
  assert.equal(reopened.receipt?.id, claimed.receipt?.id)
  assert.equal(reopened.receipt?.claimedAt, claimed.receipt?.claimedAt)
  assert.equal(reopened.verification?.note, privateNote)

  const client = new Client({ name: 'verification-test', version: '1.0' })
  cleanup(t, () => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers } }))
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
  const list = await call('list_feedback')
  const detail = await call('get_feedback', { id: queued.id, includeFrames: false })
  const wait = await call('wait_for_feedback', { timeoutMs: 0 })
  assert.equal(list.structuredContent?.total, 1)
  assert.equal(detail.structuredContent?.reply, claimed.reply)
  assert.equal(wait.structuredContent?.timedOut, true)
  const brief = await owner('GET', path + '/handoff')
  assert.ok(brief.prompt.includes(queued.title))
  const visible = JSON.stringify({ list, detail, wait, brief })
  for (const sensitive of [followUp.id, followUp.title, privateNote, claimed.receipt!.id, '"verification":']) {
    assert.ok(!visible.includes(sensitive), 'Private comparison data leaked into a handoff: ' + sensitive)
  }
  const hidden = await call('get_feedback', { id: followUp.id, includeFrames: false })
  assert.equal(hidden.isError, true)
  assert.equal((await fetch(origin + '/media/' + followUp.id, { headers })).status, 404)
})

test('verification rejects stale versions, invalid frames and unavailable or cross-project clips without saving', async t => {
  const { seed, compare, store } = await fixture(t)
  const original = seed()
  const followUp = seed({ durationMs: 700 })
  const waiting = { state: 'waiting' as const, repositoryId: randomUUID(), apply: false }
  const busy = [
    seed({ durationMs: 0, status: 'processing' }),
    seed({ sendWhenReady: true, transcriptState: 'pending' }),
    seed({ run: waiting }),
  ]
  for (const item of busy) await compare(item, followUp, 'verified', 409)
  const restricted = [
    ...busy, original, seed({ project: 'Other' }),
    seed({ status: 'queued', sharedAt: new Date().toISOString() }),
    seed({ status: 'resolved' }), seed({ status: 'failed' }),
  ]
  for (const item of restricted) await compare(original, item, 'verified', 409)
  await compare(original, followUp, 'verified', 409, { expectedUpdatedAt: 'outdated' })
  for (const changes of [
    { originalMs: -1 }, { originalMs: original.durationMs }, { followUpMs: followUp.durationMs },
    { followUpMs: 12.5 }, { note: 'a'.repeat(2001) }, { receiptId: randomUUID() },
  ]) await compare(original, followUp, 'verified', 400, changes)
  assert.deepEqual(store.require(original.id), original)
  assert.equal(store.attempts(original.id).length, 0)
})

test('verification checks the follow-up project and sharing status again before saving a decision', async t => {
  const { seed, compare, owner, store } = await fixture(t)
  const original = seed()
  const followUp = seed()
  const pending = await compare(original, followUp, 'pending')
  const path = 'recordings/' + followUp.id
  const move = (item: Recording, project: string): Promise<Recording> => owner('PATCH', path, {
    expectedUpdatedAt: item.updatedAt,
    metadata: { project, title: item.title, markers: item.markers, notes: item.notes },
  })
  const moved = await move(followUp, 'Other')
  await compare(pending, followUp, 'verified', 409)
  const returned = await move(moved, original.project)
  const shared: Recording = await owner('PATCH', path, { action: 'share', expectedUpdatedAt: returned.updatedAt })
  await compare(pending, followUp, 'verified', 409)
  assert.deepEqual(store.require(original.id), pending)
  const detached: Recording = await owner('POST', 'recordings/' + original.id + '/verification', {
    expectedUpdatedAt: pending.updatedAt, decision: 'detach',
  })
  assert.equal(detached.verification, undefined)
  assert.equal(detached.status, 'draft')
  assert.deepEqual(store.require(followUp.id), shared)
})

test('a deleted follow-up cannot be verified again and its comparison can be detached safely', async t => {
  const { seed, owner, compare, store } = await fixture(t)
  const original = seed()
  const followUp = seed()
  const verified = await compare(original, followUp, 'verified', 200, { originalMs: 0, followUpMs: 0 })
  await owner('DELETE', 'recordings/' + followUp.id, undefined, 204)
  await compare(verified, followUp, 'verified', 404)
  const path = 'recordings/' + original.id
  await owner('POST', path + '/verification', { decision: 'detach', expectedUpdatedAt: original.updatedAt }, 409)
  const detached: Recording = await owner('POST', path + '/verification', { decision: 'detach', expectedUpdatedAt: verified.updatedAt })
  assert.equal(detached.status, 'resolved')
  assert.equal(detached.verification, undefined)
  const reopened: Recording = await owner('PATCH', path, { action: 'unresolve', expectedUpdatedAt: detached.updatedAt })
  assert.equal(reopened.status, 'draft')
  assert.equal(reopened.sharedAt, null)
  assert.equal(reopened.run, undefined)
  assert.equal(store.get(followUp.id), undefined)
  assert.deepEqual(store.attempts(original.id), [])
})
