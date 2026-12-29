// Invoked by test-linux-bundle inside a virtual desktop with isolated D-Bus,
// HOME and XDG dirs. Never capture the display of the user running the suite.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readdir, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron } from 'playwright'

const binary = process.argv[2]
assert.equal(binary, join(process.env.HOME, '.local/bin/repro'))
const wayland = process.env.XDG_SESSION_TYPE === 'wayland'
const microphone = wayland && process.env.REPRO_LINUX_AUDIO === 'synthetic'
if (wayland) {
  assert.equal(process.env.WLR_BACKENDS, 'headless')
  assert.equal(process.env.XDG_RUNTIME_DIR, join(process.env.HOME, 'test-runtime'))
  if (microphone) assert.equal(process.env.PULSE_RUNTIME_PATH, join(process.env.XDG_RUNTIME_DIR, 'synthetic-input'))
} else assert.match(process.env.XAUTHORITY ?? '', /xvfb-run/)
const probe = createServer().listen(4319, '127.0.0.1')
await once(probe, 'listening')
await new Promise(resolve => probe.close(resolve))

const app = await _electron.launch({
  executablePath: binary, args: ['--disable-gpu', '--user-data-dir=' + join(process.env.HOME, 'profile')],
  env: { ...process.env, REPRO_WHISPER_MODEL: 'off' }, timeout: 20_000,
})
const watchdog = setTimeout(() => {
  console.error('Timed out waiting for the test desktop to close')
  app.process().kill('SIGKILL')
}, 85_000).unref()
try {
  const page = await app.firstWindow({ timeout: 15_000 })
  page.setDefaultTimeout(12_000)
  page.on('pageerror', error => console.error(error.message))
  const waitText = (selector, text) => page.locator(selector).filter({ hasText: text }).waitFor()
  await waitText('#status-label', 'Ready to record')
  const state = () => page.evaluate(() => window.reproDesktop.getState())
  const ready = await state()
  assert.equal(ready.platform, 'linux')
  assert.equal(ready.portal, wayland)
  assert.equal(ready.systemAudio, false)
  assert.equal(ready.workspace.recordings.length, 0)
  console.log('Opened an empty desktop workspace on', ready.platform)
  const diagnostic = await fetch('http://127.0.0.1:4319/api/diagnostics', {
    method: 'POST', headers: { 'X-Repro': '1', 'Content-Type': 'application/json', 'X-Repro-Workspace': ready.workspace.workspaceId },
    body: JSON.stringify({ project: ready.project }), signal: AbortSignal.timeout(15_000),
  })
  assert.equal(diagnostic.status, 200)
  assert.equal((await diagnostic.json()).media, 'ready')
  console.log('Decoded and exported the packaged setup sample')
  assert.equal(await page.locator('#sys-audio-row').isVisible(), false)
  const win = await app.browserWindow(page)
  assert.equal(await win.evaluate(window => window.isResizable()), true)
  await win.evaluate(window => window.setSize(900, 600))
  assert.ok(await page.locator('#app').evaluate(el => el.clientWidth <= 460))

  // An external link may request a recording, but choosing a source always
  // requires user action. Only the disposable virtual screen is available.
  await app.evaluate(({ app }) => app.emit('second-instance', {}, ['repro', 'repro://record/screen']))
  await waitText('#primary-btn', 'Choose screen or window')
  assert.equal(await page.locator('.picker-item').count(), 0)
  await page.evaluate(() => window.reproDesktop.setAudio({ microphone: false, systemAudio: true }))
  assert.equal((await state()).systemAudio, false)
  if (wayland) {
    await page.locator('#primary-btn').click()
    let cancelled = await state()
    for (let i = 0; i < 100 && !cancelled.error; i++) {
      await delay(75)
      cancelled = await state()
    }
    assert.equal(cancelled.phase, 'idle')
    assert.equal(cancelled.pending.length, 0)
    assert.equal(cancelled.workspace.recordings.length, 0)
    assert.match(cancelled.error || '', /Nothing was shared/)
    await waitText('#error-text', 'Nothing was shared')
    console.log('Declined sharing without recording')
  }
  // A static virtual display can stop producing frames when nothing moves.
  await page.addStyleTag({ content: '@keyframes sample{to{opacity:.2}} .header{animation:sample 500ms linear infinite alternate}' })
  async function capture(marker) {
    await page.locator('#primary-btn').click()
    if (!wayland) await page.locator('.picker-item').first().click()
    await waitText('#status-label', 'Recording')
    await page.locator('#marker-input').fill(marker)
    await page.locator('#mark-btn').click()
    await waitText('#mark-count', '1 mark')
  }
  async function checkDraft(id, marker, audio) {
    let item
    for (let i = 0; i < 100; i++) {
      const ws = await (await fetch('http://127.0.0.1:4319/api/workspace')).json()
      item = ws.recordings.find(row => row.id === id)
      if (item && item.status !== 'processing') break
      await delay(200)
    }
    assert.equal(item?.status, 'draft', item?.error)
    assert.equal(item.sharedAt, null)
    assert.equal(item.run, undefined)
    assert.equal(item.markers[0].text, marker)
    assert.equal(item.hasAudio, audio)
    return item
  }

  await page.locator('#delivery-select').selectOption('mcp')
  await page.locator('#send-mode').selectOption('review')
  await capture('Clean stop')
  await waitText('#timer-display', '00:02')
  await page.locator('#stop-btn').click()
  await page.locator('#review-send').waitFor()
  const clean = (await state()).review
  assert.equal(clean.seconds, null)
  assert.equal(clean.take.delivery, 'mcp')
  assert.ok(!clean.take.interrupted)
  await page.locator('#review-draft').click()
  await waitText('#status-label', 'Ready to record')
  await checkDraft(clean.take.id, 'Clean stop', false)
  assert.equal((await state()).delivery, 'mcp')
  console.log('Saved one take privately without changing the MCP preference')

  // Even an immediate destination must wait for review on interruption.
  await page.locator('#send-mode').selectOption('immediate')
  await page.evaluate(mic => window.reproDesktop.setAudio({ microphone: mic }), microphone)
  await capture('Synthetic checkout')
  const dir = join(process.env.XDG_DATA_HOME, 'repro/Recordings')
  const [take] = await readdir(dir)
  const folder = join(dir, take)
  let bytes = 0
  for (let i = 0; i < 100; i++) {
    const movie = (await readdir(folder)).find(file => file.startsWith('Recording.'))
    bytes = movie ? (await stat(join(folder, movie))).size : 0
    if (bytes > 5000 && (await state()).elapsedSec >= 3) break
    await delay(120)
  }
  assert.ok(bytes > 5000, 'Pre-crash bytes ' + bytes + ', error ' + (await state()).error)
  console.log('Captured', bytes, 'bytes before forced renderer crash')

  // Kill the renderer. The recorder must stop without sending anything and
  // leave a reviewable take in the original workspace after a reload.
  await win.evaluate(window => new Promise(resolve => {
    window.webContents.once('did-finish-load', () => resolve(true))
    window.webContents.forcefullyCrashRenderer()
  }))
  // Playwright marks the old Page as crashed. Read the replacement through
  // the native window, which survives the renderer exiting.
  const restored = fn => win.evaluate((window, js) => window.webContents.executeJavaScript(js), fn)
  const recovered = () => restored('window.reproDesktop.getState()')
  let recovery = await recovered()
  for (let i = 0; i < 100 && !recovery.review; i++) {
    await delay(50)
    recovery = await recovered()
  }
  assert.ok(recovery.review, recovery.error || recovery.phase)
  assert.match(await restored('document.querySelector("#review-title").textContent'), /Interrupted recording/)
  assert.equal(recovery.review.take.markers[0].text, 'Synthetic checkout')
  assert.equal(recovery.review.take.delivery, 'draft')
  assert.equal(recovery.review.seconds, null)
  assert.deepEqual(recovery.workspace.recordings.map(row => row.id), [clean.take.id])
  console.log('Restored a private review with one marker')
  assert.equal(await restored('document.querySelector("#review-send").innerText'), 'Save draft')
  await restored('document.querySelector("#review-send").click()')
  const item = await checkDraft(recovery.review.take.id, 'Synthetic checkout', microphone)
  if (microphone) {
    const recorded = await fetch('http://127.0.0.1:4319/api/recordings/' + item.id + '/video')
    assert.ok(recorded.ok)
    const decoded = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-i', 'pipe:0', '-map', '0:a:0',
      '-af', 'volumedetect', '-f', 'null', '-'], { input: Buffer.from(await recorded.arrayBuffer()), encoding: 'utf8', timeout: 10_000 })
    assert.equal(decoded.status, 0, decoded.stderr)
    const volume = decoded.stderr.match(/mean_volume: ([-.\d]+) dB/)
    assert.ok(volume && Number(volume[1]) > -70, decoded.stderr)
    console.log('Decoded synthetic microphone audio from recovered MP4')
  }
  const [library] = await Promise.all([app.waitForEvent('window', { timeout: 15_000 }),
    restored('document.querySelector("#open-repro-btn").click()')])
  await library.locator('.row-open').first().click({ timeout: 12_000 })
  const video = library.locator('video.player')
  await video.waitFor({ timeout: 12_000 })
  assert.equal(new URL(library.url()).pathname, '/recordings/' + item.id)
  await video.evaluate(movie => { movie.muted = true; return movie.play() })
  await library.waitForFunction(() => {
    const movie = document.querySelector('video.player')
    return movie?.videoWidth > 0 && movie.currentTime > 0
  }, undefined, { timeout: 12_000 })
  await video.evaluate(movie => movie.pause())
  console.log('Played the recovered recording in the library')
  library.setDefaultTimeout(12_000)
  const button = name => library.getByRole('button', { name, exact: true })
  await button('Trim and redact').click()
  await button('Mask area').click()
  await button('Draw a mask on the recording').press('Enter')
  if (microphone) await button('Mute audio').click()
  await button('Create private copy').click()
  await library.getByRole('heading', { name: 'Edited recording', exact: true }).waitFor()
  const copyId = new URL(library.url()).pathname.split('/').at(-1)
  assert.notEqual(copyId, item.id)
  const edited = await checkDraft(copyId, '', false)
  await library.getByText('Draft', { exact: true }).waitFor()
  assert.equal(edited.reviewCopy, true)
  assert.equal(edited.receipt, undefined)
  await button('Preview handoff').click()
  await library.getByText('No audio', { exact: true }).waitFor()
  await library.waitForFunction(() => {
    const frames = document.querySelectorAll('.evidence-frames img')
    return frames.length > 0 && [...frames].every(frame => frame.naturalWidth > 0)
  })
  await button('Back to recording').click()
  console.log('Rendered and previewed a private masked copy with no audio')
  const view = await app.browserWindow(library)
  await view.evaluate(window => window.close())
  for (let i = 0; i < 100 && await view.evaluate(window => window.isVisible()); i++) await delay(30)
  assert.equal(await view.evaluate(window => window.isVisible()), false)
  assert.equal(await win.evaluate(window => window.isVisible() && !window.isMinimized()), true)
} catch (error) {
  // A failed assertion mid-capture would leave a native quit prompt open.
  const child = app.process()
  if (child.exitCode === null && !child.signalCode) {
    const exit = once(child, 'exit')
    child.kill('SIGKILL')
    await exit
  }
  throw error
}
await app.close()
clearTimeout(watchdog)
