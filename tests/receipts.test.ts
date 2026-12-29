import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Agents } from '../server/agents.ts'
import { createApp } from '../server/app.ts'
import { Store } from '../server/store.ts'
import { ATTEMPTS_PER_PAGE } from '../shared/handoffs.ts'
import type { Recording } from '../shared/types.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'repro-receipts-'))
  let store = new Store(dir)
  const restart = () => {
    store.close()
    store = new Store(dir)
    return store
  }
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  return { dir, store, restart }
}

function draft(): Recording {
  const date = new Date().toISOString()
  return {
    id: randomUUID(), title: 'Cart shows one item', project: 'Shop', notes: '', markers: [],
    source: 'upload', durationMs: 2400, width: 640, height: 480, hasAudio: false,
    transcript: [], transcriptState: 'silent', createdAt: date, updatedAt: date,
    status: 'draft', sharedAt: null, reply: null, error: null,
  }
}

test('the owner endpoint replays a lost handoff once and only an explicit requeue starts a new attempt', async t => {
  const { dir, store } = fixture(t)
  const item = store.create(draft())
  const { key } = store.connect('Reviewer', item.project)
  const workspace = createApp({ dataDir: dir })
  const server = workspace.app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const url = 'http://127.0.0.1:' + address.port + '/api/recordings/' + item.id
    const headers = { 'X-Repro': '1', 'content-type': 'application/json' }
    const submit = async (action: string, expectedUpdatedAt?: string, requestId?: string): Promise<Recording> => {
      const response = await fetch(url, {
        method: 'PATCH', headers, body: JSON.stringify({ action, expectedUpdatedAt, requestId }),
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const requestId = randomUUID()
    const [one, another] = await Promise.all([submit('share', item.updatedAt, requestId), submit('share', item.updatedAt, requestId)])
    assert.ok(one.receipt?.id)
    assert.equal(another.receipt?.id, one.receipt.id)
    assert.equal(one.updatedAt, another.updatedAt)
    assert.equal((await fetch(url + '/attempts', { headers: { Authorization: 'Bearer ' + key } })).status, 403)
    assert.equal((await fetch(url + '/attempts?before=0')).status, 400)
    const resolved = await submit('resolve')
    assert.equal(resolved.receipt?.state, 'resolved')
    const reopened = await submit('unresolve')
    assert.equal(reopened.receipt?.state, 'reopened')
    assert.equal(reopened.receipt?.claimedAt, undefined)
    assert.equal(reopened.receipt?.id, one.receipt.id)
    const queued = await submit('reopen', reopened.updatedAt, randomUUID())
    assert.equal(queued.receipt?.attempt, 2)
    const response = await fetch(url + '/attempts?before=2')
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), [{ receipt: reopened.receipt, reply: null }])
  } finally {
    server.close()
    server.closeAllConnections()
    workspace.close()
  }
})

test('MCP receipt distinguishes a listing from a claim and archives replies before requeue', t => {
  const { store, restart } = fixture(t)
  const { id } = store.create({ ...draft(), reviewCopy: true, cloudSpeech: false, verification: {
    originalMs: 10, followUpMs: 50, recordingId: randomUUID(), note: 'Private follow-up',
    decision: 'pending', updatedAt: new Date().toISOString(),
  } })
  assert.equal(store.require(id).receipt, undefined)
  assert.deepEqual(store.attempts(id), [])
  const { connection, key } = store.connect('Local reviewer', 'Shop')
  const other = store.connect('Other project', 'Cart')
  const submission = { requestId: randomUUID(), payload: { action: 'share' } }
  const queued = store.change(id, row => { row.sendWhenReady = true }, submission)
  assert.equal(queued.receipt?.state, 'queued')
  assert.equal(queued.receipt?.access, 'queue')
  assert.equal(queued.receipt?.project, 'Shop')
  assert.equal(queued.receipt?.attempt, 1)
  assert.equal(store.shared(connection.id).length, 1)
  assert.equal(store.feedback(connection.id, id)?.status, 'queued')
  assert.equal(store.feedback(other.connection.id, id), undefined)
  assert.throws(() => store.updateFeedback(other.connection.id, id, 'in_progress'), /not found/)
  assert.equal(store.require(id).receipt?.claimedAt, undefined)
  const publicClaim = store.updateFeedback(connection.id, id, 'in_progress', undefined, 'queued', queued.updatedAt)
  for (const item of [publicClaim, store.feedback(connection.id, id)!, store.shared(connection.id)[0]]) {
    assert.equal(item.receipt, undefined)
    assert.equal(item.verification, undefined)
    assert.equal(item.reviewCopy, undefined)
    assert.equal(item.cloudSpeech, undefined)
  }
  const claimed = store.require(id)
  assert.equal(claimed.receipt?.id, queued.receipt?.id)
  assert.equal(claimed.receipt?.state, 'claimed')
  assert.equal(claimed.receipt?.claimedBy, 'Local reviewer')
  assert.equal(claimed.receipt?.claimedAt, claimed.updatedAt)
  assert.throws(() => store.updateFeedback(connection.id, id, 'resolved', 'Stale', 'queued'), /status changed/)
  store.updateFeedback(connection.id, id, 'in_progress', 'Review complete')
  const replied = store.require(id)
  assert.equal(replied.receipt?.state, 'replied')
  assert.ok(replied.receipt?.repliedAt)
  const reopened = restart()
  const replay = reopened.change(id, () => assert.fail('A retry must not requeue'), submission)
  assert.deepEqual(replay, replied)
  assert.throws(() => reopened.change(id, () => {}, { ...submission, payload: { action: 'reopen' } }), /already received/)
  const resolved = reopened.change(id, row => { row.status = 'resolved' })
  assert.equal(resolved.receipt?.state, 'resolved')
  const ownerReopened = reopened.change(id, row => { row.status = 'in_progress' })
  assert.deepEqual(ownerReopened.receipt?.claimedAt, claimed.receipt?.claimedAt)
  assert.equal(ownerReopened.receipt?.state, 'replied')
  assert.equal(ownerReopened.receipt?.attempt, 1)
  const next = reopened.change(id, row => { row.status = 'queued'; row.sharedAt = new Date().toISOString() })
  assert.equal(next.receipt?.attempt, 2)
  assert.equal(next.receipt?.claimedAt, undefined)
  assert.equal(next.reply, null)
  assert.equal(reopened.feedback(connection.id, id)?.reply, null)
  const withdrawn = reopened.change(id, row => { row.status = 'draft'; row.sharedAt = null })
  assert.equal(withdrawn.receipt?.state, 'withdrawn')
  assert.equal(reopened.feedback(connection.id, id), undefined)
  const attempts = reopened.attempts(id)
  assert.deepEqual(attempts.map(a => a.reply), [null, 'Review complete'])
  assert.ok(!JSON.stringify(attempts).includes(key))
  assert.ok(!JSON.stringify(attempts).includes('Private follow-up'))
  assert.throws(() => reopened.change(id, () => {}, submission), /already received/)
})

test('automatic destinations persist through preparation, failure and restart', t => {
  const { store, restart } = fixture(t)
  const waiting = store.create({ ...draft(), durationMs: 0, status: 'processing', sendWhenReady: true })
  assert.equal(waiting.receipt?.state, 'preparing')
  const ready = store.change(waiting.id, item => {
    item.durationMs = 500
    item.status = 'draft'
    item.transcriptState = 'pending'
  })
  assert.equal(ready.receipt?.state, 'preparing')
  assert.equal(ready.sharedAt, null)
  const sent = store.change(waiting.id, item => { item.transcriptState = 'silent' })
  assert.equal(sent.receipt?.state, 'queued')
  assert.equal(sent.receipt?.id, waiting.receipt?.id)
  const failed = store.create({ ...draft(), durationMs: 0, status: 'processing', sendWhenReady: true })
  store.change(failed.id, row => { row.sendWhenReady = false; row.status = 'failed' })
  const reopened = restart()
  assert.equal(reopened.require(failed.id).receipt?.state, 'failed')
  assert.equal(reopened.attempts(failed.id).length, 1)
  assert.equal(reopened.require(sent.id).receipt?.id, waiting.receipt?.id)
  assert.equal(reopened.attempts(sent.id).length, 1)
})

test('a stopped worker marks its current receipt failed and leaves a retry distinct', t => {
  const { store, restart } = fixture(t)
  const repo = store.linkRepo({ project: 'Shop', repo: '/synthetic/shop', apply: false, astra: true })
  const interrupted = store.create({
    ...draft(), status: 'processing', durationMs: 0,
    run: { state: 'waiting', repositoryId: repo.id, apply: false },
  })
  assert.equal(interrupted.receipt?.state, 'preparing')
  assert.equal(interrupted.receipt?.astra, true)
  const active = store.change(interrupted.id, item => {
    item.durationMs = 1000
    item.status = 'in_progress'
    item.run!.state = 'running'
  })
  assert.equal(active.receipt?.state, 'running')
  const recovered = restart()
  const agents = new Agents(recovered, true)
  agents.close()
  const stopped = recovered.require(active.id)
  assert.equal(stopped.receipt?.id, interrupted.receipt?.id)
  assert.equal(stopped.receipt?.state, 'failed')
  assert.match(stopped.run?.message ?? '', /worker stopped/)
  recovered.change(active.id, item => {
    item.status = 'in_progress'
    item.run = { state: 'waiting', repositoryId: repo.id, apply: false }
  })
  assert.deepEqual(recovered.attempts(active.id).map(row => row.receipt.state), ['queued', 'failed'])
})

test('history pages contain only their recording and deletion clears all retained replies', t => {
  const { store, dir } = fixture(t)
  const one = store.create(draft())
  const two = store.create(draft())
  const send = (id: string) => store.change(id, row => { row.status = 'queued'; row.sharedAt = new Date().toISOString() })
  send(two.id)
  for (let i = 0; i < ATTEMPTS_PER_PAGE + 2; i++) {
    send(one.id)
    store.change(one.id, row => { row.status = 'resolved' })
  }
  const newest = store.attempts(one.id)
  assert.equal(newest.length, ATTEMPTS_PER_PAGE)
  assert.equal(newest[0].receipt.attempt, ATTEMPTS_PER_PAGE + 2)
  const older = store.attempts(one.id, newest.at(-1)!.receipt.attempt)
  assert.deepEqual(older.map(row => row.receipt.attempt), [2, 1])
  assert.deepEqual(store.attempts(one.id, 1), [])
  store.delete(one.id)
  assert.throws(() => store.attempts(one.id), /not found/)
  const db = new DatabaseSync(join(dir, 'repro.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM handoffs').get()!.total, 1)
    assert.equal(store.attempts(two.id).length, 1)
  } finally { db.close() }
})

test('an earlier database keeps its original reply and diff without invalidating in-flight versions', t => {
  const { dir, restart } = fixture(t)
  const old = { ...draft(), run: { repositoryId: randomUUID(), apply: false, state: 'review', diff: '+legacy' }, reply: 'Previous work' }
  const db = new DatabaseSync(join(dir, 'repro.sqlite'))
  try {
    db.exec('DROP TABLE handoffs')
    db.prepare('INSERT INTO recordings (id,data) VALUES (?,?)').run(old.id, JSON.stringify(old))
  } finally { db.close() }
  const upgraded = restart()
  assert.equal(upgraded.require(old.id).updatedAt, old.updatedAt)
  const [original] = upgraded.attempts(old.id)
  assert.equal(original.reply, 'Previous work')
  assert.equal(original.run?.diff, '+legacy')
  assert.equal(original.receipt.state, 'replied')
  const same = restart()
  assert.deepEqual(same.attempts(old.id), [original])
  same.change(old.id, row => {
    row.run = undefined
    row.sendWhenReady = true
  })
  const { connection } = same.connect('Reader', old.project)
  assert.ok(!JSON.stringify(same.shared(connection.id)).includes('legacy'))
  assert.equal(same.feedback(connection.id, old.id)?.reply, null)
  assert.deepEqual(same.attempts(old.id)[1], original)
})
