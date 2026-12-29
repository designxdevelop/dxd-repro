import { startAndroidCapture, startScreenCapture, type ActiveCapture } from './capture.ts'
import type { ReproDesktopApi } from './preload.ts'
import type { CaptureSource, DeliveryMode, DesktopBridgeState, ReviewAction, SendMode } from './types.ts'
import { savedDelivery, suggestWorkspaces } from './workspace.ts'
import { canReview, directSendNotice, privateDraftForReview, reviewMode } from './review.ts'
import { DEFAULT_PROJECT } from '../../shared/types.ts'

declare global {
  interface Window {
    reproDesktop: ReproDesktopApi
  }
}

const desktop = window.reproDesktop
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

let current: DesktopBridgeState | null = null
let activeCapture: ActiveCapture | null = null
let connectFields: { repo: string; input: HTMLInputElement }[] = []
let pickingScreen: symbol | null = null
let showNotes = false

function formatTime(sec: number): string {
  const m = String(Math.floor(sec / 60)).padStart(2, '0')
  const s = String(sec % 60).padStart(2, '0')
  return `${m}:${s}`
}

let lastRequestedHeight: number | undefined

async function scheduleResize() {
  if (current?.platform === 'linux') return
  await new Promise(requestAnimationFrame)
  const height = Math.ceil(el('app').getBoundingClientRect().height)
  // Avoid resizing and repositioning the native window on every timer tick.
  if (height === lastRequestedHeight) return
  lastRequestedHeight = height
  return desktop.resize(height)
}

function renderLatest(s: DesktopBridgeState) {
  const latestBtn = el<HTMLButtonElement>('latest-btn')
  const recordings = s.workspace?.recordings ?? []
  const latest = recordings.find(r => r.project === s.project)
  if (!latest) {
    latestBtn.hidden = true
    return
  }
  latestBtn.hidden = false
  el('latest-title').textContent = latest.title
  const summary = latest.run?.state === 'running'
    ? 'Codex is working…'
    : latest.run?.state === 'review'
      ? 'Codex finished · Ready for review'
      : latest.run?.state === 'failed'
        ? (latest.run.message || 'Run failed')
        : latest.status === 'queued'
          ? 'Shared with MCP'
          : 'Saved in library'
  el('latest-summary').textContent = summary
  latestBtn.onclick = () => { void desktop.openWeb('recordings/' + latest.id) }
}

function renderConnectSheet() {
  const sheet = el('connect-sheet')
  const main = el('main-content')
  const picker = el('source-picker-sheet')
  const busy = !!pickingScreen || !!connectFields.length || current?.phase !== 'idle'
  el<HTMLSelectElement>('project-select').disabled = busy || !current?.workspace || current.loading
  el<HTMLButtonElement>('settings-btn').disabled = busy || !current?.workspace
  el<HTMLButtonElement>('more-btn').disabled = busy
  if (pickingScreen) {
    sheet.hidden = true
    picker.hidden = false
    main.hidden = true
    scheduleResize()
    return
  }
  picker.hidden = true
  if (!connectFields.length) {
    sheet.hidden = true
    main.hidden = false
    return
  }
  sheet.hidden = false
  main.hidden = true
  const batch = connectFields.length > 1
  el('connect-title').textContent = batch ? 'Add ' + connectFields.length + ' repositories' : 'Add repository'
  el('connect-apply-wrap').hidden = batch
  const apply = !batch && el<HTMLInputElement>('connect-apply').checked
  el('connect-apply-hint').hidden = batch
  el('connect-apply-hint').textContent = apply
    ? 'Codex can modify files in this checkout. Review changes in Git before committing.'
    : 'Codex will investigate and reply without editing files.'
  el('connect-dirty-wrap').hidden = !apply
  const hasAstra = Boolean(current?.workspace?.astra)
  el('connect-astra-wrap').hidden = batch || !hasAstra
  el('connect-astra-link').hidden = batch || hasAstra
  el('connect-destination').textContent = batch
    ? 'Each repository gets its own read-only workspace. On upload, Repro saves a draft.'
    : 'On upload, Repro starts Codex in this folder. Recording content and code may go to your model provider.'
  const btn = el<HTMLButtonElement>('connect-submit')
  btn.textContent = batch ? 'Add ' + connectFields.length + ' workspaces' : apply ? 'Connect & allow edits' : 'Connect for review'
  const names = connectFields.map(field => field.input.value.trim().toLowerCase())
  const duplicate = new Set(names).size !== names.length
  btn.disabled = Boolean(current?.loading) || duplicate || names.some(name => !name)
  el<HTMLButtonElement>('connect-cancel').disabled = Boolean(current?.loading)
  const errEl = el('connect-error')
  errEl.textContent = duplicate ? 'Give each workspace a different name.' : current?.error ?? ''
  errEl.hidden = !errEl.textContent
  scheduleResize()
}

function render(s: DesktopBridgeState) {
  current = s
  const linux = s.platform === 'linux'
  document.documentElement.classList.toggle('linux', linux)
  // A hidden source picker may belong to a different workspace. On reopening
  // the tray, show the refreshed destination before accepting any source.
  if (s.loading && pickingScreen) {
    pickingScreen = null
    el('picker-grid').replaceChildren()
  }
  const projects = s.workspace?.projects ?? [s.project]
  const byProject = new Map(s.workspace?.repositories?.map(repo => [repo.project, repo]))
  const repo = byProject.get(s.project)
  const projSelect = el<HTMLSelectElement>('project-select')
  projSelect.innerHTML = ''
  for (const name of projects) {
    const opt = document.createElement('option')
    opt.value = name
    const checkout = byProject.get(name)
    const folder = checkout?.repo.split(/[\\/]/).filter(Boolean).at(-1)
    opt.textContent = folder && folder !== name ? name + ' · ' + folder : name
    if (name === s.project) opt.selected = true
    projSelect.appendChild(opt)
  }
  if (s.workspace && s.workspace.localAgent !== 'remote') {
    projSelect.append(new Option('Add repository…', ''))
  }
  projSelect.title = repo ? repo.project + ' · ' + repo.repo : s.project

  const timer = el('timer-display')
  timer.textContent = s.phase === 'idle' ? '00:00' : formatTime(s.elapsedSec)
  const dot = el('status-dot')
  dot.classList.toggle('recording', s.phase === 'recording')

  const offline = !s.workspace?.media
  const statusMap: Record<DesktopBridgeState['phase'], string> = {
    idle: s.loading && !s.workspace ? 'Opening workspace' : offline ? 'Local recording' : 'Ready to record',
    selecting: s.source === 'android' ? 'Connecting device' : 'Choose screen or window',
    recording: 'Recording',
    finishing: 'Finishing recording',
    review: 'Review recording',
    sending: `Saving · ${Math.round(s.progress * 100)}%`,
  }
  el('status-label').textContent = statusMap[s.phase]

  renderReview(s)
  el('idle-panel').hidden = s.phase !== 'idle'
  el('live-panel').hidden = s.phase !== 'recording'
  el('progress-panel').hidden = s.phase !== 'finishing' && s.phase !== 'sending' && s.phase !== 'selecting'
  if (s.phase === 'sending') {
    el('progress-label').textContent = `Uploading recording (${Math.round(s.progress * 100)}%)…`
    el<HTMLElement>('progress-fill').style.width = `${Math.round(s.progress * 100)}%`
  } else if (s.phase === 'selecting') {
    el('progress-label').textContent = s.source === 'android' ? 'Connecting to Android device…' :
      s.portal ? 'Choose what to share in the system picker.' : 'Starting capture…'
    el<HTMLElement>('progress-fill').style.width = '100%'
  } else if (s.phase === 'finishing') {
    el('progress-label').textContent = 'Finishing recording…'
    el<HTMLElement>('progress-fill').style.width = '100%'
  }

  if (s.phase === 'idle') {
    el('login-box').hidden = !s.signInRequired
    const sourceSel = el<HTMLSelectElement>('source-select')
    sourceSel.value = s.source
    sourceSel.disabled = s.screenRequested
    el('audio-btn').textContent = s.microphone ? 'Mic on' : 'Mic off'
    el<HTMLInputElement>('mic-check').checked = s.microphone
    el<HTMLInputElement>('sys-audio-check').checked = s.systemAudio
    el('sys-audio-row').hidden = linux || s.source === 'android'

    const needsAndroid = s.source === 'android' && !s.androidToolsReady
    const sourceHint = el('source-hint')
    if (needsAndroid) {
      sourceHint.textContent = linux ? 'Install scrcpy and adb with your package manager, then check again.'
        : 'Android USB uses scrcpy and adb. Install them for Repro or record an emulator window.'
      sourceHint.hidden = false
    } else if (s.source === 'android') {
      sourceHint.textContent = 'Connect one Android phone with USB debugging enabled.'
      sourceHint.hidden = false
    } else if (s.systemAudio) {
      sourceHint.textContent = 'System loopback audio is on.'
      sourceHint.hidden = false
    } else {
      sourceHint.hidden = true
    }

    el<HTMLSelectElement>('send-mode').value = s.sendMode
    const delSel = el<HTMLSelectElement>('delivery-select')
    delSel.value = s.delivery
    delSel.disabled = offline || s.loading

    const bindHint = el<HTMLButtonElement>('binding-hint')
    const delHint = el('delivery-hint')
    bindHint.hidden = !repo || offline
    if (repo) {
      const mode = s.delivery !== 'codex' ? 'Connected repo' : repo.apply ? 'Local edits' : 'Review only'
      const folder = repo.repo.split(/[\\/]/).filter(Boolean).at(-1) || repo.repo
      bindHint.textContent = mode + ' · ' + folder
      bindHint.title = repo.repo + ' · Manage repository'
    }
    const mcp = !offline && s.delivery === 'mcp' ? `Agents connected to ${s.project} can read this clip.` : ''
    // Immediate delivery skips review, so show the same warning before capture.
    const cloud = s.sendMode === 'immediate' && s.workspace?.workspaceId ? directSendNotice({
      workspaceId: s.workspace.workspaceId, project: s.project, repositoryId: repo?.id, delivery: s.delivery,
    }, s.workspace) : ''
    delHint.textContent = [mcp, cloud].filter(Boolean).join(' ')
    delHint.hidden = !delHint.textContent

    const notesEl = el<HTMLTextAreaElement>('notes-input')
    notesEl.hidden = !showNotes && !s.notes
    if (notesEl.value !== s.notes) notesEl.value = s.notes

    const primary = el<HTMLButtonElement>('primary-btn')
    el('request-cancel').hidden = !s.screenRequested
    if (needsAndroid) {
      primary.textContent = linux ? 'Check Android USB tools' :
        s.installingTools ? 'Installing Android USB tools…' : 'Install Android USB tools'
      primary.disabled = s.installingTools
    } else {
      primary.textContent = s.screenRequested ? 'Choose screen or window' : 'Start recording'
      primary.disabled = s.loading
    }

    const err = s.error || s.workspaceError
    el('error-row').hidden = !err
    if (err) el('error-text').textContent = err

    const noticeEl = el('notice-text')
    if (s.notice) {
      noticeEl.textContent = s.notice
      noticeEl.hidden = false
    } else if (s.workspace && !s.workspace.media) {
      noticeEl.textContent = 'Recordings stay on this PC. Install FFmpeg for the library and agent handoff.'
      noticeEl.hidden = false
    } else {
      noticeEl.hidden = true
    }

    el('transcription-link').hidden = !(s.workspace?.transcription === false && s.microphone)

    const outboxRow = el('outbox-row')
    const picker = el<HTMLSelectElement>('outbox-select')
    picker.hidden = true
    if (s.pending.length) {
      outboxRow.hidden = false
      el('outbox-folder-btn').textContent = `Saved on PC (${s.pending.length})`
      const retryable = s.pending.filter(item => canReview(item, s.workspace))
      const selected = picker.value
      picker.replaceChildren(...retryable.map(take => new Option(
        (take.interrupted ? 'Interrupted · ' : '') + take.project + ' · ' + new Date(take.createdAt).toLocaleString(), take.id,
      )))
      picker.hidden = retryable.length < 2
      if (retryable.some(item => item.id === selected)) picker.value = selected
      const retryBtn = el<HTMLButtonElement>('outbox-retry-btn')
      const selectTake = () => {
        const take = retryable.find(item => item.id === picker.value)
        retryBtn.hidden = !take
        if (!take) return
        retryBtn.textContent = take.interrupted ? 'Review interrupted clip' :
          reviewMode(take, s.sendMode, true) === 'immediate' ? 'Retry upload' : 'Review saved recording'
        retryBtn.onclick = () => { void desktop.retryTake(take.id) }
      }
      picker.onchange = selectTake
      selectTake()
    } else {
      outboxRow.hidden = true
    }
  }

  if (s.phase === 'recording') {
    el('live-mode').textContent = s.source === 'android' ? 'Android USB' : 'Screen or window'
    const count = s.markers.length
    el('mark-count').textContent = count === 1 ? '1 mark' : `${count} marks`
    el<HTMLButtonElement>('mark-btn').disabled = count >= 100
    el('hide-btn').textContent = (linux ? 'Minimize' : 'Hide') + (s.shortcuts.toggle ? ' (Ctrl+Shift+H)' : '')
    el('shortcut-hint').textContent = [
      s.shortcuts.mark && 'Ctrl+Shift+M Mark',
      s.shortcuts.stop ? 'Ctrl+Shift+R Stop' : linux ? 'Reopen Repro to stop' : 'Right-click Repro in the tray to stop',
    ].filter(Boolean).join(' · ')
  }

  const footer = el('footer')
  footer.hidden = s.phase !== 'idle'
  if (s.phase === 'idle') {
    const footConnect = el<HTMLButtonElement>('footer-connect-btn')
    footConnect.disabled = !s.workspace || s.loading
    if (!repo && !offline) {
      footConnect.textContent = 'Add repository'
      footConnect.onclick = () => void openFolderPicker(true)
    } else {
      footConnect.textContent = 'Codex & MCP'
      footConnect.onclick = () => { void desktop.openWeb('setup/codex') }
    }
    el<HTMLButtonElement>('open-repro-btn').disabled = !s.workspace
    renderLatest(s)
  }

  renderConnectSheet()
  scheduleResize()
}

async function openFolderPicker(useCurrent = false) {
  if (!current?.workspace) return
  if (current.workspace.localAgent !== 'ready') {
    await desktop.openWeb('setup/repository')
    return
  }
  const picked = await desktop.pickFolders()
  if (!picked.length || !current?.workspace) return
  const list = el('connect-fields')
  list.replaceChildren()
  const folders = suggestWorkspaces(picked, current.workspace.projects ?? [])
  if (useCurrent && folders.length === 1 && current.project !== DEFAULT_PROJECT) folders[0].project = current.project
  connectFields = folders.map(({ repo, project }) => {
    const label = document.createElement('label')
    label.className = 'field'
    const input = document.createElement('input')
    input.type = 'text'
    input.maxLength = 100
    input.value = project
    const path = document.createElement('span')
    path.className = 'mono-path small'
    path.textContent = repo
    label.append('Workspace name', input, path)
    list.appendChild(label)
    return { repo, input }
  })
  el<HTMLInputElement>('connect-apply').checked = false
  el<HTMLInputElement>('connect-dirty').checked = true
  el<HTMLInputElement>('connect-astra').checked = false
  renderConnectSheet()
  connectFields[0].input.select()
}

async function openScreenPicker() {
  if (pickingScreen) return
  if (current?.portal) return beginSelectedScreen('portal')
  const request = Symbol()
  pickingScreen = request
  const grid = el('picker-grid')
  const message = document.createElement('p')
  message.className = 'muted small'
  message.setAttribute('role', 'status')
  message.textContent = 'Finding screens and windows…'
  grid.replaceChildren(message)
  renderConnectSheet()

  const sources = await desktop.listSources(false).catch(() => null)
  if (pickingScreen !== request) return
  if (!sources?.length) {
    message.textContent = sources
      ? 'No screens or windows are available right now.'
      : 'Could not load screens and windows. Cancel and try again.'
    scheduleResize()
    return
  }
  const images = new Map<string, HTMLImageElement>()
  grid.replaceChildren()
  for (const src of sources) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'picker-item'
    const img = document.createElement('img')
    images.set(src.id, img)
    btn.title = src.name
    img.alt = ''
    if (src.thumbnail) img.src = src.thumbnail
    else if (current?.platform === 'linux') img.hidden = true
    const span = document.createElement('span')
    span.textContent = src.name
    btn.append(img, span)
    btn.onclick = () => { void beginSelectedScreen(src.id) }
    grid.appendChild(btn)
  }
  // Windows blocks the main process while starting preview enumeration. Let the
  // window expand and give quick selections a chance to skip that work entirely.
  await scheduleResize()
  if (current?.platform === 'linux') return
  await new Promise(resolve => setTimeout(resolve, 600))
  if (pickingScreen !== request) return
  const previews = await desktop.listSources(true).catch(() => [])
  if (pickingScreen !== request) return
  for (const preview of previews) {
    const img = images.get(preview.id)
    if (img) img.src = preview.thumbnail
  }
}

function closeScreenPicker() {
  pickingScreen = null
  el('picker-grid').replaceChildren()
  renderConnectSheet()
  scheduleResize()
}

async function beginSelectedScreen(sourceId: string) {
  closeScreenPicker()
  if (!current) return
  try {
    activeCapture = await startScreenCapture({
      sourceId,
      microphone: current.microphone,
      systemAudio: current.systemAudio,
      onTelemetry: (sec, markers) => {
        void desktop.updateCaptureState({ elapsedSec: sec, markers })
      },
      onInterrupted: () => {
        void stopRecording(false)
      },
    })
  } catch (error) {
    await desktop.updateCaptureState({ error: sourceId === 'portal' && error instanceof DOMException
      ? 'Nothing was shared. Try again, or check PipeWire and your desktop portal.'
      : error instanceof Error ? error.message : 'Screen capture failed.' })
  }
}

async function beginAndroid() {
  if (!current) return
  try {
    activeCapture = await startAndroidCapture({
      microphone: current.microphone,
      onInterrupted: () => { void stopRecording(false) },
      onTelemetry: (sec, markers) => {
        void desktop.updateCaptureState({ elapsedSec: sec, markers })
      },
    })
  } catch (error) {
    await desktop.updateCaptureState({ error: error instanceof Error ? error.message : 'Android capture failed.' })
  }
}

async function stopRecording(discard = false) {
  el('discard-confirm').hidden = true
  const cap = activeCapture
  activeCapture = null
  if (!cap) return
  await cap.stop(discard)
}

function markMoment() {
  if (!activeCapture) return
  const input = el<HTMLInputElement>('marker-input')
  const added = activeCapture.mark(input.value)
  if (added) input.value = ''
}

// Wire DOM events
const video = el<HTMLVideoElement>('review-video')
const scrub = el<HTMLInputElement>('scrub')
const label = el<HTMLInputElement>('review-label')
const play = el<HTMLButtonElement>('play')
const markTime = el<HTMLButtonElement>('add-time')
const send = el<HTMLButtonElement>('review-send')

function updatePosition() {
  const ms = Math.round(video.currentTime * 1000)
  scrub.value = String(ms)
  el('position').textContent = formatTime(Math.floor(ms / 1000))
  for (const pin of el('review-pins').children) {
    const element = pin as HTMLElement
    element.hidden = Math.abs(Number(element.dataset.time) - ms) > 750
  }
}

function seek(ms: number) {
  video.pause()
  video.currentTime = ms / 1000
  updatePosition()
}

function updateDuration() {
  // MediaRecorder may produce a stream without a duration in its header.
  const ms = Number.isFinite(video.duration) && video.duration > 0
    ? Math.round(video.duration * 1000) : current?.review?.take.durationMs
  scrub.max = String(ms ?? 0)
}

video.onresize = () => {
  if (!video.videoHeight) return
  // Size the overlay to the actual picture, including portrait Android takes.
  el('review-frame').style.width = Math.min(328, 220 * video.videoWidth / video.videoHeight) + 'px'
  scheduleResize()
}
video.ondurationchange = updateDuration
video.ontimeupdate = updatePosition
video.onplay = () => { play.textContent = 'Pause' }
video.onpause = () => { play.textContent = 'Play' }
video.onerror = () => {
  el('video-error').hidden = false
  scheduleResize()
}
play.onclick = () => {
  if (video.paused) void video.play().catch(() => { el('video-error').hidden = false; scheduleResize() })
  else video.pause()
}
scrub.oninput = () => seek(scrub.valueAsNumber)

function addMarker(point?: { x: number; y: number }) {
  const take = current?.review?.take
  if (!take || take.markers.length >= 100 || !video.videoWidth) return
  video.pause()
  const marker = { atMs: Math.round(video.currentTime * 1000), text: label.value.trim(), ...point }
  const markers = [...take.markers, marker].sort((a, b) => a.atMs - b.atMs)
  void desktop.editMarkers(take.id, markers)
  label.value = ''
}

video.onclick = event => {
  const rect = video.getBoundingClientRect()
  const unit = (n: number) => Math.min(1, Math.max(0, n))
  addMarker({ x: unit((event.clientX - rect.left) / rect.width), y: unit((event.clientY - rect.top) / rect.height) })
}
markTime.onclick = () => addMarker()
label.onkeydown = event => { if (event.key === 'Enter') addMarker() }

function renderReview(s: DesktopBridgeState) {
  const review = s.review
  el('meter').hidden = !!review
  el('review-panel').hidden = !review
  if (!review) {
    if (video.hasAttribute('src')) {
      video.removeAttribute('src')
      video.load()
    }
    return
  }
  const { seconds, take, url } = review
  const countdown = seconds !== null
  const draft = privateDraftForReview(review, s.workspace)
  const notice = directSendNotice(take, s.workspace)
  el('review-cloud').textContent = notice
  el('review-cloud').hidden = !notice
  el('review-draft').hidden = !draft
  const destination = take.delivery === 'codex' ? 'Run Codex' : take.delivery === 'mcp' ? 'Send to MCP' : 'Save draft'
  const timer = take.delivery === 'draft' ? 'Saving' : 'Sending'
  el('review-title').textContent = take.interrupted ? 'Interrupted recording · ' + take.project
    : (countdown ? `${timer} in ${seconds}s` : 'Review') + ' · ' + destination + ' · ' + take.project
  el('review-editor').hidden = countdown
  el('review-open').hidden = !countdown
  send.hidden = !s.workspace?.media || s.workspace.workspaceId !== take.workspaceId
  send.textContent = take.delivery === 'draft' ? 'Save draft' : 'Send now'
  el('review-discard').hidden = !take.interrupted
  el('review-help').hidden = send.hidden && !take.interrupted
  el('review-help').textContent = take.interrupted
    ? 'The clip may be incomplete. No agent will receive it.'
    : draft ? 'Save a private draft to trim or redact in the library. Cancel keeps the recording on this PC.'
      : 'Cancel keeps this recording on your PC.'
  el('review-cancel').textContent = send.hidden || take.interrupted ? 'Keep on PC' : 'Cancel'
  if (countdown) return

  if (video.src !== url) {
    label.value = ''
    el('video-error').hidden = true
    video.src = url
    updateDuration()
  }
  el('review-error').hidden = !s.error
  el('review-error').textContent = s.error
  markTime.disabled = take.markers.length >= 100
  el('pin-hint').textContent = markTime.disabled ? 'Remove a marker to add another.' : 'Click the video to pin a spot at this time.'
  const list = el('review-list')
  const pins = el('review-pins')
  list.replaceChildren()
  pins.replaceChildren()
  take.markers.forEach((marker, i) => {
    const { x, y, atMs, text } = marker
    if (x !== undefined && y !== undefined) {
      const pin = document.createElement('span')
      pin.textContent = String(i + 1)
      pin.dataset.time = String(atMs)
      pin.style.left = x * 100 + '%'
      pin.style.top = y * 100 + '%'
      pins.append(pin)
    }
    const row = document.createElement('div')
    row.className = 'live-meta'
    const jump = document.createElement('button')
    jump.className = 'link-btn'
    jump.textContent = `${i + 1} · ${formatTime(Math.floor(atMs / 1000))} ${text}`
    jump.title = jump.textContent
    jump.onclick = () => seek(atMs)
    const remove = document.createElement('button')
    remove.className = 'link-btn small'
    remove.textContent = 'Remove'
    remove.setAttribute('aria-label', 'Remove marker ' + (i + 1))
    remove.onclick = () => void desktop.editMarkers(take.id, take.markers.filter((_, index) => index !== i))
    row.append(jump, remove)
    list.append(row)
  })
  updatePosition()
}

el('send-mode').onchange = event => {
  void desktop.setSendMode((event.target as HTMLSelectElement).value as SendMode)
}
function reviewAction(action: ReviewAction) {
  if (!current?.review) return
  video.pause()
  void desktop.reviewAction(current.review.take.id, action)
}
el('review-open').onclick = () => reviewAction('review')
el('review-draft').onclick = () => reviewAction('draft')
el('review-cancel').onclick = () => reviewAction('cancel')
el('review-discard').onclick = () => reviewAction('discard')
send.onclick = () => reviewAction('send')

el('project-select').addEventListener('change', event => {
  const select = event.target as HTMLSelectElement
  if (!select.value) {
    select.value = current?.project ?? ''
    void openFolderPicker()
    return
  }
  void desktop.setProject(select.value)
})
el('settings-btn').addEventListener('click', () => { void desktop.openWeb('setup/settings') })
el('more-btn').addEventListener('click', event => {
  event.stopPropagation()
  const menu = el('more-menu')
  menu.hidden = !menu.hidden
})
document.addEventListener('click', () => { el('more-menu').hidden = true })
el('more-menu').addEventListener('click', event => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!target) return
  el('more-menu').hidden = true
  switch (target.dataset.action) {
    case 'library': void desktop.openWeb('', { view: 'library' }); break
    case 'connect': void openFolderPicker(); break
    case 'manage-repos': void desktop.openWeb('setup/repository'); break
    case 'codex': void desktop.openWeb('setup/codex'); break
    case 'settings': void desktop.openWeb('setup/settings'); break
    case 'devices': void desktop.openWeb('setup/devices'); break
    case 'reveal': void desktop.openRecordingsFolder(); break
    case 'refresh': void desktop.refresh(); break
    case 'quit': void desktop.quit(); break
  }
})

el('login-btn').addEventListener('click', () => {
  const input = el<HTMLInputElement>('password-input')
  const val = input.value
  input.value = ''
  void desktop.login(val)
})
el('password-input').addEventListener('keydown', event => {
  if (event.key === 'Enter') el('login-btn').click()
})

el('source-select').addEventListener('change', event => {
  void desktop.setSource((event.target as HTMLSelectElement).value as CaptureSource)
})
el('audio-btn').addEventListener('click', () => {
  el('audio-popover').hidden = !el('audio-popover').hidden
  scheduleResize()
})
el('mic-check').addEventListener('change', event => {
  void desktop.setAudio({ microphone: (event.target as HTMLInputElement).checked })
})
el('sys-audio-check').addEventListener('change', event => {
  void desktop.setAudio({ systemAudio: (event.target as HTMLInputElement).checked })
})

el('delivery-select').addEventListener('change', event => {
  const mode = (event.target as HTMLSelectElement).value as DeliveryMode
  if (mode === 'codex' && current?.workspace) {
    const repo = current.workspace.repositories?.find(r => r.project === current?.project)
    if (savedDelivery(current.workspace, current.project, repo?.id) !== 'codex') {
      (event.target as HTMLSelectElement).value = current.delivery
      if (repo) void desktop.openWeb('setup/repository')
      else void openFolderPicker(true)
      return
    }
  }
  void desktop.setDelivery(mode)
})

el('binding-hint').addEventListener('click', () => { void desktop.openWeb('setup/repository') })
el('notes-toggle-btn').addEventListener('click', () => {
  showNotes = !showNotes
  const notes = el<HTMLTextAreaElement>('notes-input')
  notes.hidden = !showNotes && !notes.value
  if (!notes.hidden) notes.focus()
  scheduleResize()
})
el('notes-input').addEventListener('input', event => {
  void desktop.setNotes((event.target as HTMLTextAreaElement).value)
})

el('primary-btn').addEventListener('click', () => {
  if (!current) return
  if (current.source === 'android' && !current.androidToolsReady) {
    void desktop.installAndroidTools()
    return
  }
  if (current.source === 'android') {
    void beginAndroid()
    return
  }
  void openScreenPicker()
})

el('picker-cancel').addEventListener('click', () => {
  closeScreenPicker()
  if (current?.screenRequested) void desktop.dismissScreenRequest()
})
el('request-cancel').addEventListener('click', () => void desktop.dismissScreenRequest())

el('connect-apply').addEventListener('change', renderConnectSheet)
el('connect-fields').addEventListener('input', renderConnectSheet)
el('connect-astra-link').addEventListener('click', () => {
  connectFields = []
  renderConnectSheet()
  void desktop.openWeb('setup/settings')
})
el('connect-cancel').addEventListener('click', () => {
  connectFields = []
  renderConnectSheet()
})
el('connect-submit').addEventListener('click', async () => {
  if (!connectFields.length) return
  const workspaces = connectFields.map(({ repo, input }) => ({ repo, project: input.value.trim() }))
  const apply = el<HTMLInputElement>('connect-apply').checked
  const connected = await desktop.connect(workspaces.length > 1 ? { workspaces } : {
    ...workspaces[0],
    apply,
    allowDirty: apply ? el<HTMLInputElement>('connect-dirty').checked : false,
    astra: el<HTMLInputElement>('connect-astra').checked,
  })
  if (connected) {
    connectFields = []
    renderConnectSheet()
  }
})

el('retry-connect-btn').addEventListener('click', () => { void desktop.refresh() })
el('transcription-link').addEventListener('click', () => { void desktop.openWeb('setup/settings') })
el('outbox-folder-btn').addEventListener('click', () => { void desktop.openRecordingsFolder() })
el('open-repro-btn').addEventListener('click', () => { void desktop.openRepro() })

el('hide-btn').addEventListener('click', () => { void desktop.hide() })
el('mark-btn').addEventListener('click', markMoment)
el('marker-input').addEventListener('keydown', event => {
  if (event.key === 'Enter') markMoment()
})
el('stop-btn').addEventListener('click', () => { void stopRecording(false) })
el('discard-btn').addEventListener('click', () => {
  el('discard-confirm').hidden = false
  scheduleResize()
})
el('discard-no').addEventListener('click', () => {
  el('discard-confirm').hidden = true
  scheduleResize()
})
el('discard-yes').addEventListener('click', () => { void stopRecording(true) })

desktop.onState(render)
desktop.onShortcut(action => {
  if (action === 'mark') markMoment()
  if (action === 'stop') void stopRecording(false)
})

void desktop.getState().then(render)
