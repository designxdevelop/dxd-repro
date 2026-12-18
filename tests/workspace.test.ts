import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import { CHUNK_SIZE, MAX_BYTES, MAX_DURATION_MS, MAX_MARKERS, type Recording, type Workspace } from '../shared/types.ts'
import { assertPrivateMode } from './helpers.ts'

const metadata = {
  title: 'Stale cart count',
  project: 'General',
  notes: 'Remove the last item.',
  markers: [{ atMs: 5000, text: ' End ' }, { atMs: 75, text: 'Start' }],
}

async function syntheticScreen() {
  const { stdout } = await promisify(execFile)('ffmpeg', [
    '-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=192x120:rate=5:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=420:duration=1',
    '-c:v', 'libvpx', '-threads:v', '1', '-c:a', 'libopus', '-f', 'webm', '-live', '1', 'pipe:1',
  ], { encoding: 'buffer', timeout: 15_000 })
  return stdout
}

async function workspace(t: TestContext, password?: string) {
  const dataDir = await mkdtemp(join(tmpdir(), 'repro-owner-'))
  const model = process.env.REPRO_WHISPER_MODEL
  const executable = process.env.REPRO_CODEX_BIN
  process.env.REPRO_WHISPER_MODEL = 'off'
  process.env.REPRO_CODEX_BIN = join(dataDir, 'no-agent')
  const config = { dataDir, password }
  let app = createApp(config)
  let server = app.app.listen(0, '127.0.0.1')
  function close() {
    server.close()
    server.closeAllConnections()
    app.close()
  }
  t.after(async () => {
    close()
    if (model === undefined) delete process.env.REPRO_WHISPER_MODEL
    else process.env.REPRO_WHISPER_MODEL = model
    if (executable === undefined) delete process.env.REPRO_CODEX_BIN
    else process.env.REPRO_CODEX_BIN = executable
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await once(server, 'listening')
  async function restart() {
    close()
    app = createApp(config)
    server = app.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }
  function origin() {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return 'http://127.0.0.1:' + address.port
  }
  async function request(path: string, init: RequestInit = {}, expected = 200) {
    const response = await fetch(origin() + path, { ...init, signal: AbortSignal.timeout(10_000) })
    assert.equal(response.status, expected, (init.method || 'GET') + ' ' + path + ' returned ' + response.status)
    return response
  }
  function write(path: string, body?: unknown, expected = 200, method = 'POST', cookie = '') {
    return request('/api/' + path, {
      method, headers: { 'X-Repro': '1', 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    }, expected)
  }
  async function upload(id: string, offset: number, bytes: Uint8Array, expected = 200) {
    const response = await request('/api/uploads/' + id + '?offset=' + offset, {
      method: 'PUT', headers: { 'X-Repro': '1', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    }, expected)
    return response.json() as Promise<{ offset: number }>
  }
  async function read(cookie = ''): Promise<Workspace> {
    return (await request('/api/workspace', { headers: { Cookie: cookie } })).json()
  }
  async function ready(id: string) {
    const signal = AbortSignal.timeout(15_000)
    while (true) {
      const item = (await read()).recordings.find(item => item.id === id)
      assert.ok(item, 'Expected saved recording ' + id)
      if (item.status !== 'processing') return item
      await delay(25, undefined, { signal })
    }
  }
  return { dataDir, origin, request, read, write, upload, ready, restart }
}

test('a second server cannot recover or start jobs in an active workspace', async t => {
  const { dataDir, read, restart } = await workspace(t)
  assert.throws(() => createApp({ dataDir }), /already open/)
  assert.equal((await read()).authenticated, true)
  await restart()
  assert.equal((await read()).authenticated, true)
})

test('workspace sign-in rotates the session, protects mutations and invalidates the cookie on logout', async t => {
  const password = randomUUID()
  const { read, request, write } = await workspace(t, password)
  const signedOut = { authenticated: false, requiresPassword: true }
  assert.deepEqual(await read(), signedOut)
  await write('projects', { name: 'No access' }, 401)
  await request('/api/uploads/' + randomUUID(), {}, 401)
  await write('login', { password: 'incorrect' }, 401)
  const login = await write('login', { password })
  const setCookie = login.headers.get('set-cookie')!
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  const cookie = setCookie.split(';')[0]
  assert.equal((await read(cookie)).authenticated, true)
  await write('projects', { name: '   Storefront  ' }, 200, 'POST', cookie)
  const again = await write('login', { password }, 200, 'POST', cookie)
  const rotated = again.headers.get('set-cookie')!.split(';')[0]
  assert.notEqual(rotated, cookie)
  assert.deepEqual(await read(cookie), signedOut)
  assert.deepEqual((await read(rotated)).projects, ['General', 'Storefront'])
  await write('logout', {}, 200, 'POST', rotated)
  assert.deepEqual(await read(rotated), signedOut)
  await write('projects', { name: 'Denied' }, 401, 'POST', rotated)
})

test('owner routes reject foreign origins, invalid hosts, unmarked writes and bearer credentials', async t => {
  const { read, origin, request, write } = await workspace(t)
  const page = await request('/api/workspace', { headers: { Origin: origin() } })
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin')
  await request('/api/workspace', { headers: { Origin: 'https://example.invalid' } }, 403)
  await request('/api/workspace', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403)
  const badHost = get(origin() + '/api/workspace', { headers: { Host: 'example.invalid' } })
  const [response] = await once(badHost, 'response')
  response.resume()
  assert.equal(response.statusCode, 403)
  await request('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'Denied' }) }, 403)
  // A cross-site form must never be able to pop the native folder picker.
  await request('/api/repositories/pick', { method: 'POST', body: '{}' }, 403)
  await request('/api/projects', {
    method: 'POST', headers: { 'X-Repro': '1', 'Content-Type': 'application/json' }, body: '{',
  }, 400)
  await write('projects', { name: 'bad\nproject' }, 400)
  await write('connections', { name: 'Agent', project: 'Unknown' }, 400)
  const { key, connection } = await (await write('connections', { name: 'Agent', project: 'General' }, 201)).json()
  await request('/api/workspace', { headers: { Authorization: 'Bearer ' + key } }, 403)
  const view = await read()
  assert.deepEqual(view.projects, ['General'])
  assert.equal(view.folderPicker, process.platform === 'darwin' || process.platform === 'win32')
  assert.equal(view.connections[0].id, connection.id)
  assert.ok(!JSON.stringify(view).includes(key))
  await write('connections/' + connection.id, undefined, 204, 'DELETE')
  assert.deepEqual((await read()).connections, [])
})

test('resumable uploads reject gaps, stale bytes and limits without corrupting the offset', async t => {
  const { request, upload, write, dataDir, restart } = await workspace(t)
  const id = randomUUID()
  const url = '/api/uploads/' + id
  const bytes = Buffer.from('first')
  await request('/api/uploads/not-a-uuid', {}, 400)
  await upload(id, -1, bytes, 400)
  await upload(id, 0.5, bytes, 400)
  await upload(id, 0, Buffer.alloc(0), 400)
  await upload(id, 0, Buffer.alloc(CHUNK_SIZE + 1), 413)
  await upload(id, MAX_BYTES, bytes, 413)
  await upload(id, 1, bytes, 409)
  assert.deepEqual(await (await request(url)).json(), { offset: 0, completed: false })
  const retries = await Promise.all([upload(id, 0, bytes), upload(id, 0, bytes)])
  assert.deepEqual(retries, [{ offset: 5 }, { offset: 5 }])
  await upload(id, 0, Buffer.from('wrong'), 409)
  await upload(id, 6, bytes, 409)
  await restart()
  assert.deepEqual(await (await request(url)).json(), { offset: 5, completed: false })
  assert.deepEqual(await upload(id, 5, Buffer.from('last')), { offset: 9 })
  await write('uploads/' + id + '/complete', { ...metadata, source: 'upload', share: false, bytes: 8 }, 409)
  await write('uploads/' + id, undefined, 204, 'DELETE')
  assert.ok(!existsSync(join(dataDir, 'media', id)))
  assert.deepEqual(await (await request(url)).json(), { offset: 0, completed: false })
})

test('draft playback, markers, sharing and project boundaries survive a restart', { timeout: 30_000 }, async t => {
  const { dataDir, read, request, upload, write, ready, restart } = await workspace(t)
  const id = '123abcde-0000-4000-8000-abcd12345678'
  const bytes = await syntheticScreen()
  const path = 'recordings/' + id
  const complete = 'uploads/' + id + '/complete'
  const input = { ...metadata, source: 'screen', share: false, bytes: bytes.length }
  const patch = async (update: unknown, expected = 200): Promise<Recording> =>
    (await write(path, update, expected, 'PATCH')).json()
  const { key } = await (await write('connections', { name: 'General only', project: 'General' }, 201)).json()
  const media = (expected: number) => request('/media/' + id, { headers: { Authorization: 'Bearer ' + key } }, expected)

  await upload(id, 0, bytes.subarray(0, 128))
  await upload(id, 128, bytes.subarray(128))
  await write(complete, { ...input, status: 'resolved' }, 400)
  await write(complete, input, 202)
  await write(complete, input, 202)
  await write(complete, { ...input, share: true }, 202)
  await upload(id, bytes.length, bytes, 409)
  await write('uploads/' + id, undefined, 409, 'DELETE')
  const draft = await ready(id)
  assert.equal(draft.status, 'draft', draft.error ?? '')
  assert.equal(draft.hasAudio, true)
  assert.equal(draft.transcriptState, 'unavailable')
  assert.deepEqual(draft.markers, [{ atMs: 75, text: 'Start' }, { atMs: draft.durationMs - 1, text: 'End' }])
  assert.equal((await read()).recordings.length, 1)
  assert.equal((await (await request('/api/uploads/' + id)).json()).completed, true)
  await media(404)
  const poster = await request('/api/' + path + '/poster')
  assert.equal(poster.headers.get('content-type'), 'image/jpeg')
  assert.equal(Buffer.from(await poster.arrayBuffer()).readUInt16BE(), 0xffd8)
  const download = await request('/api/' + path + '/video?download=1')
  assert.match(download.headers.get('content-disposition')!, /attachment.*Stale cart count\.mp4/)
  // A supplementary Unicode letter straddles the filename truncation point.
  await patch({ metadata: { ...metadata, title: 'a'.repeat(99) + '𝗔' } })
  const unicode = await request('/api/' + path + '/video?download=1')
  assert.match(unicode.headers.get('content-disposition')!, /attachment/)
  await request('/api/' + path + '/source', {}, 404)
  for (const markers of [
    [{ atMs: -1, text: 'Invalid' }], [{ atMs: MAX_DURATION_MS + 1, text: '' }],
    [{ atMs: 0, text: 'x'.repeat(501) }], Array(MAX_MARKERS + 1).fill({ atMs: 0, text: '' }),
  ]) await patch({ metadata: { ...metadata, markers } }, 400)
  await patch({ action: 'resolve' }, 409)
  const shared = await patch({ action: 'share', metadata: { ...metadata, notes: '  Updated notes  ' } })
  assert.equal(shared.notes, 'Updated notes')
  assert.equal(shared.status, 'queued')
  assert.ok(shared.sharedAt)
  await patch({ action: 'share' }, 409)
  await patch({ metadata: { ...metadata, project: 'Other' } }, 409)
  assert.deepEqual((await read()).projects, ['General'])
  await restart()
  assert.equal((await read()).recordings[0].notes, 'Updated notes')
  // On case-insensitive filesystems both spellings refer to the same media directory.
  await write('uploads/' + id.toUpperCase(), undefined, 409, 'DELETE')
  assert.equal((await media(200)).headers.get('content-type'), 'video/mp4')
  assert.equal((await patch({ action: 'resolve' })).status, 'resolved')
  assert.equal((await patch({ action: 'reopen' })).status, 'queued')
  const withdrawn = await patch({ action: 'withdraw' })
  assert.equal(withdrawn.status, 'draft')
  assert.equal(withdrawn.sharedAt, null)
  await media(404)
  assert.equal((await patch({ action: 'share', metadata: { ...metadata, project: 'Other' } })).project, 'Other')
  await media(404)
  await write(path, undefined, 204, 'DELETE')
  assert.deepEqual((await read()).recordings, [])
  assert.ok(!existsSync(join(dataDir, 'media', id)))
  await request('/api/' + path + '/video', {}, 404)
})

test('a bad clip fails privately and does not stop the next background submission', { timeout: 30_000 }, async t => {
  const { read, request, upload, write, ready } = await workspace(t)
  const bad = randomUUID()
  const good = randomUUID()
  const { key } = await (await write('connections', { name: 'Agent', project: null }, 201)).json()
  for (const [id, bytes] of [[bad, Buffer.from('damaged media')], [good, await syntheticScreen()]] as const) {
    await upload(id, 0, bytes)
    await write('uploads/' + id + '/complete', { ...metadata, source: 'upload', share: true, bytes: bytes.length }, 202)
  }
  const failed = await ready(bad)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.sharedAt, null)
  assert.ok(failed.error)
  const headers = { Authorization: 'Bearer ' + key }
  await request('/media/' + bad, { headers }, 404)
  assert.equal((await ready(good)).status, 'queued')
  await request('/media/' + good, { headers }, 200)
  await write('recordings/' + bad + '/retry', {})
  assert.equal((await ready(bad)).status, 'failed')
  await write('recordings/' + bad, undefined, 204, 'DELETE')
  assert.deepEqual((await read()).recordings.map(item => item.id), [good])
})

test('settings, preferences, and recording handoff persist privately without leaking secrets', async t => {
  const { dataDir, read, request, upload, write, ready } = await workspace(t)
  const apiKey = 'sk-workspace-private-secret'
  const settingsRes = await (await write('settings', {
    openaiApiKey: apiKey,
    openAiTranscription: true,
    codexBin: '',
  }, 200, 'PATCH')).json()
  assert.equal(settingsRes.astra, true)
  assert.equal(settingsRes.settings.openaiKeySource, 'settings')
  assert.equal(settingsRes.settings.openAiTranscription, true)
  assert.ok(!JSON.stringify(settingsRes).includes(apiKey))

  const settingsFile = join(dataDir, 'settings.json')
  await assertPrivateMode(settingsFile, 0o600)
  assert.match(await readFile(settingsFile, 'utf8'), new RegExp(apiKey))

  const ws = await read()
  assert.equal(ws.astra, true)
  assert.equal(ws.settings.openaiKeySource, 'settings')
  assert.ok(!JSON.stringify(ws).includes(apiKey))

  await write('projects', { name: 'Storefront' })
  const prefs = await (await write('preferences', {
    project: 'Storefront',
    delivery: { Storefront: 'mcp' },
  }, 200, 'PATCH')).json()
  assert.equal(prefs.workspaceId, ws.workspaceId)
  assert.equal(prefs.project, 'Storefront')
  assert.deepEqual(prefs.delivery, { Storefront: 'mcp' })
  await write('preferences', { project: 'Missing' }, 400, 'PATCH')

  const id = randomUUID()
  const bytes = await syntheticScreen()
  await upload(id, 0, bytes)
  await write('uploads/' + id + '/complete', { ...metadata, project: 'Storefront', source: 'screen', share: false, bytes: bytes.length }, 202)
  await ready(id)

  const handoff = await (await request('/api/recordings/' + id + '/handoff')).json() as {
    prompt: string; videoPath: string; framePaths: string[]
  }
  assert.match(handoff.prompt, /# Bug report: Stale cart count/)
  assert.match(handoff.prompt, /Remove the last item/)
  assert.ok(handoff.videoPath.endsWith('video.mp4'))
  assert.ok(handoff.framePaths.length > 0 && handoff.framePaths.every(p => existsSync(p)))
  assert.ok(!handoff.prompt.includes(apiKey))
})
