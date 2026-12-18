import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { createApp } from '../server/app.ts'
import { execCommand, findExecutable } from '../server/exec.ts'
import { Store } from '../server/store.ts'
import { assertPrivateMode, canonicalPath, winBaseEnv } from './helpers.ts'

const codex = findExecutable('codex')

// Only manage the local marketplace inside a disposable home. No "codex exec",
// real accounts, globally installed plugins or model requests are involved.
test('Codex CLI installs and refreshes Repro, then its cached MCP bridge opens an authenticated inbox',
  { skip: codex ? false : 'Codex CLI not installed', timeout: 60_000 }, async t => {
    const home = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-isolated-cli-')))
    const dataDir = join(home, 'data')
    const config = join(home, '.codex')
    await mkdir(config, { mode: 0o700 })
    const env = { HOME: home, USERPROFILE: home, CODEX_HOME: config, XDG_CONFIG_HOME: join(home, '.config'), PATH: process.env.PATH!, ...winBaseEnv() }
    const store = new Store(dataDir)
    const { key } = store.connect('Integration test', 'General')
    const site = createApp({ dataDir })
    const server = site.app.listen(0, '127.0.0.1')
    const client = new Client({ name: 'repro-smoke', version: '0.1.0' })
    t.after(async () => {
      await client.close()
      server.close()
      server.closeAllConnections()
      site.close()
      store.close()
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const url = 'http://127.0.0.1:' + address.port + '/mcp'
    const run = async (file: string, args: string[], extra = {}) => {
      const { stdout, stderr } = await execCommand(file, args, { env: { ...env, ...extra }, cwd: home, timeout: 20_000, encoding: 'utf8' })
      assert.ok(!(String(stdout) + String(stderr)).includes(key))
      return String(stdout)
    }
    const installer = resolve('scripts/install-plugin.mjs')
    assert.match(await run(process.execPath, [installer], { REPRO_TOKEN: key, REPRO_URL: url }), /Installed Repro/)
    await assertPrivateMode(join(home, '.config', 'repro', 'connection.json'), 0o600)
    assert.match(await run(process.execPath, [installer]), /Installed Repro/)
    const plugins = JSON.parse(await run(codex!, ['plugin', 'list', '--marketplace', 'repro-local', '--json']))
    assert.ok(plugins.installed.some((p: { pluginId: string; enabled: boolean }) => p.pluginId === 'repro@repro-local' && p.enabled))
    const installed = JSON.parse(await run(codex!, ['mcp', 'list', '--json']))
    const bridge = installed.find((entry: { name: string }) => entry.name === 'repro')?.transport
    assert.equal(bridge?.type, 'stdio')
    assert.equal(bridge.command, 'node')
    assert.ok(bridge.args[0].toLowerCase().startsWith(join(config, 'plugins', 'cache', 'repro-local', 'repro').toLowerCase()))
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: bridge.args, env: { ...env, ...bridge.env }, cwd: bridge.cwd,
    }))
    const available = (await client.listTools()).tools.map(tool => tool.name)
    assert.ok(available.includes('get_video') && available.includes('open_repro'))
    const inbox = CallToolResultSchema.parse(await client.callTool({ name: 'open_repro', arguments: {} }))
    assert.equal(inbox.structuredContent?.total, 0)
    assert.ok(!JSON.stringify(inbox).includes(key))
    assert.ok(store.connections()[0].lastUsedAt)
  })

