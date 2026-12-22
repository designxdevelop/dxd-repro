import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from 'node:tls'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import { h264EncodeArgs } from '../server/media.ts'
import { Store } from '../server/store.ts'
import { CHUNK_SIZE, MAX_BYTES, type Device, type Repository, type Workspace } from '../shared/types.ts'
import { assertPrivateMode, canonicalPath, winBaseEnv, writeNodeStub } from './helpers.ts'

const exec = promisify(execFile)
const meta = { title: 'Cart 🛒', notes: 'After adding two items.', markers: [{ atMs: 230, text: 'Count', x: 0.2, y: 1 }] }
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const intent = { name: 'Test phone', project: 'General', destination: 'draft' }
const draft = { project: 'General', destination: 'draft', apply: false, astra: false }

async function until(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return
    await delay(40)
  }
  assert.fail('Timed out waiting for the capture service')
}

async function video(long = false) {
  const { stdout } = await exec('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=' + (long ? '1/901' : '4'),
    '-frames:v', '4', ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { encoding: 'buffer', timeout: 12_000, env: { PATH: process.env.PATH, ...winBaseEnv() } })
  return stdout
}

async function checkout(root: string, folder: string) {
  const path = join(root, folder)
  await exec('git', ['init', '--quiet', '--template=', path], {
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, ...winBaseEnv(), GIT_CONFIG_NOSYSTEM: '1' },
  })
  return canonicalPath(path)
}

type Target = { origin: string; host?: string; ca?: string }
type Options = { method?: string; headers?: Record<string, string>; token?: string; body?: Buffer | string }

async function send(target: Target, path: string, expected: number, options: Options = {}) {
  const request = target.ca ? https : http
  const req = request(target.origin + path, {
    ca: target.ca, agent: false, method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(target.host ? { Host: target.host } : {}),
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(10_000),
  })
  const response = once(req, 'response')
  req.end(options.body)
  const [result] = await response
  const parts = []
  for await (const chunk of result) parts.push(chunk)
  assert.equal(result.statusCode, expected, req.method + ' ' + path + ' returned ' + result.statusCode)
  const text = Buffer.concat(parts).toString()
  return { headers: result.headers, data: text && result.headers['content-type']?.includes('json') ? JSON.parse(text) : text }
}

async function pinned(origin: string, pin: string) {
  const url = new URL(origin)
  assert.equal(url.hostname, '127.0.0.1')
  // Inspect only the TLS handshake before trusting the leaf for subsequent HTTP requests.
  const socket = connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false })
  try {
    await once(socket, 'secureConnect')
    const leaf = socket.getPeerX509Certificate()
    assert.ok(leaf)
    assert.equal(createHash('sha256').update(leaf.raw).digest('hex'), pin)
    assert.equal(leaf.checkIP(url.hostname), url.hostname)
    return { origin, ca: leaf.toString() }
  } finally { socket.destroy() }
}

async function workspace(t: TestContext, hosted = false) {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-phone-')))
  const original = process.env
  // Never bind a physical interface, use an existing user profile, or run a real agent.
  const trace = join(root, 'agent-cwd')
  const stub = writeNodeStub(root, 'fake-codex', [
    "const fs = require('node:fs')",
    'fs.readFileSync(0)',
    'fs.writeFileSync(' + JSON.stringify(trace) + ', process.cwd())',
    "console.log('Reviewed synthetic clip')",
  ].join('\n'))
  process.env = {
    PATH: original.PATH, HOME: root, USERPROFILE: root, ...winBaseEnv(),
    NODE_TEST_CONTEXT: 'child-v8', REPRO_WHISPER_MODEL: 'off',
    REPRO_DEVICE_HOST: '127.0.0.1', REPRO_DEVICE_PORT: '0', REPRO_CODEX_BIN: stub,
  }
  const host = hosted ? 'repro.example.test' : undefined
  const password = hosted ? randomUUID() : undefined
  const config = { dataDir: root, publicOrigin: host ? 'https://' + host : undefined, password }
  const store = new Store(root)
  let app = createApp(config)
  let server = app.app.listen(0, '127.0.0.1')
  const close = () => { server.close(); server.closeAllConnections(); app.close() }
  t.after(async () => {
    close()
    store.close()
    process.env = original
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await once(server, 'listening')
  function owner() {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return { origin: 'http://127.0.0.1:' + address.port, host }
  }
  async function restart() {
    close()
    app = createApp(config)
    server = app.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }
  const headers = { 'Content-Type': 'application/json', 'X-Repro': '1', Cookie: '' }
  if (hosted) {
    const login = await send(owner(), '/api/login', 200, { body: JSON.stringify({ password }), headers })
    headers.Cookie = login.headers['set-cookie'][0].split(';')[0]
  }
  async function invite(data: object = intent, status = 201) {
    const reply = await send(owner(), '/api/devices', status, { body: JSON.stringify(data), headers })
    return reply.data as { device: Device; link: string }
  }
  async function pair(data: object = intent) {
    const { device, link } = await invite(data)
    assert.ok(device.expiresAt && Date.parse(device.expiresAt) - Date.parse(device.createdAt) <= 600_000)
    assert.equal(device.pairedAt, null)
    const url = new URL(link)
    assert.equal(url.protocol, 'repro:')
    assert.equal(url.host, 'pair')
    const query = url.searchParams
    assert.equal(query.get('v'), '1')
    const code = query.get('code')!
    const pin = query.get('pin')
    const origin = query.get('origin')!
    assert.match(code, /^pc_[A-Za-z0-9_-]{43}$/)
    if (hosted) { assert.equal(pin, null); assert.equal(origin, 'https://' + host) }
    else assert.match(pin!, /^[0-9a-f]{64}$/)
    const phone: Target = hosted ? owner() : await pinned(origin, pin!)
    const exchange = await send(phone, '/capture/pair', 201, { method: 'POST', token: code })
    const { token, ...route } = exchange.data
    assert.match(token, /^rc_[A-Za-z0-9_-]{43}$/)
    assert.equal(exchange.headers['cache-control'], 'no-store')
    return { phone, token: token as string, route, code, device, pin }
  }
  const list = async () => (await send(owner(), '/api/workspace', 200, { headers })).data as Workspace
  const revoke = async (id: string) => send(owner(), '/api/devices/' + id, 204, { method: 'DELETE', headers })
  const api = async (path: string, data: object, expected: number, method = 'POST') =>
    (await send(owner(), '/api/' + path, expected, { method, headers, body: JSON.stringify(data) })).data
  return { owner, root, store, invite, pair, list, revoke, restart, api, trace }
}

const recordingPath = (id: string) => '/capture/recordings/' + id
const upload = (id: string, bytes: Buffer, token: string, headers = {}) => ({
  path: recordingPath(id),
  options: { token, body: bytes, headers: { 'Content-Type': 'video/mp4', 'X-Repro-Meta': encode(meta), ...headers } },
})

test('opt-in loopback TLS pins a stable leaf, redacts credentials, resumes after restart and exposes no owner or MCP API', async t => {
  const w = await workspace(t)
  const cert = join(w.root, 'capture-tls.pem')
  assert.equal(existsSync(cert), false)
  await send(w.owner(), '/capture', 404)
  await w.invite({ ...intent, project: 'general' }, 400)
  await w.invite({ ...intent, repositoryId: randomUUID() }, 400)
  await w.invite({ ...intent, destination: 'codex' }, 400)
  assert.equal(existsSync(cert), false)
  const { phone, token, code, route, device, pin } = await w.pair()
  assert.deepEqual(route, draft)
  await assertPrivateMode(cert, 0o600)
  await send(phone, '/capture/pair', 401, { token: code, method: 'POST' })
  await send(phone, '/capture', 401, { token: code })
  await send(phone, '/capture', 401, { token: w.store.connect('MCP', 'General').key })
  await send(phone, '/capture', 403, { token, headers: { Origin: 'https://foreign.example.test' } })
  for (const path of ['/', '/api/workspace', '/mcp', '/media/' + randomUUID()]) await send(phone, path, 404, { token })
  await send(w.owner(), '/api/workspace', 403, { token })
  await send(w.owner(), '/mcp', 401, { token, method: 'POST' })
  assert.deepEqual((await send(phone, '/capture', 200, { token })).data, draft)
  const saved = await w.list()
  assert.equal(saved.devices.length, 1)
  assert.ok(saved.devices[0].pairedAt && saved.devices[0].lastUsedAt)
  assert.equal(saved.devices[0].expiresAt, null)
  for (const value of [code, token]) {
    assert.ok(!JSON.stringify(saved).includes(value))
    assert.ok(!(await readFile(join(w.root, 'devices.sqlite'))).includes(value))
  }
  process.env.REPRO_DEVICE_PORT = new URL(phone.origin).port
  await w.restart()
  await until(() => pinned(phone.origin, pin!).then(() => true, () => false))
  assert.deepEqual((await send(phone, '/capture', 200, { token })).data, draft)
  await w.revoke(device.id)
  assert.deepEqual((await w.list()).devices, [])
  await assert.rejects(send(phone, '/capture', 200, { token }), { code: 'ECONNREFUSED' })
})

test('hosted ingress accepts scoped retries exactly once, isolates duplicate UUIDs, and rejects unauthorized destinations', async t => {
  const w = await workspace(t, true)
  await w.api('repositories/batch', [{ project: 'General', repo: w.root }], 403)
  await w.invite({ ...intent, destination: 'codex', repositoryId: randomUUID() }, 403)
  const phone = await w.pair()
  const second = await w.pair({ ...intent, destination: 'mcp' })
  const bytes = await video()
  const id = randomUUID()
  const first = upload(id, bytes, phone.token)
  const queued = upload(id, bytes, second.token, { 'Content-Type': 'application/octet-stream' })
  const receipt = (await send(phone.phone, first.path, 202, first.options)).data
  assert.notEqual(receipt.id, id)
  assert.deepEqual(receipt, { id: receipt.id, project: 'General', destination: 'draft' })
  assert.deepEqual((await send(phone.phone, first.path, 202, first.options)).data, receipt)
  const forwarded = (await send(second.phone, queued.path, 202, queued.options)).data
  assert.notEqual(receipt.id, forwarded.id)
  await until(() => w.store.require(forwarded.id).status === 'queued')
  const item = w.store.require(receipt.id)
  assert.equal(item.status, 'draft')
  assert.equal(item.title, meta.title)
  assert.deepEqual(item.markers, meta.markers)
  assert.equal(item.sharedAt, null)
  assert.equal(item.source, 'screen')
  assert.equal(w.store.list().length, 2)
  const mcp = w.store.connect('Test agent', 'General')
  assert.deepEqual(w.store.shared(mcp.connection.id).map(item => item.id), [forwarded.id])
  await w.revoke(phone.device.id)
  await send(phone.phone, first.path, 401, first.options)
  await send(second.phone, '/capture', 200, { token: second.token })
  assert.equal(existsSync(join(w.root, 'capture-tls.pem')), false)
})

test('expired codes, invalid metadata, size violations and overlong videos cannot reach an agent', async t => {
  const w = await workspace(t, true)
  const expired = await w.invite()
  const db = new DatabaseSync(join(w.root, 'devices.sqlite'))
  db.prepare('UPDATE devices SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00Z', expired.device.id)
  db.close()
  await send(w.owner(), '/capture/pair', 401, { token: new URL(expired.link).searchParams.get('code')!, method: 'POST' })
  const { phone, token } = await w.pair({ ...intent, destination: 'mcp' })
  const bytes = Buffer.from('short')
  for (const bad of ['', '***', 'AA==', encode({}), encode({ ...meta, project: 'Other' }), encode({ ...meta, share: true }),
    encode({ ...meta, markers: [{ atMs: 0, text: '', x: .5 }] }),
    encode({ ...meta, markers: [{ atMs: 0, text: '', x: 1.01, y: 0 }] }),
    encode({ ...meta, markers: [{ atMs: -1, text: 'bad' }] }), encode({ ...meta, title: 'x'.repeat(161) }), 'A'.repeat(8004)]) {
    const input = upload(randomUUID(), bytes, token, { 'X-Repro-Meta': bad })
    await send(phone, input.path, 400, input.options)
  }
  const badType = upload(randomUUID(), bytes, token, { 'Content-Type': 'text/plain' })
  await send(phone, badType.path, 415, badType.options)
  const huge = upload(randomUUID(), bytes, token, { 'Content-Length': String(MAX_BYTES + 1) })
  await send(phone, huge.path, 413, huge.options)
  const invalidId = upload('not-a-uuid', bytes, token)
  await send(phone, invalidId.path, 400, invalidId.options)
  assert.equal(w.store.list().length, 0)
  const long = upload(randomUUID(), await video(true), token)
  const receipt = (await send(phone, long.path, 202, long.options)).data
  await until(() => w.store.require(receipt.id).status === 'failed')
  assert.match(w.store.require(receipt.id).error ?? '', /30 minutes/)
  assert.equal(w.store.require(receipt.id).sharedAt, null)
})

test('bulk connections validate every checkout, roll back project conflicts and persist only read-only bindings', async t => {
  const w = await workspace(t)
  const first = { project: 'Shop', repo: await checkout(w.root, 'shop web') }
  const second = { project: 'API', repo: await checkout(w.root, 'api') }
  const alias = join(w.root, 'alias')
  await symlink(first.repo, alias, process.platform === 'win32' ? 'junction' : undefined)
  const batch = (items: object[], status: number) => w.api('repositories/batch', items, status)
  await batch([], 400)
  await batch([first, { ...second, repo: join(w.root, 'missing') }], 400)
  await batch([first, { ...second, repo: alias }], 400)
  for (const extra of [{ apply: true }, { allowDirty: true }, { astra: true }]) {
    await batch([first, { ...second, ...extra }], 400)
  }
  await batch([first, { ...second, project: ' shop ' }], 409)
  assert.deepEqual(w.store.projects(), ['General'])
  assert.deepEqual(w.store.repositories(), [])

  const saved: Repository[] = await batch([{ ...first, repo: alias }, second], 201)
  assert.notEqual(saved[0].id, saved[1].id)
  assert.deepEqual(saved, [first, second].map((item, i) => ({ ...item, id: saved[i].id, apply: false })))
  await batch([{ project: 'Other', repo: await checkout(w.root, 'other') }, second], 409)
  await w.restart()
  const state = await w.list()
  assert.deepEqual(state.projects, ['General', 'Shop', 'API'])
  assert.deepEqual(state.repositories, saved)
})

test('routing a phone draft commits its edits and chosen checkout together or leaves the draft untouched', async t => {
  const w = await workspace(t)
  const [first, second]: Repository[] = await w.api('repositories/batch', [
    { project: 'General', repo: await checkout(w.root, 'first') },
    { project: 'Shop', repo: await checkout(w.root, 'second') },
  ], 201)
  const { phone, token } = await w.pair()
  const clip = upload(randomUUID(), await video(), token)
  const { id } = (await send(phone, clip.path, 202, clip.options)).data
  await until(() => w.store.require(id).status === 'draft')
  const path = 'recordings/' + id
  const original = w.store.require(id)
  const latest = await w.api(path, { metadata: { ...meta, project: first.project, notes: 'Saved elsewhere' } }, 200, 'PATCH')
  const metadata = {
    project: second.project, title: 'Checkout', notes: 'Review the total',
    markers: [{ atMs: original.durationMs + 1, text: 'Last frame' }, { atMs: 0, text: 'Start' }],
  }
  const edits = { metadata, expectedUpdatedAt: latest.updatedAt }
  await w.api(path + '/agent', { repositoryId: second.id, edits: { ...edits, expectedUpdatedAt: original.updatedAt } }, 409)
  await w.api(path + '/agent', { repositoryId: first.id, edits }, 409)
  await w.api(path + '/agent', { repositoryId: second.id, edits, apply: true }, 400)
  await w.api('repositories/' + first.id, { repo: await checkout(w.root, 'replacement') }, 200, 'PATCH')
  await w.api(path + '/agent', { repositoryId: first.id }, 409)
  assert.deepEqual(w.store.require(id), latest)
  assert.equal(existsSync(w.trace), false)

  await w.api(path + '/agent', { repositoryId: second.id, edits }, 202)
  await until(() => w.store.require(id).run?.state === 'review')
  const saved = w.store.require(id)
  assert.equal(saved.run?.repositoryId, second.id)
  assert.equal(saved.run?.apply, false)
  assert.equal(saved.sharedAt, null)
  assert.equal(saved.project, second.project)
  assert.equal(saved.title, metadata.title)
  assert.equal(saved.notes, metadata.notes)
  assert.deepEqual(saved.markers, [metadata.markers[1], { atMs: original.durationMs - 1, text: 'Last frame' }])
  assert.equal(await readFile(w.trace, 'utf8'), second.repo)
})

test('replacing a checkout invalidates its old ID and phone even when the project and permissions stay the same', async t => {
  const w = await workspace(t)
  const binding = w.store.linkRepo({ project: 'General', repo: await checkout(w.root, 'first'), apply: false })
  const grant = { ...intent, destination: 'codex', repositoryId: binding.id }
  const { phone, token } = await w.pair(grant)
  const path = 'repositories/' + binding.id
  const unchanged = await w.api(path, { model: 'custom' }, 200, 'PATCH')
  assert.equal(unchanged.id, binding.id)
  await send(phone, '/capture', 200, { token })
  const replacement = await w.api(path, { repo: await checkout(w.root, 'second') }, 200, 'PATCH')
  assert.notEqual(replacement.id, binding.id)
  assert.equal(replacement.apply, false)
  assert.deepEqual(w.store.repositories(), [replacement])
  await w.api(path, { apply: true }, 404, 'PATCH')
  await w.invite(grant, 409)
  await send(phone, '/capture', 409, { token })
  const blocked = upload(randomUUID(), Buffer.from('blocked'), token)
  await send(phone, blocked.path, 409, blocked.options)
  assert.deepEqual(w.store.list(), [])
  await w.pair({ ...grant, repositoryId: replacement.id })
})

test('Codex delivery pins its original repository and access mode, with a temporary stand-in agent', async t => {
  const w = await workspace(t)
  const binding = w.store.linkRepo({ project: 'General', repo: await checkout(w.root, 'checkout'), apply: false })
  const { phone, token, route } = await w.pair({ ...intent, destination: 'codex', repositoryId: binding.id })
  assert.deepEqual(route, { ...draft, destination: 'codex' })
  const item = upload(randomUUID(), await video(), token)
  const receipt = (await send(phone, item.path, 202, item.options)).data
  await until(() => w.store.require(receipt.id).run?.state === 'review')
  assert.equal(w.store.require(receipt.id).reply, 'Reviewed synthetic clip')
  assert.equal(w.store.require(receipt.id).sharedAt, null)
  w.store.unlinkRepo(binding.id)
  w.store.linkRepo({ project: 'General', repo: binding.repo, apply: true })
  await send(phone, '/capture', 409, { token })
  const again = upload(randomUUID(), await video(), token)
  await send(phone, again.path, 409, again.options)
  assert.equal(w.store.list().length, 1)
})

test('revocation interrupts a stream, rejects concurrent sends and clears partial files', async t => {
  const w = await workspace(t, true)
  const { phone, token, device } = await w.pair({ ...intent, destination: 'mcp' })
  const request = http(phone.origin + recordingPath(randomUUID()), {
    method: 'POST', agent: false, headers: {
      Host: phone.host, Authorization: 'Bearer ' + token, 'Content-Type': 'video/mp4', 'X-Repro-Meta': encode(meta),
    },
  })
  const finished = new Promise<number>(resolve => {
    request.on('response', res => { res.resume(); resolve(res.statusCode!) })
    request.on('error', () => resolve(0))
  })
  request.write(Buffer.alloc(CHUNK_SIZE + 1))
  const media = join(w.root, 'media')
  await until(async () => (await readdir(media)).length === 1)
  const second = upload(randomUUID(), Buffer.from('more'), token)
  await send(phone, second.path, 429, second.options)
  await w.revoke(device.id)
  assert.ok([0, 401].includes(await finished))
  request.destroy()
  assert.deepEqual(await readdir(media), [])
  assert.deepEqual(w.store.list(), [])
})
