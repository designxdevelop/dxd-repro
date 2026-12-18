import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createApp } from '../server/app.ts'
import { PluginInstaller, pluginSetup } from '../server/plugin.ts'
import { RequestError, Store } from '../server/store.ts'
import { assertPrivateMode, canonicalPath, cleanup, trySymlinkFile, winBaseEnv, writeNodeStub } from './helpers.ts'

async function profile(t: TestContext) {
  const home = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-plugin-setup-')))
  const env = {
    ...winBaseEnv(), HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), PATH: join(home, 'bin'),
    TMPDIR: home, TEMP: home, TMP: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local'),
    REPRO_CODEX_BIN: 'codex', REPRO_WHISPER_MODEL: 'off', REPRO_PASSWORD: 'not-for-installer',
    REPRO_TOKEN: 'rp_' + 'A'.repeat(43), REPRO_URL: 'https://example.invalid/mcp',
    NODE_OPTIONS: '--invalid-if-inherited',
  }
  const previous = Object.keys(env).map(name => [name, process.env[name]] as const)
  Object.assign(process.env, env)
  cleanup(t, async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  assert.equal(homedir(), home)
  await mkdir(env.CODEX_HOME, { mode: 0o700 })
  await mkdir(env.PATH)
  // PATH contains only the command stub. Both the installer and its MCP handshake are real.
  writeNodeStub(env.PATH, 'codex', `
    const fs = require('node:fs')
    const { join } = require('node:path')
    const home = process.env.HOME || process.env.USERPROFILE
    if (process.env.CODEX_HOME !== join(home, '.codex') || process.env.REPRO_PASSWORD || process.env.REPRO_TOKEN || process.env.REPRO_URL) process.exit(1)
    const args = process.argv.slice(2).join(' ')
    if (args.includes('rp_')) process.exit(1)
    const root = process.cwd()
    const commands = {
      'plugin marketplace list --json': { marketplaces: [] },
      ['plugin marketplace add ' + root + ' --json']: { marketplaceName: 'repro-local', installedRoot: root },
      'plugin add repro@repro-local --json': { pluginId: 'repro@repro-local' },
    }
    if (!commands[args]) process.exit(1)
    fs.appendFileSync(join(home, 'calls'), args + '\\n')
    if (fs.existsSync(join(home, 'fail'))) {
      console.error('private child diagnostics')
      process.exit(1)
    }
    console.log(JSON.stringify(commands[args]))
  `)
  const dataDir = join(home, 'workspace')
  const store = new Store(dataDir)
  cleanup(t, () => store.close())
  const installer = new PluginInstaller(store, false, true)
  const folder = join(home, '.config', 'repro')
  const file = join(folder, 'connection.json')
  const calls = join(home, 'calls')
  return { home, dataDir, folder, file, store, installer, calls }
}

async function localWorkspace(t: TestContext, dataDir: string) {
  const site = createApp({ dataDir })
  const server = site.app.listen(0, '127.0.0.1')
  cleanup(t, () => {
    server.close()
    server.closeAllConnections()
    site.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

test('one local install creates one scoped key and rejects concurrent and subsequent installs', async t => {
  const { dataDir, file, store, installer, calls } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  const project = store.ensureProject('Checkout')
  assert.equal(installer.state, 'available')
  const duplicate = new PluginInstaller(store, false, true)
  const [result, conflict] = await Promise.allSettled([
    installer.install(project, origin), duplicate.install('General', origin),
  ])
  assert.equal(result.status, 'fulfilled')
  assert.equal(conflict.status, 'rejected')
  assert.ok(conflict.reason instanceof RequestError && conflict.reason.status === 409)
  assert.equal(result.value.name, 'Codex plugin')
  assert.equal(result.value.project, project)
  assert.ok(result.value.lastUsedAt)
  assert.deepEqual(store.connections(), [result.value])
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.url, origin + '/mcp')
  assert.equal(store.authenticate(saved.token), result.value.id)
  await assertPrivateMode(file, 0o600)
  assert.ok(!JSON.stringify(result.value).includes(saved.token))
  assert.equal(installer.state, 'configured')
  await assert.rejects(installer.install('General', origin), { status: 409 })
  assert.equal(store.connections().length, 1)
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 3)
})

test('a failed install revokes only its own key, hides logs and allows a fresh attempt', async t => {
  const { home, dataDir, store, file, installer, calls } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  store.connect('Existing', null)
  const prior = store.connections()
  const fail = join(home, 'fail')
  await writeFile(fail, '')
  await assert.rejects(installer.install('General', origin), error => {
    assert.ok(error instanceof RequestError && error.status === 502)
    assert.match(error.message, /npm run plugin:install/)
    assert.doesNotMatch(error.message, /rp_|private child|marketplace|diagnostics/)
    return true
  })
  assert.equal((await readFile(calls, 'utf8')).trim(), 'plugin marketplace list --json')
  assert.deepEqual(store.connections(), prior)
  assert.equal(existsSync(file), false)
  assert.equal(installer.state, 'available')
  await rm(fail)
  assert.equal((await installer.install('General', origin)).project, 'General')
  assert.equal(store.connections().length, 2)
})

test('the local setup endpoint requires explicit owner confirmation and responds without credentials', async t => {
  const { dataDir, file, store, calls } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  function request(confirmInstall?: boolean, owner = true) {
    const headers = new Headers({ 'Content-Type': 'application/json', Origin: origin })
    if (owner) headers.set('X-Repro', '1')
    return fetch(origin + '/api/plugin', {
      method: 'POST', headers, body: JSON.stringify({ project: 'General', confirmInstall }),
    })
  }
  assert.equal((await request(true, false)).status, 403)
  assert.equal((await request()).status, 400)
  assert.equal((await request(false)).status, 400)
  assert.deepEqual(store.connections(), [])
  assert.equal(existsSync(calls), false)
  const installed = await request(true)
  assert.equal(installed.status, 201)
  const response = await installed.text()
  const { token } = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(!response.includes(token))
  assert.equal(JSON.parse(response).id, store.authenticate(token))
  const workspace = await fetch(origin + '/api/workspace').then(res => res.text())
  assert.equal(JSON.parse(workspace).plugin, 'configured')
  assert.ok(!workspace.includes(token))
})

test('an owner can reconnect a revoked plugin key for a new project without exposing either key', async t => {
  const { dataDir, file, store, calls } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  const project = store.ensureProject('Mobile')
  const request = (project: string, confirmReplace?: boolean) => fetch(origin + '/api/plugin', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Repro': '1' },
    body: JSON.stringify({ project, confirmInstall: true, confirmReplace }),
  })
  assert.equal((await request(project, true)).status, 409)
  assert.equal((await request('General')).status, 201)
  const previous = JSON.parse(await readFile(file, 'utf8'))
  store.revoke(store.connections()[0].id)
  assert.equal((await request(project)).status, 409)
  assert.equal((await request(project, false)).status, 400)
  assert.deepEqual(store.connections(), [])
  const result = await request(project, true)
  assert.equal(result.status, 201)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const body = await result.text()
  assert.equal(JSON.parse(body).project, project)
  assert.equal(JSON.parse(body).id, store.authenticate(saved.token))
  assert.equal(store.authenticate(previous.token), undefined)
  assert.equal(store.connections().length, 1)
  assert.equal(saved.url, origin + '/mcp')
  await assertPrivateMode(file, 0o600)
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 6)
  assert.ok(!body.includes(saved.token) && !body.includes(previous.token))
})

test('failed replacements preserve the existing connection and refuse another endpoint before calling Codex', async t => {
  const { home, dataDir, file, store, installer, calls } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  const original = await installer.install('General', origin)
  const previous = await readFile(file, 'utf8')
  await writeFile(join(home, 'fail'), '')
  await assert.rejects(installer.install('General', origin, true), { status: 502 })
  assert.equal(await readFile(file, 'utf8'), previous)
  assert.deepEqual(store.connections(), [original])
  const before = await readFile(calls, 'utf8')
  const remote = JSON.stringify({ url: 'https://another.invalid/mcp', token: 'rp_' + 'Q'.repeat(43) })
  await writeFile(file, remote)
  await assert.rejects(installer.install('General', origin, true), { status: 409 })
  assert.equal(await readFile(calls, 'utf8'), before)
  assert.equal(await readFile(file, 'utf8'), remote)
  assert.deepEqual(store.connections(), [original])
})

test('hosted workspaces, unavailable CLIs, invalid origins and unknown projects never issue keys', async t => {
  const { store, installer, calls } = await profile(t)
  const origin = 'http://127.0.0.1:4319'
  const hosted = new PluginInstaller(store, true, true)
  const manual = new PluginInstaller(store, false, false)
  assert.equal(hosted.state, 'manual')
  assert.equal(manual.state, 'manual')
  await assert.rejects(hosted.install('General', origin), { status: 403 })
  await assert.rejects(manual.install('General', origin), { status: 503 })
  await assert.rejects(installer.install('Unlisted', origin), { status: 400 })
  for (const invalid of ['invalid', 'https://example.test', 'http://localhost.example.test', origin + '/mcp', origin + '?x=1', 'http://u@localhost:4319']) {
    await assert.rejects(installer.install('General', invalid), { status: 403 })
  }
  assert.deepEqual(store.connections(), [])
  assert.equal(existsSync(calls), false)
})

test('a dangling symlink or unrecognized file counts as configured and remains untouched', async t => {
  const { home, folder, file, store, installer, calls } = await profile(t)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (await trySymlinkFile(join(home, 'missing'), file)) {
    assert.equal(installer.state, 'configured')
    assert.equal(pluginSetup(true, true), 'manual')
    await assert.rejects(installer.install('General', 'http://localhost:4319'), { status: 409 })
    await assert.rejects(installer.install('General', 'http://localhost:4319', true), { status: 502 })
    await rm(file)
  }
  await writeFile(file, 'other config')
  assert.equal(installer.state, 'configured')
  await assert.rejects(installer.install('General', 'http://[::1]:4319'), { status: 409 })
  await assert.rejects(installer.install('General', 'http://[::1]:4319', true), { status: 502 })
  assert.equal(await readFile(file, 'utf8'), 'other config')
  assert.deepEqual(store.connections(), [])
  assert.equal(existsSync(calls), false)
})

test('installer supports All projects (null) for multi-repository workflows', async t => {
  const { dataDir, file, store, installer } = await profile(t)
  const origin = await localWorkspace(t, dataDir)
  const created = await installer.install(null, origin)
  assert.equal(created.project, null)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(store.authenticate(saved.token), created.id)
})
