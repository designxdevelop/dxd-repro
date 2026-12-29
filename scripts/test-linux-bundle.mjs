import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, existsSync, openSync, readSync, closeSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const arch = process.env.REPRO_LINUX_ARCH || (process.platform === 'linux' ? process.arch : 'x64')
assert.ok(['x64', 'arm64'].includes(arch))
const name = 'Repro-' + version + '-Linux-' + arch
const archive = join(root, 'artifacts/releases', name + '.tar.gz')
const native = process.platform === 'linux' && arch === process.arch

function machine(path) {
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(20)
    assert.equal(readSync(fd, header), 20)
    assert.equal(header.toString('hex', 0, 6), '7f454c460201')
    return header.readUInt16LE(18)
  } finally { closeSync(fd) }
}

test('Linux archive installs outside library data with the right desktop identity and architecture', { timeout: 150_000 }, async t => {
  const digest = createHash('sha256')
  for await (const part of createReadStream(archive)) digest.update(part)
  assert.equal(await readFile(archive + '.sha256', 'utf8'), digest.digest('hex') + '  ' + name + '.tar.gz\n')
  const base = await mkdtemp(join(tmpdir(), 'repro linux-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 4 }))
  const home = join(base, 'Test Home')
  const data = join(base, 'Test Data')
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(home, '.config') }
  await mkdir(home)
  execFileSync('tar', ['-xzf', archive], { cwd: base })
  const src = join(base, name)
  execFileSync(join(src, 'install.sh'), [], { cwd: base, env })
  const app = join(data, 'repro-desktop')
  const command = join(home, '.local/bin/repro')
  assert.equal(await readlink(command), join(app, 'repro'))
  const resources = join(app, 'resources')
  const node = join(resources, 'helpers/node')
  for (const binary of [command, node]) {
    assert.ok((await stat(binary)).mode & 0o111)
    assert.equal(machine(binary), arch === 'x64' ? 62 : 183)
  }
  const workspace = join(resources, 'workspace')
  const manifest = JSON.parse(await readFile(join(resources, 'app/package.json'), 'utf8'))
  assert.equal(manifest.version, version)
  assert.equal(manifest.desktopName, 'dev.repro.Repro.desktop')
  assert.ok(existsSync(join(resources, 'app', manifest.main)))
  const entry = join(data, 'applications', manifest.desktopName)
  assert.ok((await readFile(entry, 'utf8')).includes('Exec="' + command + '" %u'))
  for (const file of ['Licenses/Repro.txt', 'Licenses/Node.txt', 'Licenses/Packages.txt',
    'app/dist/preload.cjs', 'app/dist/workspace-preload.cjs', 'app/dist/popover.html',
    'workspace/server/index.mjs', 'workspace/dist/index.html', 'workspace/scripts/install-plugin.mjs']) {
    assert.ok((await stat(join(resources, file))).size, file)
  }
  const plugin = join(workspace, 'plugins/repro')
  const mcp = JSON.parse(await readFile(join(plugin, 'mcp.json'), 'utf8')).mcpServers.repro
  assert.equal(mcp.command, 'sh')
  assert.match(mcp.args[0], /start-linux\.sh$/)
  assert.equal(existsSync(join(workspace, '.env')), false)
  assert.equal(existsSync(join(workspace, 'scripts/setup-android-usb.mjs')), false)
  if (!native) return

  await t.test('bundled Node starts a private managed workspace and a cached plugin with no global Node', async () => {
    assert.match(execFileSync(node, ['--version'], { env, encoding: 'utf8' }), /^v24\./)
    if (existsSync('/usr/bin/desktop-file-validate')) execFileSync('desktop-file-validate', [entry], { env })
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }
    const reply = execFileSync('/bin/sh', [join(plugin, 'scripts/start-linux.sh')], {
      env: { ...env, PATH: '/nonexistent' }, input: JSON.stringify(init) + '\n', encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(JSON.parse(reply).result.serverInfo.name, 'repro')
    const child = spawn(node, ['server/index.mjs', '--managed'], { cwd: workspace,
      env: { ...env, PORT: '0', REPRO_WHISPER_MODEL: 'off' }, stdio: ['pipe', 'pipe', 'inherit'] })
    const exit = once(child, 'exit')
    try {
      const [out] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(12_000) })
      const url = String(out).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      assert.ok(url, String(out))
      const state = await (await fetch(url + '/api/workspace')).json()
      assert.equal(state.authenticated, true)
      assert.ok(state.workspaceId)
      assert.equal(state.recordings.length, 0)
      assert.equal(existsSync(join(workspace, '.repro')), false)
      assert.ok((await readdir(join(data, 'repro/Workspace'))).length)
    } finally {
      child.stdin.end()
      const forced = setTimeout(() => child.kill(), 5000)
      try { assert.equal((await exit)[0], 0) } finally { clearTimeout(forced) }
    }
  })

  // Never interact with a developer's display, recorder, or local server.
  const ui = process.env.REPRO_LINUX_UI
  const args = [process.execPath, join(root, 'linux/desktop.mjs'), command]
  const options = { env, cwd: base, stdio: 'inherit', timeout: 110_000 }
  if (ui === 'x11') await t.test('virtual X11 capture and recovery', () => {
    execFileSync('xvfb-run', ['-a', '-s', '-screen 0 1280x800x24 -nolisten tcp', 'dbus-run-session', '--', ...args],
      { ...options, env: { ...env, XDG_SESSION_TYPE: 'x11' } })
  })
  if (ui === 'wayland') await t.test('headless Wayland, PipeWire and single portal selection', () => {
    const audio = process.env.REPRO_LINUX_AUDIO === 'synthetic' ? 'synthetic' : ''
    execFileSync('sh', [join(root, 'linux/wayland-test.sh'), ...args],
      { ...options, env: { ...env, REPRO_LINUX_AUDIO: audio } })
  })
})
