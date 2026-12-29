import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createApp } from '../server/app.ts'
import { findExecutable } from '../server/exec.ts'
import { canonicalPath, writeNodeStub } from './helpers.ts'

async function fixture(t: TestContext, hosted = false) {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro setup-')))
  const dataDir = join(root, 'workspace')
  const trace = join(root, 'calls')
  const cli = (code: number) => writeNodeStub(root, 'fake-' + code, `
    const args = process.argv.slice(2)
    require('node:fs').appendFileSync(${JSON.stringify(trace)}, args.join(' ') + '\\n')
    if (args.join(' ') !== 'login status' || process.env.REPRO_TOKEN || process.env.OPENAI_API_KEY ||
      process.env.REPRO_OPENAI_API_KEY || process.env.CODEX_HOME !== ${JSON.stringify(join(root, 'codex'))}) process.exit(7)
    console.log('Do not return this private CLI output.')
    console.error('Do not return this private error.')
    process.exitCode = ${code}
  `)
  const overrides = {
    REPRO_CODEX_BIN: cli(0), CODEX_HOME: join(root, 'codex'), HOME: root,
    REPRO_WHISPER_MODEL: 'off', REPRO_TOKEN: 'private', REPRO_OPENAI_API_KEY: 'private', OPENAI_API_KEY: 'private',
    PATH: process.env.PATH ?? process.env.Path ?? '',
  }
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  const app = createApp({ dataDir, dev: !hosted, publicOrigin: hosted ? 'https://workspace.test' : undefined })
  const server = app.app.listen(0, '127.0.0.1')
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    app.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port + '/api/'
  const headers = { 'X-Repro': '1', 'Content-Type': 'application/json' }
  function post(body: object, extra: Record<string, string> = {}, path = 'diagnostics', method = 'POST') {
    return fetch(url + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) })
  }
  async function check(project = 'General') {
    const response = await post({ project })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  return { url, post, root, check, dataDir, trace, cli }
}

test('diagnostics decode and export a sample, check only login status and leave no recording', async t => {
  const { check, trace, url, dataDir, post, cli } = await fixture(t)
  assert.equal(existsSync(trace), false)
  const result = await check()
  assert.deepEqual(result, { media: 'ready', repository: 'none', codex: 'signed-in' })
  assert.equal(await readFile(trace, 'utf8'), 'login status\n')
  assert.deepEqual((await (await fetch(url + 'workspace')).json()).recordings, [])
  assert.deepEqual(await readdir(join(dataDir, 'media')), [])
  for (const [code, status] of [[1, 'sign-in-needed'], [2, 'unknown']] as const) {
    assert.equal((await post({ codexBin: cli(code) }, {}, 'settings', 'PATCH')).status, 200)
    assert.deepEqual(await check(), { ...result, codex: status })
  }
})

test('a decoder-only media installation reports the failed edit separately', async t => {
  const { root, check } = await fixture(t)
  const ffmpeg = findExecutable('ffmpeg')
  assert.ok(ffmpeg)
  writeNodeStub(root, 'ffmpeg', `
    const args = process.argv.slice(2)
    if (args.some(value => value.includes('drawbox='))) process.exit(1)
    const result = require('node:child_process').spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: 'inherit' })
    process.exit(result.status ?? 1)
  `)
  process.env.PATH = root + delimiter + process.env.PATH
  assert.equal((await check()).media, 'edit-failed')
})

test('diagnostics check the approved Git folder and respect the clean checkout setting', async t => {
  const { root, check, post } = await fixture(t)
  const repo = join(root, 'Shop')
  execFileSync('git', ['init', '--quiet', '--template=', repo])
  const response = await post({ repo, project: 'Shop', apply: true }, {}, 'repositories')
  assert.equal(response.status, 201)
  assert.equal((await check('Shop')).repository, 'edit')
  await writeFile(join(repo, 'local.txt'), 'Private changes')
  assert.equal((await check('Shop')).repository, 'check-changes')
  const { id } = await response.json()
  assert.equal((await post({ allowDirty: true }, {}, 'repositories/' + id, 'PATCH')).status, 200)
  assert.equal((await check('Shop')).repository, 'edit')
  assert.equal((await post({ apply: false }, {}, 'repositories/' + id, 'PATCH')).status, 200)
  assert.equal((await check('Shop')).repository, 'review')
  await rename(repo, repo + '-moved')
  assert.equal((await check('Shop')).repository, 'inaccessible')
  assert.equal((await check()).repository, 'none')
  assert.equal((await post({ codexBin: join(root, 'absent') }, {}, 'settings', 'PATCH')).status, 200)
  process.env.PATH = root
  assert.equal((await check('Shop')).repository, 'git-missing')
})

test('missing tools and denied requests do not accidentally invoke the user’s CLI', async t => {
  const { root, trace, check, post, url } = await fixture(t)
  assert.equal((await fetch(url + 'diagnostics', { method: 'POST' })).status, 403)
  assert.equal((await post({ project: 'General' }, { Authorization: 'Bearer ignored' })).status, 403)
  assert.equal((await post({ project: 'General' }, { 'X-Repro-Workspace': 'another' })).status, 409)
  assert.equal((await post({ project: 'General', repo: root })).status, 400)
  assert.equal((await post({ project: 'Unknown' })).status, 400)
  assert.equal((await post({ codexBin: join(root, 'absent') }, {}, 'settings', 'PATCH')).status, 200)
  process.env.PATH = root
  assert.deepEqual(await check(), { media: 'missing', repository: 'none', codex: 'missing' })
  assert.equal(existsSync(trace), false)
})

test('hosted diagnostics never probe the server’s own credentials or repository', async t => {
  const { url, trace } = await fixture(t, true)
  const req = request(url + 'diagnostics', { method: 'POST', headers: {
    Host: 'workspace.test', 'X-Repro': '1', 'Content-Type': 'application/json',
  } })
  req.end(JSON.stringify({ project: 'General' }))
  const [res] = await once(req, 'response')
  res.resume()
  assert.equal(res.statusCode, 403)
  assert.equal(existsSync(trace), false)
})
