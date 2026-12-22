import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { createApp } from '../server/app.ts'
import { createMcpServer } from '../server/mcp.ts'
import { h264EncodeArgs } from '../server/media.ts'
import { Store } from '../server/store.ts'
import pkg from '../package.json' with { type: 'json' }
import { assertPrivateMode, canonicalPath, cleanup, trySymlinkFile, winBaseEnv } from './helpers.ts'

const root = fileURLToPath(new URL('../plugins/repro/', import.meta.url))
const inbox = 'ui://repro/inbox.html'
const key = 'rp_' + 'X'.repeat(43)
const hasMacRecorder = process.platform === 'darwin'

async function temp(t: TestContext) {
  const dir = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-plugin-')))
  cleanup(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

async function serve(t: TestContext, server: Server) {
  cleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port + '/mcp'
}

// Simulate a marketplace install. Run from an unrelated working directory with an isolated home.
async function plugin(t: TestContext, home: string, env: Record<string, string> = {}, preload?: string) {
  const cache = await mkdtemp(join(home, 'plugin cache '))
  await cp(root, cache, { recursive: true })
  const manifest = JSON.parse(await readFile(join(cache, 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'repro')
  assert.equal(manifest.version, pkg.version)
  await stat(join(cache, manifest.extensions['com.openai'].onboardingSkill))
  await stat(join(cache, manifest.extensions['com.openai'].interface.composerIcon))
  await stat(join(cache, 'skills/review-feedback/SKILL.md'))
  const config = JSON.parse(await readFile(join(cache, 'mcp.json'), 'utf8')).mcpServers.repro
  assert.equal(config.command, 'node')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...(preload ? ['--import', pathToFileURL(preload).href] : []), ...config.args.map((arg: string) => arg.replaceAll('${PLUGIN_ROOT}', cache))],
    cwd: home, env: { ...winBaseEnv(), HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, ...env }, stderr: 'pipe',
  })
  const client = new Client({ name: 'repro-plugin-test', version: '1' })
  let stderr = ''
  transport.stderr?.on('data', chunk => { stderr += chunk.toString() })
  cleanup(t, async () => {
    await client.close()
    assert.equal(stderr, '')
  })
  await client.connect(transport)
  assert.equal(client.getServerVersion()?.version, manifest.version)
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
  return { client, call }
}

test('installed plugin exposes the Repro app, scoped tools and private local MP4', { timeout: 30_000 }, async t => {
  const home = await temp(t)
  const dataDir = join(home, 'workspace')
  const previous = process.env.REPRO_WHISPER_MODEL
  process.env.REPRO_WHISPER_MODEL = 'off'
  cleanup(t, () => {
    if (previous === undefined) delete process.env.REPRO_WHISPER_MODEL
    else process.env.REPRO_WHISPER_MODEL = previous
  })

  const store = new Store(dataDir)
  const app = createApp({ dataDir })
  cleanup(t, () => { app.close(); store.close() })
  const url = await serve(t, createServer(app.app))
  const { key: token, connection } = store.connect('Plugin test', 'General')
  const other = store.connect('Another project', store.ensureProject('Other'))
  const now = new Date().toISOString()
  const id = randomUUID()
  await mkdir(store.directory(id))
  await promisify(execFile)('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=6:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=900:duration=1', ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    store.video(id),
  ], { timeout: 15_000 })
  store.create({
    id, title: 'Synthetic report', project: 'General', notes: 'Demo', markers: [],
    source: 'screen', width: 160, height: 120, durationMs: 1000, hasAudio: true,
    transcript: [], transcriptState: 'unavailable', createdAt: now, updatedAt: now, sharedAt: now,
    status: 'queued', error: null, reply: null,
  })

  const { client, call } = await plugin(t, home, { REPRO_URL: url, REPRO_TOKEN: token })
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'get_audio', 'get_feedback', 'get_frame', 'get_video', 'list_feedback',
    'open_repro', 'read_video_chunk', ...(hasMacRecorder ? ['start_screen_recording'] : []), 'update_feedback', 'wait_for_feedback',
  ])
  assert.deepEqual(tools.find(t => t.name === 'open_repro')?._meta?.ui, { resourceUri: inbox })
  assert.deepEqual(tools.find(t => t.name === 'read_video_chunk')?._meta?.ui, { visibility: ['app'] })
  assert.deepEqual((await client.listResources()).resources.map(item => item.uri), [inbox])
  const [widget] = (await client.readResource({ uri: inbox })).contents
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app')
  assert.ok('text' in widget && widget.text.includes('ui/initialize'))
  assert.ok(widget.text.includes(`appInfo:{name:'Repro',version:'${pkg.version}'}`))
  assert.ok(widget._meta?.ui)
  await assert.rejects(client.readResource({ uri: 'file:///etc/hosts' }), /Unknown Repro resource/)
  assert.equal((await call('open_repro')).structuredContent?.total, 1)
  assert.equal((await call('list_feedback')).structuredContent?.total, 1)
  assert.equal((await call('get_feedback', { id, includeFrames: false })).structuredContent?.title, 'Synthetic report')
  const expected = await readFile(store.video(id))
  const chunk = await call('read_video_chunk', { id, offset: 0 })
  assert.deepEqual(Buffer.from(chunk._meta?.videoChunk as string, 'base64'), expected)
  assert.ok(JSON.stringify(chunk.content).length < 300)
  const response = await call('get_video', { id })
  assert.ok(!response.isError, JSON.stringify(response.content))
  assert.ok(!JSON.stringify(response).includes(token))
  assert.equal(response.structuredContent?.bytes, expected.length)
  const path = response.structuredContent?.path
  assert.ok(typeof path === 'string' && path.startsWith(join(home, 'repro-video-')))
  assert.deepEqual(await readFile(path), expected)
  await assertPrivateMode(path, 0o600)
  await assertPrivateMode(dirname(path), 0o700)
  assert.equal((await call('update_feedback', { id, status: 'in_progress', expectedStatus: 'queued' })).isError, undefined)
  assert.equal(store.require(id).status, 'in_progress')
  const second = await plugin(t, home, { REPRO_URL: url, REPRO_TOKEN: other.key })
  assert.equal((await second.call('get_video', { id })).isError, true)
  store.revoke(connection.id)
  assert.equal((await call('get_video', { id })).isError, true)
  assert.equal((await call('list_feedback')).isError, true)
  await client.close()
  await assert.rejects(stat(dirname(path)), { code: 'ENOENT' })
})

test('connection is private, never mixed across sources, and can be fixed after startup', async t => {
  const home = await temp(t)
  const requests: string[] = []
  const url = await serve(t, createServer((req, res) => {
    requests.push(req.headers.authorization ?? '')
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Ready' }] } }))
  }))
  const { client, call } = await plugin(t, home, { REPRO_URL: 'http://127.0.0.1:1/mcp' })
  const tools = await client.listTools()
  assert.equal(tools.tools.length, hasMacRecorder ? 10 : 9)
  const onboarding = await call('open_repro')
  assert.deepEqual(onboarding.structuredContent, { connectionState: 'setup' })
  assert.match(JSON.stringify(onboarding.content), /plugin:install/)
  const file = join(home, '.config', 'repro', 'connection.json')
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const saved = JSON.stringify({ url, token: key })
  await writeFile(file, saved, { mode: 0o600 })
  if (process.platform !== 'win32') {
    await chmod(file, 0o644)
    assert.match(JSON.stringify(await call('list_feedback')), /0600/)
    await chmod(file, 0o600)
  }
  await writeFile(join(home, 'secret'), saved, { mode: 0o600 })
  if (await trySymlinkFile(join(home, 'secret'), (await rm(file), file))) {
    assert.equal((await call('list_feedback')).isError, true)
    await rm(file)
  }
  for (const unsafe of ['http://example.com/mcp', url + '?leak=yes', url + '#foo', url.replace('127.', 'user@127.'), url + '/other']) {
    await writeFile(file, JSON.stringify({ url: unsafe, token: key }), { mode: 0o600 })
    assert.equal((await call('list_feedback')).isError, true)
  }
  assert.deepEqual(requests, [])
  await writeFile(file, saved, { mode: 0o600 })
  assert.match(JSON.stringify(await call('list_feedback')), /Ready/)
  assert.deepEqual(requests, ['Bearer ' + key])
})

test('offline and legacy plugin discovery have the same sidebar, app and input schemas as direct MCP', async t => {
  const home = await temp(t)
  const legacyCalls: string[] = []
  const legacy = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    let body = ''
    for await (const data of req) body += data
    const { method, id, params } = JSON.parse(body)
    legacyCalls.push(method)
    const result = method === 'tools/list'
      ? { tools: [{ name: 'open_repro', title: 'Open Repro', _meta: { ui: { resourceUri: inbox } } }] }
      : method === 'tools/call' && params.name === 'open_repro'
        ? { content: [{ type: 'text', text: '0.1.0' }], structuredContent: {
          recorderUrl: 'http://' + req.headers.host + '/', items: [], total: 0, nextOffset: null, project: null, status: null,
        } }
        : { contents: [{ uri: inbox, text: 'old template' }] }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  const url = await serve(t, legacy)
  const { client, call } = await plugin(t, home, { REPRO_URL: url, REPRO_TOKEN: key })
  const local = (await client.listTools()).tools
  assert.equal(local.length, hasMacRecorder ? 10 : 9)
  const embedded = await client.readResource({ uri: inbox })
  assert.equal((await client.listResources()).resources[0].uri, inbox)
  assert.deepEqual(legacyCalls, [])
  const direct = new Client({ name: 'compare-plugin', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const unexpected = (): never => { throw new Error('No backend access during discovery') }
  const server = createMcpServer({ list: unexpected, get: unexpected, audio: unexpected, frame: unexpected, update: unexpected, videoUrl: unexpected })
  await server.connect(a)
  await direct.connect(b)
  cleanup(t, () => direct.close())
  const directTools = (await direct.listTools()).tools.map(({ outputSchema: _, ...rest }) => rest)
  assert.deepEqual(local.filter(tool => !['get_video', 'start_screen_recording'].includes(tool.name)), directTools)
  assert.deepEqual(embedded, await direct.readResource({ uri: inbox }))
  assert.equal(JSON.stringify(embedded).includes(key), false)
  assert.equal(JSON.stringify(local).includes(key), false)
  const connected = await call('open_repro', {})
  assert.equal(connected.structuredContent?.total, 0)
  assert.equal(connected._meta?.['repro/nativeRecorder'], hasMacRecorder)
  assert.deepEqual(legacyCalls, ['tools/call'])
  legacy.close()
  legacy.closeAllConnections()
  assert.deepEqual((await client.listTools()).tools, local)
  assert.deepEqual((await call('open_repro', {})).structuredContent, { connectionState: 'offline' })
})

test('rejects redirects, unknown tools, untrusted video paths and oversized responses without leaking credentials', async t => {
  const home = await temp(t)
  let redirects = 0
  const target = await serve(t, createServer((_req, res) => {
    redirects++
    res.end('Unexpected redirect')
  }))
  const requests: string[] = []
  const url = await serve(t, createServer((req, res) => {
    requests.push(req.url ?? '')
    if (req.url === '/media/huge') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 2 ** 31 })
      res.end('x')
    } else if (req.url === '/media/fake') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' })
      res.end('no MP4 here ' + key)
    } else if (req.url === '/mcp' && requests.length > 1) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: key }] } }))
    } else {
      res.writeHead(307, { Location: target })
      res.end(key)
    }
  }))
  const { call } = await plugin(t, home, { REPRO_TOKEN: key, REPRO_URL: url })
  for (const args of [{ id: '../mcp' }, { id: '//host' }, { id: 'x', url: target }, { id: 'a%2Fb' }]) {
    assert.equal((await call('get_video', args)).isError, true)
  }
  assert.equal((await call('delete_feedback')).isError, true)
  assert.deepEqual(requests, [])
  for (const name of ['open_repro', 'list_feedback', 'redirect', 'huge', 'fake']) {
    const result = name.includes('_') ? await call(name) : await call('get_video', { id: name })
    assert.equal(result.isError, true)
    assert.ok(!JSON.stringify(result).includes(key))
  }
  assert.equal(redirects, 0)
  assert.deepEqual(requests, ['/mcp', '/mcp', '/media/redirect', '/media/huge', '/media/fake'])
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('repro-video-')), [])
})

// Stub the complete child-process boundary in a throwaway plugin process. No test
// may run Launch Services, even if implementation details change.
async function recorderFixture(t: TestContext, platform: 'darwin' | 'linux', bundled = false) {
  const home = await temp(t)
  const app = join(home, 'Mac Apps', 'Repro.app')
  const binary = join(app, 'Contents/MacOS/Repro')
  const plist = join(app, 'Contents/Info.plist')
  const log = join(home, 'open.log')
  const preload = join(home, 'fake-native.mjs')
  const info = { CFBundleIdentifier: 'dev.repro.menubar', CFBundleExecutable: 'Repro', CFBundleURLTypes: [{ CFBundleURLSchemes: ['repro'] }] }
  if (bundled) {
    await mkdir(dirname(binary), { recursive: true })
    await writeFile(binary, '', { mode: 0o755 })
    await writeFile(plist, JSON.stringify(info))
  }
  await writeFile(log, '')
  await writeFile(preload, `
    import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    import { appendFileSync, existsSync, readFileSync } from 'node:fs'
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} })
    if (${bundled}) Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(join(app, 'Contents/Helpers/node'))} })
    child.ChildProcess.prototype.spawn = () => { throw Error('Unexpected subprocess') }
    child.execFile = (file, args, options, callback) => {
      if (file === '/usr/bin/plutil') {
        if (args.at(-1) !== ${JSON.stringify(plist)}) throw Error('Unexpected plist')
        return callback(null, { stdout: readFileSync(args.at(-1), 'utf8') })
      }
      const { env, shell } = options
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ file, args, env, shell }) + '\\n')
      const error = existsSync('fail-open') ? Error(process.env.TEST_PRIVATE_VALUE) : null
      callback(error, '', '')
    }
    syncBuiltinESMExports()
  `)
  const client = await plugin(t, home, { TEST_PRIVATE_VALUE: key }, preload)
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(row => JSON.parse(row))
  return { ...client, calls, home, app, plist, binary, info }
}

test('Mac screen picker is app-only, input-free, local and available before setup', async t => {
  const { client, call, calls, home } = await recorderFixture(t, 'darwin')
  const name = 'start_screen_recording'
  const tool = (await client.listTools()).tools.find(item => item.name === name)
  assert.deepEqual(tool?._meta?.ui, { visibility: ['app'] })
  assert.deepEqual(tool?.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  assert.equal((await call(name)).isError, true)
  const opened = await call('open_repro')
  assert.deepEqual(opened.structuredContent, { connectionState: 'setup' })
  assert.equal(opened._meta?.['repro/nativeRecorder'], true)
  for (const args of [{ url: 'repro://record/screen?skip=true' }, { app: '/fake.app' }, { project: 'Other' }, { microphone: true }]) {
    assert.equal((await call(name, args)).isError, true)
  }
  assert.deepEqual(await calls(), [])
  assert.deepEqual((await call(name)).structuredContent, { opened: true })
  assert.deepEqual(await calls(), [{
    file: '/usr/bin/open', args: ['-b', 'dev.repro.menubar', 'repro://record/screen'],
    env: { HOME: home, PATH: '/usr/bin:/bin' }, shell: false,
  }])
  await writeFile(join(home, 'fail-open'), '')
  const failed = await call(name)
  assert.equal(failed.isError, true)
  assert.doesNotMatch(JSON.stringify(failed), /rp_X|fake-native|open.log/)
  assert.equal((await calls()).length, 2)
})

test('Mac recorder targets the exact runtime bundle and refuses changed identity, missing scheme and symlinks',
  { skip: process.platform === 'win32' }, async t => {
  const { call, calls, app, plist, binary, info } = await recorderFixture(t, 'darwin', true)
  await call('open_repro')
  assert.deepEqual((await call('start_screen_recording')).structuredContent, { opened: true })
  assert.deepEqual((await calls())[0].args, ['-a', app, 'repro://record/screen'])
  for (const changes of [{ CFBundleIdentifier: 'other.app' }, { CFBundleExecutable: 'Other' }, { CFBundleURLTypes: [] }]) {
    await writeFile(plist, JSON.stringify({ ...info, ...changes }))
    assert.equal((await call('start_screen_recording')).isError, true)
  }
  await writeFile(plist, JSON.stringify(info))
  await rm(binary)
  if (await trySymlinkFile(plist, binary)) {
    assert.equal((await call('start_screen_recording')).isError, true)
  }
  assert.equal((await calls()).length, 1)
})

test('non-Mac plugins omit the native tool and reject direct invocations', async t => {
  const { client, call, calls } = await recorderFixture(t, 'linux')
  assert.equal((await client.listTools()).tools.length, 9)
  assert.equal((await call('open_repro'))._meta?.['repro/nativeRecorder'], false)
  assert.equal((await call('start_screen_recording')).isError, true)
  assert.deepEqual(await calls(), [])
})
