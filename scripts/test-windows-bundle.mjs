import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, realpath as fsRealpath } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const realpath = promisify(fsRealpath.native)
const resources = resolve(process.env.REPRO_WIN_RESOURCES || 'artifacts/windows/win-unpacked/resources')

// Only run this on a clean Windows runner. A developer's PC may already
// have a recorder and a real library listening on the desktop port.
test('Open Repro shows the packaged workspace and restores a video after closing',
  { skip: process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true', timeout: 120_000 }, async t => {
    const { _electron } = await import('playwright')
    const base = await mkdtemp(join(tmpdir(), 'repro-windows-ui-'))
    const app = await _electron.launch({
      executablePath: resolve(resources, '..', 'Repro.exe'),
      args: ['--user-data-dir=' + join(base, 'profile'), '--disable-gpu'],
      env: { ...process.env, LOCALAPPDATA: base, REPRO_DATA_DIR: join(base, 'data'), REPRO_WHISPER_MODEL: 'off' },
      timeout: 40_000,
    })
    t.after(async () => {
      await app.close()
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    })
    const recorder = await app.firstWindow({ timeout: 15_000 })
    const open = recorder.getByRole('button', { name: 'Open Repro', exact: true })
    await open.waitFor({ timeout: 15_000 })
    assert.match(recorder.url(), /popover\.html$/)
    const [library] = await Promise.all([app.waitForEvent('window', { timeout: 25_000 }), open.click({ timeout: 20_000 })])
    library.setDefaultTimeout(12_000)
    await library.getByRole('button', { name: 'Sessions', exact: true }).click()
    await library.getByRole('button', { name: 'Browse recordings' }).click()
    await library.locator('.row-open').first().click()
    await library.locator('video.player').waitFor()
    assert.equal(new URL(library.url()).pathname, '/recordings/example')
    assert.equal(await library.evaluate(() => typeof window.reproChooseFolders), 'function')
    const win = await app.browserWindow(library)
    // Exercise the native close button. CDP keys go straight to the page
    // and may bypass Electron's main-process keyboard shortcuts.
    await win.evaluate(window => window.close())
    for (let i = 0; i < 100 && await win.evaluate(window => window.isVisible()); i++) await delay(50)
    assert.equal(await win.evaluate(window => window.isVisible()), false)
    // A second launch brings up the existing tray controls.
    await app.evaluate(({ app }) => app.emit('second-instance', {}, [process.execPath]))
    await open.click({ timeout: 15_000 })
    for (let i = 0; i < 100 && !await win.evaluate(window => window.isVisible()); i++) await delay(50)
    assert.equal(await win.evaluate(window => window.isVisible()), true)
    assert.equal(app.windows().length, 2)
    assert.equal(new URL(library.url()).pathname, '/recordings/example')
    await library.locator('video.player').waitFor()
  })

test('Windows app.asar contains the built Electron entry, preloads and recorder assets',
  { skip: process.platform !== 'win32' && !process.env.REPRO_WIN_RESOURCES }, async () => {
    const require = createRequire(new URL('../windows/package.json', import.meta.url))
    const { extractFile, statFile } = require('@electron/asar')
    const archive = join(resources, 'app.asar')
    const manifest = JSON.parse(extractFile(archive, 'package.json').toString())
    assert.equal(manifest.main, 'dist/main.cjs')
    for (const file of [
      'main.cjs', 'preload.cjs', 'workspace-preload.cjs', 'popover.html', 'popover.js', 'popover.css',
      'tray-idle-16.png', 'tray-idle-32.png', 'tray-active-16.png', 'tray-active-32.png',
    ]) {
      const entry = join('dist', file)
      const info = statFile(archive, entry, false)
      assert.ok(!info.unpacked && !info.link && info.size > 0, 'Expected a packed file: ' + entry)
      assert.deepEqual(extractFile(archive, entry), await readFile(join('windows', entry)), 'Changed in app.asar: ' + entry)
    }
  })

test('Windows bundle verifies LGPL FFmpeg, direct handoff and sending a draft to a different workspace',
  { skip: process.platform !== 'win32', timeout: 240_000 }, async t => {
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
    const batch = ['Dashboard', 'Checkout API'].map(project => ({ project, repo: join(base, project) }))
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

    for (const folder of [repo, ...batch.map(item => item.repo)]) {
      await mkdir(folder)
      execFileSync('git', ['init', '-q', folder], { cwd: base, windowsHide: true })
    }
    await writeFile(standInJs, `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ cwd: process.cwd(), prompt: fs.readFileSync(0, 'utf8') }));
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
    async function upload(project, repositoryId) {
      const id = randomUUID()
      assert.equal((await api('uploads/' + id + '?offset=0', 'PUT', mp4)).offset, mp4.length)
      await api('uploads/' + id + '/complete', 'POST', {
        project, title: 'Windows smoke check', notes: 'Inspect cart total',
        markers: [{ atMs: 1200, text: 'Click +' }], source: 'screen', bytes: mp4.length, share: false, repositoryId,
      })
      return id
    }

    async function waitFor(id, state) {
      for (let i = 0; i < 240; i++) {
        const item = (await api('workspace')).recordings.find(row => row.id === id)
        assert.ok(item?.status !== 'failed' && item?.run?.state !== 'failed', 'Processing or agent failed')
        if (item && (state === 'draft' ? item.status === 'draft' : item.run?.state === 'review')) return item
        await delay(250)
      }
      assert.fail('Timed out waiting for ' + state)
    }

    const id = await upload('General', binding.id)
    const item = await waitFor(id, 'review')
    assert.equal(item?.reply, 'Windows fixture reviewed.')

    const handoff = await api('recordings/' + id + '/handoff')
    assert.ok(existsSync(handoff.videoPath))
    assert.ok(handoff.framePaths.length > 0 && handoff.framePaths.every(p => existsSync(p)))
    assert.match(JSON.parse(await readFile(promptLog, 'utf8')).prompt, /Inspect cart total/)

    const [first, target] = await api('repositories/batch', 'POST', batch)
    assert.notEqual(first.id, target.id)
    assert.deepEqual([first, target].map(({ project, apply }) => ({ project, apply })),
      batch.map(({ project }) => ({ project, apply: false })))
    const draftId = await upload(first.project)
    const draft = await waitFor(draftId, 'draft')
    assert.ok(!draft.run)
    const metadata = { project: target.project, title: draft.title, notes: 'Review the discount', markers: draft.markers }
    await api('recordings/' + draftId + '/agent', 'POST', {
      repositoryId: target.id, edits: { expectedUpdatedAt: draft.updatedAt, metadata },
    })
    const sent = await waitFor(draftId, 'review')
    assert.equal(sent.project, target.project)
    assert.equal(sent.run.repositoryId, target.id)
    assert.equal(sent.run.apply, false)
    const trace = JSON.parse(await readFile(promptLog, 'utf8'))
    assert.equal(await realpath(trace.cwd), await realpath(batch[1].repo))
    assert.match(trace.prompt, /Review the discount/)

    // Verify closing stdin cleanly shuts down the --managed Windows server process.
    const exited = once(host, 'exit')
    host.stdin.end()
    const [exitCode] = await exited
    assert.equal(exitCode, 0)
  })
