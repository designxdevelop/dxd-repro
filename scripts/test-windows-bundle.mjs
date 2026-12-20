import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, realpath as fsRealpath } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const realpath = promisify(fsRealpath.native)

test('Windows packaged bundle verifies LGPL FFmpeg, runs server, and hands off a recording',
  { skip: process.platform !== 'win32', timeout: 120_000 }, async t => {
    const resources = resolve(process.env.REPRO_WIN_RESOURCES || 'artifacts/windows/win-unpacked/resources')
    const helpers = join(resources, 'helpers')
    const workspace = join(resources, 'workspace')
    const licenses = join(resources, 'Licenses')
    const nodeExe = join(helpers, 'node.exe')
    const ffmpegExe = join(helpers, 'ffmpeg.exe')
    const ffprobeExe = join(helpers, 'ffprobe.exe')

    for (const required of [
      nodeExe, ffmpegExe, ffprobeExe,
      join(workspace, 'server/index.mjs'),
      join(workspace, 'scripts/install-plugin.mjs'),
      join(workspace, 'plugins/repro/mcp.json'),
      join(workspace, 'plugins/repro/scripts/start-windows.cmd'),
      join(licenses, 'Repro.txt'),
      join(licenses, 'Node.txt'),
      join(licenses, 'FFmpeg.txt'),
      join(licenses, 'FFmpeg-source.txt'),
      join(licenses, 'Packages.txt'),
    ]) {
      assert.ok(existsSync(required), 'Missing packaged file: ' + required)
    }

    assert.equal(await readFile(join(resources, 'app-update.yml'), 'utf8'),
      await readFile('windows/app-update.yml', 'utf8'))

    const versionOut = execFileSync(ffmpegExe, ['-version'], { encoding: 'utf8', windowsHide: true })
    assert.ok(!versionOut.includes('--enable-gpl'), 'Expected LGPL FFmpeg build without --enable-gpl')
    const licenseOut = execFileSync(ffmpegExe, ['-L'], { encoding: 'utf8', windowsHide: true })
    assert.match(licenseOut, /Lesser General Public License/i)

    // Ensure no local developer paths or credential-like strings slipped into packaged text files.
    for (const entry of await readdir(workspace, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (/\.(woff2|png|jpg|mp4)$/i.test(entry.name)) continue
      const full = join(entry.parentPath, entry.name)
      const text = await readFile(full, 'latin1')
      assert.ok(!/(?:C:\\Users\\|\/Users\/|\/home\/)[^/\s"'\\]+[\\/]|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:rp_|sk-)[a-zA-Z0-9_-]{35,}/.test(text),
        'Unexpected private content in ' + full)
    }

    execFileSync(nodeExe, ['scripts/install-plugin.mjs', '--help'], { cwd: workspace, windowsHide: true, timeout: 5000 })

    const base = await realpath(await mkdtemp(join(tmpdir(), 'repro-win-smoke-')))
    const repo = join(base, 'Storefront')
    const dataDir = join(base, 'data')
    const standInJs = join(base, 'codex-stub.cjs')
    const standInCmd = join(base, 'codex-stub.cmd')
    const promptLog = join(base, 'prompt.txt')
    let host
    t.after(async () => {
      if (host && host.exitCode === null && !host.signalCode) {
        const exit = once(host, 'exit')
        host.stdin.end()
        const timer = setTimeout(() => host.kill(), 4000)
        await exit
        clearTimeout(timer)
      }
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })

    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo], { cwd: base, windowsHide: true })
    await writeFile(standInJs, `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(promptLog)}, fs.readFileSync(0, 'utf8'));
      console.log('Windows fixture reviewed.');
    `, 'utf8')
    await writeFile(standInCmd, `@echo off\r\n"${nodeExe}" "${standInJs}" %*\r\n`, 'utf8')

    host = spawn(nodeExe, ['server/index.mjs', '--managed'], {
      cwd: workspace,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...process.env,
        PATH: helpers + ';' + (process.env.PATH ?? ''),
        HOST: '127.0.0.1',
        PORT: '0',
        REPRO_DATA_DIR: dataDir,
        REPRO_CODEX_BIN: standInCmd,
        REPRO_WHISPER_MODEL: 'off',
      },
    })

    const origin = await new Promise((resolveOrigin, rejectOrigin) => {
      let out = ''
      host.stdout.on('data', chunk => {
        out += chunk
        const m = out.match(/Repro is ready at (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/)
        if (m) resolveOrigin(m[1])
      })
      host.once('error', rejectOrigin)
      host.once('exit', code => rejectOrigin(new Error('Packaged Windows server exited early: ' + code)))
    })

    let workspaceId
    async function api(path, method = 'GET', body) {
      const binary = Buffer.isBuffer(body)
      const res = await fetch(origin + '/api/' + path, {
        method,
        headers: {
          'X-Repro': '1',
          ...(workspaceId && { 'X-Repro-Workspace': workspaceId }),
          'Content-Type': binary ? 'application/octet-stream' : 'application/json',
        },
        body: binary ? body : body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      })
      assert.ok(res.ok, `${method} ${path} failed with ${res.status}`)
      return res.status === 204 ? undefined : res.json()
    }

    const ws = await api('workspace')
    workspaceId = ws.workspaceId
    assert.equal(ws.media, true)
    assert.equal(ws.folderPicker, true)
    assert.equal(ws.localAgent, 'ready')

    const binding = await api('repositories', 'POST', { project: 'General', repo, apply: false, astra: false })
    const mp4 = await readFile(join(workspace, 'dist/example.mp4'))
    const id = randomUUID()
    assert.equal((await api('uploads/' + id + '?offset=0', 'PUT', mp4)).offset, mp4.length)
    await api('uploads/' + id + '/complete', 'POST', {
      project: 'General',
      title: 'Windows smoke check',
      notes: 'Inspect cart total',
      markers: [{ atMs: 1200, text: 'Click +' }],
      source: 'screen',
      bytes: mp4.length,
      share: false,
      repositoryId: binding.id,
    })

    let item
    for (let i = 0; i < 120; i++) {
      item = (await api('workspace')).recordings.find(row => row.id === id)
      assert.ok(item?.status !== 'failed' && item?.run?.state !== 'failed', 'Processing or agent failed')
      if (item?.run?.state === 'review') break
      await delay(250)
    }
    assert.equal(item?.run?.state, 'review')
    assert.equal(item?.reply, 'Windows fixture reviewed.')

    const handoff = await api('recordings/' + id + '/handoff')
    assert.ok(existsSync(handoff.videoPath))
    assert.ok(handoff.framePaths.length > 0 && handoff.framePaths.every(p => existsSync(p)))
    assert.match(await readFile(promptLog, 'utf8'), /Inspect cart total/)

    // Verify closing stdin cleanly shuts down the --managed Windows server process.
    const exited = once(host, 'exit')
    host.stdin.end()
    const [exitCode] = await exited
    assert.equal(exitCode, 0)
  })
