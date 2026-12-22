import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { assertPrivateMode, canonicalPath, cleanup, trySymlinkFile, winBaseEnv, writeNodeStub } from './helpers.ts'

const root = resolve(import.meta.dirname, '..')
const key = 'rp_' + 'A'.repeat(43)
const replacement = 'rp_' + 'B'.repeat(43)
const url = 'http://127.0.0.1:4319/mcp'

async function fixture(t: TestContext) {
  const home = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-install-')))
  cleanup(t, () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const dir = join(home, '.config', 'repro')
  const file = join(dir, 'connection.json')
  const fetchStub = join(home, 'fetch.mjs')
  const log = join(home, 'calls')
  const mode = join(home, 'mode')
  await writeFile(mode, 'ok')
  await writeFile(log, '')
  // The SDK performs a real initialization and discovery against in-memory HTTP responses.
  await writeFile(fetchStub, `
    import { appendFileSync, readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const homeDir = process.env.HOME || process.env.USERPROFILE
    const mode = readFileSync(join(homeDir, 'mode'), 'utf8')
    globalThis.fetch = async (url, init) => {
      const header = new Headers(init.headers).get('authorization')
      if (!['Bearer ${key}', 'Bearer ${replacement}'].includes(header) || init.redirect !== 'error') throw Error('Unsafe fetch')
      if (init.method === 'GET') return new Response(null, { status: 405 })
      const { id, method, params } = JSON.parse(init.body)
      appendFileSync(join(homeDir, 'calls'), method + ' ' + url + '\\n')
      if (mode === 'unauthorized') return new Response(header, { status: 401 })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      const names = ['open_repro', 'list_feedback', 'get_feedback', 'update_feedback']
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'repro', version: '1' } }
        : { tools: (mode === 'missing' ? [] : names).map(name => ({ name, inputSchema: { type: 'object' } })) }
      return Response.json({ jsonrpc: '2.0', id, result })
    }
  `)
  // This is the only program on PATH. No real Codex configuration or credentials can be used.
  writeNodeStub(home, 'codex', `
    const fs = require('node:fs')
    const { join } = require('node:path')
    const home = process.env.HOME || process.env.USERPROFILE
    const mode = fs.readFileSync(join(home, 'mode'), 'utf8')
    const args = process.argv.slice(2).join(' ')
    fs.appendFileSync(join(home, 'calls'), args + '\\n')
    if (process.env.REPRO_TOKEN || process.env.REPRO_URL || process.env.CODEX_HOME !== join(home, 'codex-home')) process.exit(9)
    const root = process.cwd()
    const market = { name: 'repro-local', root, marketplaceSource: { sourceType: 'local', source: root } }
    if (mode === 'collision') market.marketplaceSource.source = home
    if (args === 'plugin marketplace list --json') {
      console.log(JSON.stringify({ marketplaces: mode === 'ok' ? [] : [market] }))
    } else if (args === 'plugin marketplace add ' + root + ' --json') {
      console.log(JSON.stringify({ marketplaceName: market.name, installedRoot: mode === 'other' ? home : root }))
    } else if (args === 'plugin add repro@repro-local --json') {
      if (mode === 'failure') { console.error('secret: ${replacement}'); process.exit(1) }
      console.log(JSON.stringify({ pluginId: 'repro@repro-local' }))
    } else process.exit(2)
  `)

  async function run(args: string[] = [], env: Record<string, string> = {}, source = { root, node: process.execPath }) {
    const result = await promisify(execFile)(source.node, ['--import', pathToFileURL(fetchStub).href, join(source.root, 'scripts/install-plugin.mjs'), ...args], {
      cwd: home,
      timeout: 12_000,
      env: { ...winBaseEnv(), HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, CODEX_HOME: join(home, 'codex-home'), PATH: home, ...env },
    }).then(({ stdout, stderr }) => ({ code: 0, text: stdout + stderr }),
      error => ({ code: error.code, text: error.stdout + error.stderr }))
    const calls = (await readFile(log, 'utf8')).trim()
    await writeFile(log, '')
    assert.doesNotMatch(result.text + calls, /rp_[AB]{43}/)
    return { ...result, calls }
  }
  return { home, dir, file, run, mode: (value: string) => writeFile(mode, value) }
}

test('a cached Mac plugin launches with the original app runtime, even without node on PATH',
  { skip: process.platform !== 'darwin', timeout: 25_000 }, async t => {
    const { home, file, run, mode } = await fixture(t)
    const contents = join(home, 'Repro Test.app/Contents')
    const workspace = join(contents, 'Resources/Workspace')
    const node = join(contents, 'Helpers/node')
    await mkdir(join(contents, 'Helpers'), { recursive: true })
    await mkdir(join(workspace, 'scripts'), { recursive: true })
    await mkdir(join(workspace, 'plugins/repro'), { recursive: true })
    await copyFile(join(root, 'plugins/repro/plugin.json'), join(workspace, 'plugins/repro/plugin.json'))
    await copyFile(process.execPath, node, constants.COPYFILE_FICLONE)
    await copyFile(join(root, 'scripts/install-plugin.mjs'), join(workspace, 'scripts/install-plugin.mjs'))
    await symlink(join(root, 'node_modules'), join(workspace, 'node_modules'))
    const cache = join(home, 'plugin cache')
    await cp(join(root, 'plugins/repro'), cache, { recursive: true })
    const config = JSON.parse(await readFile(join(cache, 'mcp.macos.json'), 'utf8')).mcpServers.repro
    assert.equal(config.command, 'sh', 'Codex ignores absolute command paths in plugin manifests.')
    await symlink('/bin/sh', join(home, 'sh'))
    const args = config.args.map((arg: string) => arg.replaceAll('${PLUGIN_ROOT}', cache))
    const source = { root: workspace, node }
    const first = await run([], { REPRO_TOKEN: key }, source)
    assert.equal(first.code, 0, first.text)
    await mode('refresh')
    const changed = await run(['--replace'], { REPRO_TOKEN: replacement, REPRO_URL: url, REPRO_LOCAL_INSTALL: '1' }, source)
    assert.equal(changed.code, 0, changed.text)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { url, token: replacement, macNode: node })
    const env = { HOME: home, TMPDIR: home, PATH: home }
    const client = new Client({ name: 'mac-launcher-test', version: '1' })
    try {
      await client.connect(new StdioClientTransport({ command: config.command, args, env, cwd: home }))
      assert.equal(client.getServerVersion()?.name, 'repro')
      const { tools } = await client.listTools()
      assert.equal(tools.length, 10)
      assert.deepEqual(tools.find(tool => tool.name === 'start_screen_recording')?._meta?.ui, { visibility: ['app'] })
      const open = tools.find(tool => tool.name === 'open_repro')
      assert.equal(open?.title, 'Repro')
      assert.deepEqual(open._meta?.['openai/ui'], { entrypoints: [{type:'global'}, {type:'thread'}] })
      assert.match(open.icons?.[0].src ?? '', /^data:image\/svg\+xml;base64,/)
      const page = await client.readResource({ uri: 'ui://repro/inbox.html' })
      assert.equal(page.contents[0].mimeType, 'text/html;profile=mcp-app')
      assert.ok(!JSON.stringify([tools, page]).includes(replacement))
    } finally {
      await client.close()
    }
    await chmod(file, 0o644)
    await assert.rejects(promisify(execFile)(config.command, args, { env, cwd: home, timeout: 3000 }), (error: { stderr: string }) => {
      assert.match(error.stderr, /original Mac app/)
      assert.doesNotMatch(error.stderr, /rp_[AB]{43}/)
      return true
    })
  })

test('installer verifies MCP before registering the checkout, writes a private key and refreshes in place', async t => {
  const { dir, file, run, mode } = await fixture(t)
  const first = await run([], { REPRO_TOKEN: key })
  assert.equal(first.code, 0, first.text)
  assert.deepEqual(first.calls.split('\n'), [
    `initialize ${url}`, `notifications/initialized ${url}`, `tools/list ${url}`,
    'plugin marketplace list --json', `plugin marketplace add ${root} --json`, 'plugin add repro@repro-local --json',
  ])
  await assertPrivateMode(dir, 0o700)
  const initial = await stat(file)
  await assertPrivateMode(file, 0o600)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { url, token: key })
  await mode('refresh')
  const refresh = await run()
  assert.equal(refresh.code, 0, refresh.text)
  assert.equal(refresh.calls, first.calls)
  if (process.platform !== 'win32') assert.equal((await stat(file)).ino, initial.ino)
  assert.deepEqual(await readdir(dir), ['connection.json'])
})

test('replacement is explicit, never forwards a saved key to another server, and survives a failed update', async t => {
  const { dir, file, run, mode } = await fixture(t)
  assert.equal((await run([], { REPRO_TOKEN: key })).code, 0)
  const before = await readFile(file, 'utf8')
  const next = { REPRO_TOKEN: replacement, REPRO_URL: 'https://example.test/mcp' }
  for (const result of [await run([], next), await run(['--replace'], { REPRO_URL: next.REPRO_URL })]) {
    assert.equal(result.code, 1)
    assert.equal(result.calls, '')
  }
  await mode('failure')
  const failed = await run(['--replace'], next)
  assert.equal(failed.code, 1)
  assert.match(failed.calls, /plugin add repro@repro-local/)
  assert.equal(await readFile(file, 'utf8'), before)
  await mode('refresh')
  const success = await run(['--replace'], next)
  assert.equal(success.code, 0, success.text)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { url: next.REPRO_URL, token: replacement })
  assert.deepEqual(await readdir(dir), ['connection.json'])
})

test('a new key can never inherit a remote URL from the saved connection', async t => {
  const { run, file } = await fixture(t)
  const remote = { REPRO_TOKEN: key, REPRO_URL: 'https://example.test/mcp' }
  assert.equal((await run([], remote)).code, 0)
  const refreshed = await run()
  assert.equal(refreshed.code, 0)
  assert.match(refreshed.calls, /initialize https:\/\/example.test\/mcp/)
  for (const args of [[], ['--replace']]) {
    const refused = await run(args, { REPRO_TOKEN: replacement })
    assert.equal(refused.code, 1)
    assert.match(refused.text, /REPRO_URL/)
    assert.equal(refused.calls, '')
  }
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { url: remote.REPRO_URL, token: key })
})

test('invalid, untrusted and incomplete endpoints cannot trigger Codex or persist keys', async t => {
  const { dir, run, mode } = await fixture(t)
  for (const value of ['http://example.test/mcp', 'https://user@example.test/mcp', url + '?key=secret', url + '/other']) {
    const invalid = await run([], { REPRO_TOKEN: key, REPRO_URL: value })
    assert.equal(invalid.code, 1)
    assert.equal(invalid.calls, '')
  }
  for (const state of ['unauthorized', 'missing']) {
    await mode(state)
    const unverified = await run([], { REPRO_TOKEN: key })
    assert.equal(unverified.code, 1)
    assert.match(unverified.calls, /initialize/)
    assert.doesNotMatch(unverified.calls, /plugin/)
  }
  assert.equal(existsSync(dir), false)
})

test('installer declines a different marketplace source before installing the plugin', async t => {
  const { dir, run, mode } = await fixture(t)
  for (const state of ['collision', 'other']) {
    await mode(state)
    const result = await run([], { REPRO_TOKEN: key })
    assert.equal(result.code, 1)
    assert.match(result.calls, /plugin marketplace list/)
    if (state === 'collision') assert.doesNotMatch(result.calls, /marketplace add/)
    assert.doesNotMatch(result.calls, /plugin add/)
  }
  assert.equal(existsSync(dir), false)
})

test('help and unknown arguments do no work, and --replace cannot overwrite unrelated or symlinked files', async t => {
  const { home, dir, file, run } = await fixture(t)
  const help = await run(['--help'])
  assert.equal(help.code, 0)
  assert.equal(help.calls, '')
  assert.match(help.text, /--replace/)
  const unknown = await run(['--token', key])
  assert.equal(unknown.code, 1)
  assert.equal(unknown.calls, '')
  await mkdir(dir, { mode: 0o700, recursive: true })
  const target = join(home, 'other')
  await writeFile(target, JSON.stringify({ url, token: key }), { mode: 0o600 })
  if (await trySymlinkFile(target, file)) {
    const refused = await run(['--replace'], { REPRO_TOKEN: replacement })
    assert.equal(refused.code, 1)
    assert.equal(refused.calls, '')
    assert.equal(await canonicalPath(file), target)
    await rm(file)
  }
  await writeFile(file, '{"database":true}', { mode: 0o600 })
  const unrelated = await run(['--replace'], { REPRO_TOKEN: replacement })
  assert.equal(unrelated.code, 1)
  assert.equal(unrelated.calls, '')
  assert.equal(await readFile(file, 'utf8'), '{"database":true}')
})
