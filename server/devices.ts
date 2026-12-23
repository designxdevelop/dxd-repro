import { createHash, createPrivateKey, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express, { type ErrorRequestHandler, type Express, type Request, type Response } from 'express'
import { z } from 'zod'
import { CHUNK_SIZE, MAX_BYTES, type Device } from '../shared/types.ts'
import type { Agents } from './agents.ts'
import { execCommand } from './exec.ts'
import { findExecutable } from './media.ts'
import type { Recordings } from './recordings.ts'
import { identifier, metadataSchema, nameSchema, now, RequestError, type Store } from './store.ts'

const pairing = z.strictObject({
  name: nameSchema, project: nameSchema, destination: z.enum(['draft', 'codex', 'mcp']), repositoryId: identifier.optional(),
})
const annotations = metadataSchema.omit({ project: true }).extend({
  notes: metadataSchema.shape.notes.default(''), markers: metadataSchema.shape.markers.default([]),
})
const codeLifetime = 10 * 60_000
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const secret = (prefix: 'pc' | 'rc') => prefix + '_' + randomBytes(32).toString('base64url')
const unauthorized = () => new RequestError(401, 'Invalid or expired device credential.')
const changed = () => new RequestError(409, 'The capture destination is unavailable. Check the connection in Repro.')
const columns = 'id,name,project,destination,apply,astra,createdAt,pairedAt,lastUsedAt,expiresAt'
type Grant = Device & { repositoryId: string | null }
type Endpoint = { origin: string; pin?: string }
type Upload = { id: string; req: Request; res: Response }
type Row = Record<string, unknown>

function device(row: Row): Device {
  const { repositoryId: _, ...publicFields } = row
  return { ...publicFields, apply: Boolean(row.apply), astra: Boolean(row.astra) } as Device
}

function destination({ project, destination, apply, astra }: Device) {
  return { project, destination, apply, astra }
}

function privateIP(host: string) {
  return isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
}

function lanAddress() {
  const requested = process.env.REPRO_DEVICE_HOST
  // A test worker must opt in to *loopback* explicitly. Never select a real LAN interface for it.
  if (requested === '127.0.0.1') return requested
  if (process.env.NODE_TEST_CONTEXT || process.env.TEST_WORKER_INDEX || process.env.NODE_ENV === 'test') {
    throw new RequestError(400, 'Device tests require REPRO_DEVICE_HOST=127.0.0.1.')
  }
  if (requested) {
    if (privateIP(requested)) return requested
    throw new RequestError(400, 'Set REPRO_DEVICE_HOST to a private IPv4 address on this computer.')
  }
  const interfaces = Object.entries(networkInterfaces())
    .filter(([name]) => !/^(?:utun|tun|tap|bridge|docker|veth|vmnet|vbox|virbr|awdl|tailscale|wg)/i.test(name))
    .sort(([a], [b]) => Number(b === 'en0') - Number(a === 'en0'))
  for (const [, addresses] of interfaces) {
    const address = addresses?.find(item => !item.internal && privateIP(item.address))
    if (address) return address.address
  }
  throw new RequestError(503, 'Join a private Wi-Fi network or set REPRO_DEVICE_HOST to the LAN address.')
}

async function certificate(root: string, ip: string) {
  const path = join(root, 'capture-tls.pem')
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 32_768 || (process.getuid && (info.mode & 0o077))) throw new Error()
    const pem = await readFile(path)
    const cert = new X509Certificate(pem)
    if (cert.checkIP(ip) && cert.checkPrivateKey(createPrivateKey(pem)) &&
        Date.parse(cert.validTo) > Date.now() + codeLifetime) return pem
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RequestError(503, 'Check the private Repro capture certificate and its file permissions.')
    }
  }
  const openssl = findExecutable('openssl')
  if (!openssl) throw new RequestError(503, 'Install OpenSSL to pair a phone over Wi-Fi.')
  const dir = await mkdtemp(join(root, '.capture-'))
  try {
    // A config file also works with the LibreSSL command shipped on macOS.
    await writeFile(join(dir, 'request.cnf'), [
      '[req]', 'prompt=no', 'distinguished_name=dn', 'x509_extensions=server',
      '[dn]', 'CN=Repro Capture', '[server]', 'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth', 'subjectAltName=IP:' + ip,
    ].join('\n') + '\n', { mode: 0o600 })
    const sslEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH }
    if (process.platform === 'win32') {
      for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
        if (process.env[name]) sslEnv[name] = process.env[name]
      }
    }
    await execCommand(openssl, [
      'req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-sha256', '-days', '365',
      '-config', 'request.cnf', '-out', 'leaf.pem', '-keyout', 'key.pem',
    ], { cwd: dir, timeout: 15_000, env: sslEnv })
    const pem = Buffer.concat([await readFile(join(dir, 'leaf.pem')), await readFile(join(dir, 'key.pem'))])
    await writeFile(join(dir, 'bundle.pem'), pem, { mode: 0o600 })
    await rename(join(dir, 'bundle.pem'), path)
    return pem
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function metadata(req: Request) {
  const encoded = req.get('X-Repro-Meta')
  if (!encoded || encoded.length > 8000) throw new RequestError(400, 'Provide recording metadata up to 8000 base64 characters.')
  try {
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw new Error()
    return annotations.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } catch {
    throw new RequestError(400, 'Invalid recording metadata.')
  }
}

/** Dedicated write-only credentials. Neither a phone nor a pairing code is an owner or MCP credential. */
export class Devices {
  private db: DatabaseSync
  private active = new Map<string, Upload>()
  private endpoint?: Promise<Endpoint>
  private listener?: Server
  private generation = 0
  private expiry?: NodeJS.Timeout
  private closed = false
  private channel: string

  constructor(
    private store: Store, private jobs: Recordings, private agents: Agents, private publicOrigin?: string,
  ) {
    if (publicOrigin) {
      const url = URL.parse(publicOrigin)
      if (!url || url.protocol !== 'https:' || url.origin !== publicOrigin) throw new Error('Use an HTTPS public origin.')
    }
    this.channel = publicOrigin ?? 'lan'
    this.db = new DatabaseSync(join(store.root, 'devices.sqlite'))
    this.db.exec(`
      PRAGMA secure_delete=ON;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, project TEXT NOT NULL, destination TEXT NOT NULL, repositoryId TEXT,
        apply INTEGER NOT NULL, astra INTEGER NOT NULL, createdAt TEXT NOT NULL, pairedAt TEXT, lastUsedAt TEXT,
        expiresAt TEXT, channel TEXT NOT NULL, digest TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS receipts (
        device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, upload TEXT NOT NULL,
        recording TEXT NOT NULL UNIQUE, done INTEGER NOT NULL, PRIMARY KEY(device, upload)
      );
    `)
    this.expire()
    if (!publicOrigin && this.hasDevices()) {
      void this.start().catch(() => {
        if (!this.closed) console.warn('Repro phone capture is offline. Check the Wi-Fi address and port, then pair again.')
      })
    }
  }

  list(): Device[] {
    return this.db.prepare('SELECT ' + columns + ' FROM devices WHERE expiresAt IS NULL OR expiresAt>? ORDER BY rowid DESC')
      .all(now()).map(device)
  }

  private hasDevices() {
    return !!this.db.prepare('SELECT 1 FROM devices WHERE channel=? AND (expiresAt IS NULL OR expiresAt>?) LIMIT 1')
      .get(this.channel, now())
  }

  private expire() {
    clearTimeout(this.expiry)
    this.db.prepare('DELETE FROM devices WHERE expiresAt<=?').run(now())
    const next = this.db.prepare('SELECT MIN(expiresAt) AS expires FROM devices').get()?.expires
    if (typeof next === 'string') {
      this.expiry = setTimeout(() => this.expire(), Math.min(codeLifetime, Math.max(1, Date.parse(next) - Date.now())))
      this.expiry.unref()
    }
    if (!this.hasDevices()) this.stop()
  }

  private check(grant: Grant) {
    if (!this.store.projects().includes(grant.project)) throw changed()
    if (grant.destination !== 'codex') return
    if (this.publicOrigin || !grant.repositoryId) throw changed()
    const repo = this.store.repositories().find(row => row.id === grant.repositoryId && row.project === grant.project)
    if (!repo || repo.apply !== grant.apply || !!repo.astra !== grant.astra) throw changed()
    try { this.agents.plan(repo.id, repo.project) } catch { throw changed() }
  }

  async pair(data: unknown) {
    const input = pairing.parse(data)
    if (!this.store.projects().includes(input.project)) throw new RequestError(400, 'Choose an existing project.')
    if ((input.destination === 'codex') !== !!input.repositoryId) {
      throw new RequestError(400, 'Choose a repository only for a Codex destination.')
    }
    if (input.destination === 'codex' && this.publicOrigin) {
      throw new RequestError(403, 'Pair a Codex destination on the local machine.')
    }
    const repo = this.store.repositories().find(row => row.id === input.repositoryId)
    const createdAt = now()
    const item: Device = {
      id: randomUUID(), name: input.name, project: input.project, destination: input.destination,
      apply: !!repo?.apply, astra: !!repo?.astra, createdAt, pairedAt: null, lastUsedAt: null,
      expiresAt: new Date(Date.parse(createdAt) + codeLifetime).toISOString(),
    }
    const grant = { ...item, repositoryId: input.repositoryId ?? null }
    this.check(grant)
    const { origin, pin } = this.publicOrigin ? { origin: this.publicOrigin, pin: undefined } : await this.start()
    try {
      if (this.closed) throw new RequestError(503, 'Repro is shutting down.')
      this.check(grant)
      const code = secret('pc')
      this.db.prepare('INSERT INTO devices (' + columns + ',repositoryId,channel,digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(item.id, item.name, item.project, item.destination, Number(item.apply), Number(item.astra),
          item.createdAt, null, null, item.expiresAt, grant.repositoryId, this.channel, digest(code))
      this.expire()
      const link = new URL('repro://pair')
      link.search = new URLSearchParams({ v: '1', origin, code, ...(pin ? { pin } : {}) }).toString()
      return { device: item, link: link.href }
    } catch (error) {
      if (!this.closed && !this.hasDevices()) this.stop()
      throw error
    }
  }

  revoke(id: string) {
    id = identifier.parse(id)
    this.db.prepare('DELETE FROM devices WHERE id=?').run(id)
    const upload = this.active.get(id)
    if (upload) this.abort(id, upload)
    this.expire()
  }

  private start() {
    if (this.endpoint) return this.endpoint
    const generation = ++this.generation
    this.endpoint = this.listen(generation).catch(error => {
      if (generation === this.generation) this.endpoint = undefined
      if (error instanceof RequestError) throw error
      throw new RequestError(503, 'Could not start phone capture. Check OpenSSL, the Wi-Fi address and REPRO_DEVICE_PORT.')
    })
    return this.endpoint
  }

  private async listen(generation: number): Promise<Endpoint> {
    const host = lanAddress()
    const port = Number(process.env.REPRO_DEVICE_PORT ?? 4320)
    if (!Number.isInteger(port) || port < (host === '127.0.0.1' ? 0 : 1) || port > 65535) {
      throw new RequestError(400, 'Set REPRO_DEVICE_PORT to a valid TCP port.')
    }
    const pem = await certificate(this.store.root, host)
    if (this.closed || generation !== this.generation) throw new Error()
    const app = express()
    app.disable('x-powered-by')
    const server = createServer({
      cert: pem, key: pem, minVersion: 'TLSv1.2', requestTimeout: 30 * 60_000, headersTimeout: 10_000,
    }, app)
    server.maxConnections = 24
    server.setTimeout(60_000)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    if (!address || typeof address === 'string' || this.closed || generation !== this.generation) { server.close(); throw new Error() }
    this.listener = server
    const url = new URL('https://' + host + ':' + address.port)
    this.routes(app, url.host)
    app.use((_req, res) => { res.status(404).end() })
    server.on('error', () => this.stop())
    return { origin: url.origin, pin: digest(new X509Certificate(pem).raw) }
  }

  /** Hosted capture runs behind the existing HTTPS reverse proxy. The local owner port never mounts these routes. */
  mount(app: Express) {
    if (this.publicOrigin) this.routes(app, new URL(this.publicOrigin).host)
  }

  private authenticate(req: Request, pairing: boolean) {
    const token = req.get('Authorization')?.match(/^Bearer ((?:pc|rc)_[A-Za-z0-9_-]{43})$/)?.[1]
    if (!token?.startsWith(pairing ? 'pc_' : 'rc_')) throw unauthorized()
    const row = this.db.prepare('SELECT ' + columns + ',repositoryId FROM devices WHERE channel=? AND digest=?')
      .get(this.channel, digest(token))
    if (!row || (pairing ? !row.expiresAt || String(row.expiresAt) <= now() : !row.pairedAt)) throw unauthorized()
    const grant = { ...device(row), repositoryId: row.repositoryId as string | null }
    this.check(grant)
    return grant
  }

  private routes(app: Express, host: string) {
    const router = express.Router()
    router.use((req, res, next) => {
      res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      if (this.closed || req.get('Host') !== host || req.get('Origin') || req.get('Sec-Fetch-Site')) {
        throw new RequestError(403, 'Use a paired Repro capture client.')
      }
      if (req.get('Content-Encoding') || req.url.includes('?') || !['GET', 'POST'].includes(req.method)) {
        throw new RequestError(400, 'Invalid capture request.')
      }
      next()
    })
    router.post('/pair', (req, res) => {
      if (req.get('Transfer-Encoding') || Number(req.get('Content-Length'))) throw new RequestError(400, 'Use an empty pairing request.')
      const grant = this.authenticate(req, true)
      const token = secret('rc')
      // No await between checking the one-time digest and replacing it with the device credential.
      const at = now()
      const update = this.db.prepare('UPDATE devices SET digest=?,pairedAt=?,expiresAt=NULL WHERE id=? AND expiresAt>?')
        .run(digest(token), at, grant.id, at)
      if (!update.changes) throw unauthorized()
      res.status(201).json({ token, ...destination(grant) })
    })
    router.get('/', (req, res) => {
      const grant = this.authenticate(req, false)
      this.db.prepare('UPDATE devices SET lastUsedAt=? WHERE id=?').run(now(), grant.id)
      res.json(destination(grant))
    })
    router.post('/recordings/:id', async (req, res) => {
      const grant = this.authenticate(req, false)
      const upload = identifier.parse(req.params.id)
      if (!req.is(['video/mp4', 'application/octet-stream'])) throw new RequestError(415, 'Send an MP4 recording.')
      if (Number(req.get('Content-Length')) > MAX_BYTES) throw new RequestError(413, 'Recordings may be at most 1 GiB.')
      const fields = metadata(req)
      const id = await this.receive(req, res, grant, upload, fields)
      res.status(202).json({ id, project: grant.project, destination: grant.destination })
    })
    router.use((_req, res) => { res.status(404).end() })
    const errors: ErrorRequestHandler = (error, req, res, _next) => {
      if (res.headersSent || res.destroyed) return
      const safe = error instanceof RequestError ? error : error instanceof z.ZodError || error instanceof URIError
        ? new RequestError(400, 'Invalid recording ID.') : new RequestError(500, 'Repro could not save the recording.')
      if (!req.complete) res.set('Connection', 'close')
      if (safe.status === 429) res.set('Retry-After', '3')
      res.status(safe.status).json({ error: safe.message })
    }
    router.use(errors)
    app.use('/capture', router)
  }

  private async receive(req: Request, res: Response, grant: Grant, upload: string, fields: z.infer<typeof annotations>) {
    const previous = this.db.prepare('SELECT recording,done FROM receipts WHERE device=? AND upload=?').get(grant.id, upload)
    const id = previous ? String(previous.recording) : randomUUID()
    const duplicate = previous && (previous.done || this.store.get(id))
    if (this.active.has(grant.id) || this.active.size >= 4) {
      throw new RequestError(429, 'Another recording is uploading. Retry in a moment.')
    }
    if (!previous) this.db.prepare('INSERT INTO receipts VALUES (?,?,?,0)').run(grant.id, upload, id)
    else if (!duplicate) this.jobs.remove(id) // Restart an interrupted transfer from byte zero.
    const task = { id, req, res }
    this.active.set(grant.id, task)
    const expire = setTimeout(() => req.destroy(), 30 * 60_000)
    req.setTimeout(60_000)
    try {
      let offset = 0
      let held = 0
      const buffer = Buffer.allocUnsafe(duplicate ? 0 : CHUNK_SIZE)
      // Batch socket fragments before jobs.append, which syncs each chunk to disk.
      for await (const part of req.iterator({ destroyOnReturn: false })) {
        if (this.active.get(grant.id) !== task) throw unauthorized()
        if (offset + held + part.length > MAX_BYTES) throw new RequestError(413, 'Recordings may be at most 1 GiB.')
        if (duplicate) { offset += part.length; continue } // Drain retries without writing new media.
        for (let start = 0; start < part.length;) {
          const length = Math.min(buffer.length - held, part.length - start)
          part.copy(buffer, held, start, start + length)
          held += length
          start += length
          if (held === buffer.length) {
            offset = this.jobs.append(id, offset, buffer)
            held = 0
          }
        }
      }
      if (this.active.get(grant.id) !== task) throw unauthorized()
      if (!req.complete || !offset && !held) throw new RequestError(400, 'Send a complete, nonempty recording.')
      this.authenticate(req, false) // Revocation and binding changes also apply to a stream already in flight.
      if (duplicate) return id
      if (held) offset = this.jobs.append(id, offset, buffer.subarray(0, held))
      this.jobs.complete(id, { ...fields, project: grant.project, bytes: offset, source: 'screen',
        share: grant.destination === 'mcp', repositoryId: grant.repositoryId ?? undefined })
      this.db.prepare('UPDATE receipts SET done=1 WHERE device=? AND upload=?').run(grant.id, upload)
      this.db.prepare('UPDATE devices SET lastUsedAt=? WHERE id=?').run(now(), grant.id)
      return id
    } finally {
      clearTimeout(expire)
      if (this.active.get(grant.id) === task) {
        this.active.delete(grant.id)
        if (!duplicate && !this.store.get(id)) {
          this.jobs.remove(id)
          this.db.prepare('DELETE FROM receipts WHERE device=? AND upload=?').run(grant.id, upload)
        }
      }
    }
  }

  private abort(device: string, task: Upload) {
    this.active.delete(device)
    task.res.status(401).set('Connection', 'close').json({ error: 'Device disconnected.' })
    task.req.destroy()
    if (!this.store.get(task.id)) this.jobs.remove(task.id)
  }

  private stop() {
    this.generation++
    this.listener?.close()
    this.listener?.closeAllConnections()
    this.listener = undefined
    this.endpoint = undefined
  }

  close() {
    this.closed = true
    clearTimeout(this.expiry)
    this.stop()
    for (const [device, task] of this.active) this.abort(device, task)
    this.db.close()
  }
}
