// Optional release check. Real packaged runtime, CLI plugin installation, MCP,
// FFmpeg and local Whisper. A stand-in reads the prompt instead of calling a model.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('Mac app transcribes narration before handoff and serves shared clips through its cached Codex plugin',
  { timeout: 180_000 }, async t => {
    const app = resolve(process.env.REPRO_TEST_APP || 'artifacts/Repro.app', 'Contents')
    const root = join(app, 'Resources/Workspace')
    const node = join(app, 'Helpers/node')
    const base = await realpath(await mkdtemp(join(tmpdir(), 'repro bundle-')))
    const repo = join(base, 'Storefront')
    const bin = join(base, 'test-agent')
    const env = {
      PATH: dirname(node) + ':' + process.env.PATH,
      HOME: base, CODEX_HOME: join(base, '.codex'), XDG_CONFIG_HOME: join(base, '.config'),
      TMPDIR: join(base, 'tmp'), LANG: 'en_US.UTF-8',
    }
    const client = new Client({ name: 'repro-bundle-test', version: '1' })
    let host
    t.after(async () => {
      await client.close()
      if (host && host.exitCode === null && !host.signalCode) {
        const exit = once(host, 'exit')
        host.stdin.end()
        const timer = setTimeout(() => host.kill(), 3000)
        await exit
        clearTimeout(timer)
      }
      await rm(base, { force: true, recursive: true })
    })

    await mkdir(env.CODEX_HOME, { mode: 0o700 })
    await mkdir(env.TMPDIR, { mode: 0o700 })
    execFileSync('git', ['init', '-q', repo], { cwd: base, env })
    await writeFile(bin, `#!/bin/sh
set -eu
test "$1" = exec
test "$PWD" = "$HOME/Storefront"
cat > "$HOME/prompt"
printf '%s\\n' 'Fixture reviewed.'
`, { mode: 0o700 })
    host = spawn(node, ['server/index.mjs', '--managed'], {
      cwd: root, stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...env, HOST: '127.0.0.1', PORT: '0', REPRO_DATA_DIR: join(base, 'data'), REPRO_CODEX_BIN: bin,
        REPRO_WHISPER_BIN: process.env.REPRO_WHISPER_BIN || 'whisper',
        REPRO_WHISPER_MODEL: process.env.REPRO_WHISPER_MODEL ||
          join(homedir(), 'Library/Application Support/Repro/Workspace/whisper/base.pt'),
      },
    })
    const origin = await new Promise((resolve, reject) => {
      let out = ''
      host.stdout.on('data', part => {
        out += part
        const url = out.match(/Repro is ready at (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/)
        if (url) resolve(url[1])
      })
      host.once('error', reject)
      host.once('exit', () => reject(new Error('Packaged server stopped before startup.')))
    })
    let workspaceId
    async function api(path, method = 'GET', body) {
      const binary = Buffer.isBuffer(body)
      const result = await fetch(origin + '/api/' + path, {
        method, headers: {
          'X-Repro': '1', ...(workspaceId && { 'X-Repro-Workspace': workspaceId }),
          'Content-Type': binary ? 'application/octet-stream' : 'application/json',
        },
        body: binary ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000), redirect: 'error',
      })
      assert.ok(result.ok, method + ' ' + path + ' returned ' + result.status)
      return result.status === 204 ? undefined : result.json()
    }
    const initial = await api('workspace')
    workspaceId = initial.workspaceId
    assert.ok(initial.media && initial.transcription, 'Install FFmpeg, FFprobe and Whisper with its local base model.')
    assert.equal(initial.plugin, 'available')
    assert.equal(initial.recordings.length, 0)
    const project = 'General'
    const setup = await api('diagnostics', 'POST', { project })
    assert.equal(setup.media, 'ready')
    const binding = await api('repositories', 'POST', { project, repo, apply: false, astra: false })
    const mp4 = await readFile(join(root, 'dist/example.mp4'))
    const id = randomUUID()
    assert.equal((await api('uploads/' + id + '?offset=0', 'PUT', mp4)).offset, mp4.length)
    const markers = [{ atMs: 8100, text: 'Check displayed price' }]
    await api('uploads/' + id + '/complete', 'POST', {
      project, title: 'Cart', notes: 'Review stale price', markers, source: 'screen', bytes: mp4.length,
      share: false, repositoryId: binding.id,
    })
    const connection = await api('plugin', 'POST', { project, confirmInstall: true })
    const installed = JSON.parse(execFileSync('codex', ['mcp', 'list', '--json'], { cwd: base, env, timeout: 20_000 }))
    const bridge = installed.find(entry => entry.name === 'repro')?.transport
    assert.equal(bridge?.command, 'sh')
    assert.ok(bridge.args[0].startsWith(env.CODEX_HOME + '/plugins/cache/repro-local/repro/'))
    await client.connect(new StdioClientTransport({
      command: bridge.command, args: bridge.args, cwd: base, env: { ...env, PATH: '/usr/bin:/bin' },
    }))
    const names = (await client.listTools()).tools.map(tool => tool.name)
    for (const name of ['get_video', 'open_repro', 'list_feedback', 'start_screen_recording']) assert.ok(names.includes(name))
    const inbox = async () => (await client.callTool({ name: 'open_repro', arguments: {} })).structuredContent
    async function waitFor(check, recordingId = id) {
      const start = Date.now()
      while (Date.now() - start < 90_000) {
        const item = (await api('workspace')).recordings.find(row => row.id === recordingId)
        if (check(item)) return item
        assert.ok(item.status !== 'failed' && item.run?.state !== 'failed', 'Media processing or agent failed.')
        await delay(250)
      }
      assert.fail('Recording did not reach its expected state.')
    }
    const item = await waitFor(row => row.run?.state === 'review')
    assert.equal(item.reply, 'Fixture reviewed.')
    assert.equal(item.transcriptState, 'ready')
    const prompt = await readFile(join(base, 'prompt'), 'utf8')
    const report = JSON.parse(prompt.trim().split('\n').at(-1))
    assert.deepEqual(report.markers, markers)
    assert.deepEqual(report.transcript, item.transcript)
    assert.match(item.transcript.map(segment => segment.text).join(' '), /total|quantity|dollars/i)
    assert.equal((await inbox()).total, 0, 'Private run appeared in the MCP inbox.')
    const copyId = randomUUID()
    const keep = { startMs: 7000, endMs: 9500 }
    await api('recordings/' + id + '/edits', 'POST', {
      copyId, expectedUpdatedAt: item.updatedAt, title: 'Edited Mac clip',
      edits: { ...keep, masks: [{ ...keep, x: .3, y: .2, width: .4, height: .5 }], mutes: [keep] },
    })
    const copy = await waitFor(row => row.status === 'draft', copyId)
    assert.equal(copy.hasAudio, false)
    assert.deepEqual(copy.markers, [{ atMs: 1100, text: '' }])
    assert.deepEqual(copy.transcript, [])
    assert.ok(!copy.receipt && !copy.sharedAt && !copy.run)
    const confirmation = await api('recordings/' + id + '/verification', 'POST', {
      decision: 'verified', expectedUpdatedAt: item.updatedAt, recordingId: copyId,
      originalMs: 8100, followUpMs: 1100, note: 'Private comparison',
    })
    assert.equal(confirmation.status, 'resolved')
    await api('recordings/' + id, 'PATCH', { action: 'unresolve', expectedUpdatedAt: confirmation.updatedAt })
    await api('recordings/' + id, 'PATCH', { action: 'share' })
    await waitFor(row => row.status === 'queued')
    const history = await api('recordings/' + id + '/attempts')
    assert.equal(history.length, 2)
    assert.equal(history[0].receipt.state, 'queued')
    assert.equal(history[1].reply, 'Fixture reviewed.')
    assert.equal((await inbox()).total, 1)
    const data = (await client.callTool({ name: 'get_video', arguments: { id } })).structuredContent
    assert.ok(data?.path.startsWith(base + '/'))
    const original = await fetch(origin + '/api/recordings/' + id + '/video')
    assert.ok(original.ok)
    assert.ok((await readFile(data.path)).equals(Buffer.from(await original.arrayBuffer())))
    await api('connections/' + connection.id, 'DELETE')
    assert.equal((await client.callTool({ name: 'open_repro', arguments: {} })).isError, true)
  })
