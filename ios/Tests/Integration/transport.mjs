// Run from any working directory on a Mac with Xcode, Node and OpenSSL.
// Bind exclusively to loopback and use disposable credentials and a synthetic MP4.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ios = resolve(import.meta.dirname, '../..')
const clip = resolve(ios, '../public/example.mp4')
const tmp = await mkdtemp(join(tmpdir(), 'repro-transport-'))
const expected = await readFile(clip)
let server

try {
  const output = join(tmp, 'probe')
  await exec('swiftc', ['-parse-as-library', '-swift-version', '6', '-module-cache-path', join(tmp, 'modules'),
    'Shared/Recording.swift', 'Shared/Pairing.swift', 'App/Transport.swift',
    'Tests/Integration/TransportProbe.swift', '-o', output], { cwd: ios, timeout: 90000 })
  await writeFile(join(tmp, 'local.cnf'), [
    '[req]', 'prompt=no', 'distinguished_name=name', 'x509_extensions=server', '[name]', 'CN=Repro Transport Test',
    '[server]', 'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth', 'subjectAltName=IP:127.0.0.1',
  ].join('\n'))
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-sha256',
    '-config', 'local.cnf', '-keyout', 'server.key', '-out', 'server.crt'], { cwd: tmp, timeout: 10000 })
  const cert = await readFile(join(tmp, 'server.crt'))
  const tls = { cert, key: await readFile(join(tmp, 'server.key')) }
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase()
  const vinyl = { project: 'Vinyl', destination: 'codex', apply: false, astra: true }
  const storefront = { project: 'Storefront', destination: 'draft', apply: false, astra: false }
  const vinylToken = 'rc_' + 'C'.repeat(43)
  const storefrontToken = 'rc_' + 'D'.repeat(43)
  const grants = new Map([['Bearer ' + vinylToken, vinyl], ['Bearer ' + storefrontToken, storefront]])
  const visits = []
  let vinylChecks = 0
  let uploadPath
  const errors = []
  server = createServer(tls, async (req, res) => {
    try {
      const chunks = []
      for await (const bytes of req) chunks.push(bytes)
      const body = Buffer.concat(chunks)
      const auth = req.headers.authorization
      if (req.url === '/capture/pair') {
        visits.push(req.method + ' ' + req.url)
        assert.equal(body.length, 0)
        if (auth === 'Bearer pc_' + 'R'.repeat(43)) {
          res.writeHead(307, { Location: '/must-not-follow' }).end()
          return
        }
        if (auth === 'Bearer pc_' + 'L'.repeat(43)) {
          // A client that buffers the entire reply would hang here until the
          // request timeout. The server intentionally never sends the last chunk.
          res.writeHead(201, { 'Transfer-Encoding': 'chunked' })
          res.write(JSON.stringify({ token: vinylToken, ...vinyl }))
          res.write(' '.repeat(65537))
          return
        }
        if (auth === 'Bearer pc_' + 'B'.repeat(43)) {
          res.writeHead(201).end(JSON.stringify({ token: storefrontToken, ...storefront }))
          return
        }
        assert.equal(auth, 'Bearer pc_' + 'A'.repeat(43))
        res.writeHead(201).end(JSON.stringify({ token: vinylToken, ...vinyl }))
        return
      }
      const target = grants.get(auth)
      assert.ok(target, 'Expected a valid pairing credential')
      visits.push(target.project + ' ' + req.method + ' ' + req.url)
      if (req.url === '/capture') {
        const changed = target === vinyl && ++vinylChecks > 2
        res.writeHead(200).end(JSON.stringify(changed ? { ...target, apply: true } : target))
        return
      }
      assert.match(req.url, /^\/capture\/recordings\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
      uploadPath ??= req.url
      assert.equal(req.url, uploadPath)
      assert.equal(req.headers['content-type'], 'video/mp4')
      assert.equal(body.equals(expected), true)
      const meta = JSON.parse(Buffer.from(req.headers['x-repro-meta'], 'base64').toString('utf8'))
      assert.deepEqual(meta, { title: 'Cart', notes: 'Two copies 🛒', markers: [{ atMs: 4600, text: 'Tap +' }] })
      res.writeHead(202).end(JSON.stringify({ id: 'recording-' + target.project, project: target.project, destination: target.destination }))
    } catch (error) {
      errors.push(error)
      res.writeHead(400).end()
    }
  })
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  const origin = 'https://127.0.0.1:' + server.address().port
  await exec(output, [origin, pin, clip], { cwd: tmp, timeout: 30000 })
  assert.deepEqual(errors, [])
  assert.deepEqual(visits, [
    'POST /capture/pair', 'POST /capture/pair', 'POST /capture/pair', 'POST /capture/pair',
    'Vinyl GET /capture', 'Vinyl POST ' + uploadPath,
    'Storefront GET /capture', 'Storefront POST ' + uploadPath,
    'Vinyl GET /capture', 'Vinyl POST ' + uploadPath,
    'Vinyl GET /capture',
  ])
  console.log('Passed HTTPS pin, system trust, redirects, oversized replies, same-server pairings, streaming, scoped retries and destination changes.')
} finally {
  server?.closeAllConnections()
  server?.close()
  await rm(tmp, { recursive: true, force: true })
}
