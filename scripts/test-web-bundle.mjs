import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('Web download supports private drafts, MCP sharing and direct handoff to a selected checkout',
  { timeout: 45_000 }, async t => {
    const root = resolve(import.meta.dirname, '..')
    const { version } = JSON.parse(await readFile(join(root, 'package.json')))
    const name = `Repro-${version}-Web`
    const archive = join(root, 'artifacts/releases', name + '.zip')
    const base = await realpath(await mkdtemp(join(tmpdir(), 'repro web-')))
    const cwd = join(base, name)
    const env = {
      HOME: base, CODEX_HOME: join(base, '.codex'), XDG_CONFIG_HOME: join(base, '.config'), TMPDIR: base,
      PATH: process.env.PATH, REPRO_DATA_DIR: join(base, 'private'), REPRO_WHISPER_MODEL: 'off',
      REPRO_CODEX_BIN: join(base, 'test-agent'), HOST: '127.0.0.1', PORT: '0',
    }
    const plugin = new Client({ name: 'test-plugin', version: '1' })
    const mcp = new Client({ name: 'test-web', version: '1' })
    let server
    t.after(async () => {
      await Promise.allSettled([plugin.close(), mcp.close()])
      if (server?.pid && server.exitCode === null && !server.signalCode) {
        const exit = once(server, 'exit')
        server.kill()
        const fallback = setTimeout(() => server.kill('SIGKILL'), 3000)
        await exit
        clearTimeout(fallback)
      }
      await rm(base, { force: true, recursive: true })
    })

    const entries = execFileSync('unzip', ['-Z1', archive], { env, encoding: 'utf8' }).trim().split('\n')
    for (const path of entries) {
      assert.ok(path.startsWith(name + '/') && !path.includes('..'))
      assert.ok(!/(?:^|\/)(?:\.env|\.repro|node_modules|Node\.txt|mcp\.macos\.json|start-macos\.sh|server\/inbox\.html|.*\.(?:pair|key|pem|sqlite|p12|jks))($|\/)/i.test(path), path)
    }
    execFileSync('unzip', ['-q', archive, '-d', base], { env })
    const read = file => readFile(join(cwd, file), 'utf8')
    assert.ok((await read('.env.example')).trim().split('\n').every(line => line.startsWith('#')))
    assert.ok((await read('Licenses/Packages.txt')).includes('Copyright (c) Project Nayuki.\n\nPermission is hereby granted'))
    for (const path of entries) {
      const file = path.slice(name.length + 1)
      const bytes = await readFile(join(cwd, file))
      if (file.startsWith('plugins/') || file.startsWith('dist/')) {
        assert.ok(bytes.equals(await readFile(join(root, file))), 'Stale packaged file ' + file)
      }
      assert.ok(!/\/(?:Users|home)\/[^/\s"']+\/|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:rp_|sk-)[a-zA-Z0-9_-]{35,}/
        .test(bytes.toString('latin1')), 'Possible private content in ' + file)
    }
    execFileSync(process.execPath, ['scripts/install-plugin.mjs', '--help'], { cwd, env, timeout: 5000 })

    // Verify the agent handoff without executing Codex, reading its config or using a real repository.
    const repo = join(base, 'test-repo')
    execFileSync('git', ['init', '-q', repo], { cwd: base, env })
    await writeFile(env.REPRO_CODEX_BIN, `#!/bin/sh
set -eu
test "$1" = exec
test "$PWD" = "$HOME/test-repo"
cat > "$HOME/prompt"
echo "Test handoff received."
`, { mode: 0o700 })
    server = spawn(process.execPath, ['server/index.mjs'], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] })
    const origin = await new Promise((resolve, reject) => {
      let out = ''
      server.stdout.on('data', part => {
        out += part
        const url = out.match(/Repro is ready at (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/)
        if (url) resolve(url[1])
      })
      server.once('error', reject)
      server.once('exit', () => reject(new Error('The web download stopped before startup.')))
    })
    const request = (path, options) => fetch(origin + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) })
    async function api(path, method = 'GET', payload) {
      const binary = Buffer.isBuffer(payload)
      const response = await request('/api/' + path, {
        method, headers: { 'X-Repro': '1', 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
        body: binary ? payload : JSON.stringify(payload),
      })
      assert.ok(response.ok, `${method} ${path}: ${response.status}`)
      if (response.status !== 204) return response.json()
    }

    const html = await (await request('/')).text()
    assert.ok(html.includes('id="root"'))
    for (const [, path] of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) {
      const response = await request(path)
      assert.ok(response.ok, 'Broken frontend asset ' + path)
      await response.body.cancel()
    }
    const state = await api('workspace')
    assert.ok(state.media, 'Install FFmpeg and FFprobe on the test machine.')
    assert.deepEqual(state.recordings, [])
    assert.equal((await request('/mcp', { method: 'POST' })).status, 401)
    const project = 'General'
    const { key, connection } = await api('connections', 'POST', { name: 'Disposable test', project })
    await mcp.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + key }, redirect: 'error' },
    }))
    await plugin.connect(new StdioClientTransport({
      command: process.execPath, args: ['plugins/repro/scripts/server.mjs'], cwd,
      env: { ...env, REPRO_URL: origin + '/mcp', REPRO_TOKEN: key },
    }))
    const inbox = async client => (await client.callTool({ name: 'open_repro', arguments: {} })).structuredContent
    for (const client of [mcp, plugin]) {
      const open = (await client.listTools()).tools.find(tool => tool.name === 'open_repro')
      assert.deepEqual(open?._meta?.['openai/ui']?.entrypoints, [{ type: 'global' }, { type: 'thread' }])
      const resource = await client.readResource({ uri: 'ui://repro/inbox.html' })
      assert.ok(resource.contents[0].text.includes('ui/initialize'))
      assert.equal((await inbox(client)).recorderUrl, origin + '/')
    }

    const mp4 = await readFile(join(cwd, 'dist/example.mp4'))
    async function record(repositoryId) {
      const id = randomUUID()
      await api('uploads/' + id + '?offset=0', 'PUT', mp4)
      await api('uploads/' + id + '/complete', 'POST', {
        project, title: 'Disposable clip', notes: 'Check the total', markers: [{ atMs: 1000, text: 'Here' }],
        source: 'screen', bytes: mp4.length, share: false, repositoryId,
      })
      return id
    }
    async function waitFor(id, state) {
      for (let i = 0; i < 150; i++) {
        const item = (await api('workspace')).recordings.find(entry => entry.id === id)
        assert.ok(item?.status !== 'failed' && item?.run?.state !== 'failed', 'Conversion or agent handoff failed.')
        if (item?.status === state || item?.run?.state === state) return item
        await delay(100)
      }
      assert.fail('Recording never became ' + state)
    }
    const id = await record()
    await waitFor(id, 'draft')
    assert.equal((await inbox(plugin)).total, 0)
    assert.equal((await inbox(mcp)).total, 0)
    await api('recordings/' + id, 'PATCH', { action: 'share' })
    await waitFor(id, 'queued')
    assert.equal((await inbox(plugin)).total, 1)
    assert.equal((await inbox(mcp)).total, 1)
    const binding = await api('repositories', 'POST', { project, repo, apply: false, astra: false })
    const result = await waitFor(await record(binding.id), 'review')
    assert.equal(result.reply, 'Test handoff received.')
    const report = JSON.parse((await readFile(join(base, 'prompt'), 'utf8')).trim().split('\n').at(-1))
    assert.equal(report.notes, 'Check the total')
    assert.deepEqual(report.markers, [{ atMs: 1000, text: 'Here' }])
    assert.equal((await inbox(plugin)).total, 1, 'A direct run must remain private.')
    await api('connections/' + connection.id, 'DELETE')
    assert.ok((await plugin.callTool({ name: 'open_repro', arguments: {} })).isError)
  })
