import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server/app.ts'
import type { Workspace } from '../shared/types.ts'

test('a failed conversion keeps its original downloadable only by the owner, even after retry', { timeout: 30_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'repro-original-'))
  const password = randomUUID()
  const app = createApp({ dataDir, password })
  const server = app.app.listen(0, '127.0.0.1')
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    app.close()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const id = randomUUID()
  const recording = origin + '/api/recordings/' + id
  const upload = origin + '/api/uploads/' + id
  const original = recording + '/original'
  const headers = { 'X-Repro': '1', 'Content-Type': 'application/json', Cookie: '' }
  const post = (url: string, value: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(value) })
  const login = await post(origin + '/api/login', { password })
  headers.Cookie = login.headers.get('set-cookie')!.split(';')[0]
  const { key } = await (await post(origin + '/api/connections', { name: 'Agent', project: null })).json()
  const agent = { headers: { Authorization: 'Bearer ' + key } }
  const owner = { headers: { Cookie: headers.Cookie } }
  async function failed() {
    while (true) {
      const workspace: Workspace = await (await fetch(origin + '/api/workspace', owner)).json()
      const [item] = workspace.recordings
      if (item.status !== 'processing') {
        assert.equal(item.status, 'failed')
        assert.equal(item.sharedAt, null)
        return item
      }
      await delay(25, undefined, { signal: t.signal })
    }
  }
  async function checkDownload(bytes: Buffer, ext: string) {
    const response = await fetch(original, owner)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename=original.' + ext)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  }

  const damaged = Buffer.from('incomplete video')
  const sent = await fetch(upload + '?offset=0', {
    method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: damaged,
  })
  assert.equal(sent.status, 200)
  assert.equal((await fetch(original, owner)).status, 404)
  assert.equal((await post(upload + '/complete', {
    title: 'Do not use this title.exe', project: 'General', notes: '', markers: [],
    source: 'screen', share: true, bytes: damaged.length,
  })).status, 202)
  assert.equal((await failed()).originalAvailable, true)
  assert.equal((await fetch(original)).status, 401)
  assert.equal((await fetch(original, agent)).status, 403)
  assert.equal((await fetch(origin + '/media/' + id + '/original', agent)).status, 404)
  await checkDownload(damaged, 'bin')
  assert.equal((await post(recording + '/retry', {})).status, 200)
  assert.equal((await failed()).originalAvailable, true)
  await checkDownload(damaged, 'bin')

  const source = join(dataDir, 'media', id, 'source')
  for (const [ext, bytes] of [
    ['mp4', Buffer.from('000000186674797069736f6d', 'hex')],
    ['mov', Buffer.from('000000146674797071742020', 'hex')],
    ['webm', Buffer.from('1a45dfa39f4282847765626d', 'hex')],
  ] as const) {
    await writeFile(source, bytes)
    await checkDownload(bytes, ext)
  }
  await rm(source)
  assert.equal((await failed()).originalAvailable, false)
  assert.equal((await fetch(original, owner)).status, 404)
})
