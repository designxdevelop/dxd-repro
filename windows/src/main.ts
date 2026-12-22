import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  Menu,
  nativeImage,
  screen,
  shell,
  Tray,
} from 'electron'
import { autoUpdater } from 'electron-updater'
import { createWriteStream, existsSync, readFileSync, rmSync, type WriteStream } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { AndroidSession, findAndroidTools } from './android.ts'
import { Outbox } from './outbox.ts'
import { appDataRoot, PrefsStore } from './prefs.ts'
import { ReviewTimer, validMarkers } from './review.ts'
import { WorkspaceAuthError, WorkspaceRuntime } from './runtime.ts'
import { chooseRepositoryFolders, WorkspaceWindow } from './workspace-window.ts'
import { savedDelivery } from './workspace.ts'
import type { CaptureSource, ConnectInput, DeliveryMode, DesktopBridgeState, Marker, OfflineTake, SendMode, WorkspaceState } from './types.ts'

const POPOVER_WIDTH = 360
const POPOVER_MAX_HEIGHT = 640

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

app.setAppUserModelId('dev.repro.windows')
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient('repro', process.execPath, [resolve(process.argv[1])])
} else {
  app.setAsDefaultProtocolClient('repro')
}

function resourcesDirectory(): string {
  if (app.isPackaged) return process.resourcesPath
  const staged = resolve(__dirname, '../../artifacts/win-staging')
  if (existsSync(staged)) return staged
  return resolve(__dirname, '../..')
}

const resourcesDir = resourcesDirectory()
const supportDir = appDataRoot()
let workspaceWindow: WorkspaceWindow
const runtime = new WorkspaceRuntime({ resourcesDir, supportDir, cookies: () => workspaceWindow.session.cookies })
const outbox = new Outbox(supportDir)
const prefs = new PrefsStore(supportDir)

let tray: Tray | null = null
let win: BrowserWindow | null = null
let popoverHeight = 460
let quitting = false
let askingToQuit = false
let preventBlurHide = false
let lastBlurAt = 0
let pendingDisplayId: string | null = null
let pendingSystemAudio = false
let activeScreen: OfflineTake | null = null
let activeAndroid: { session: AndroidSession; take: OfflineTake; micStream?: WriteStream; micPath?: string } | null = null

const stored = prefs.get()
const state: DesktopBridgeState = {
  platform: 'win32',
  workspace: null,
  workspaceError: null,
  signInRequired: false,
  loading: false,
  phase: 'idle',
  progress: 0,
  project: 'General',
  delivery: 'draft',
  sendMode: stored.sendMode,
  review: null,
  source: stored.source,
  microphone: stored.microphone,
  systemAudio: stored.systemAudio,
  notes: '',
  elapsedSec: 0,
  markers: [],
  androidToolsReady: false,
  installingTools: false,
  pending: outbox.pending(),
  screenRequested: false,
  shortcuts: { mark: false, stop: false, toggle: false },
  notice: null,
  error: null,
}

function trayImage(recording: boolean) {
  const name = recording ? 'tray-active' : 'tray-idle'
  const img = nativeImage.createEmpty()
  for (const [scale, suffix] of [[1, '-16.png'], [2, '-32.png']] as const) {
    const file = join(__dirname, name + suffix)
    if (existsSync(file)) img.addRepresentation({ scaleFactor: scale, buffer: readFileSync(file) })
  }
  return img
}

function refreshAndroidReady() {
  const tools = findAndroidTools(supportDir)
  state.androidToolsReady = Boolean(tools.adb && tools.scrcpy)
}

function workspaceKey(): string {
  return state.workspace?.workspaceId || 'offline'
}

function activeBinding() {
  return state.workspace?.repositories?.find(r => r.project === state.project)
}

function canRunCodex(ws = state.workspace): boolean {
  return !!ws && savedDelivery(ws, state.project, activeBinding()?.id) === 'codex'
}

function restoreDelivery() {
  const saved = prefs.delivery(workspaceKey(), state.project)
  state.delivery = state.workspace ? savedDelivery(state.workspace, state.project, saved) : 'draft'
}

function saveSelection(delivery?: Record<string, string>) {
  const id = state.workspace?.workspaceId
  if (!id) return
  const patch = { project: state.project, delivery }
  prefs.setWorkspace(id, patch)
  state.notice = null
  void runtime.savePreferences(patch, id).catch(() => {
    if (state.workspace?.workspaceId !== id) return
    state.notice = 'Could not sync your selection. Check the workspace and On stop before recording.'
    pushState()
  })
}

function applyWorkspace(ws: WorkspaceState) {
  state.workspace = ws
  state.signInRequired = false
  state.workspaceError = null
  const wsId = ws.workspaceId || 'offline'
  const serverPrefs = ws.preferences?.workspaceId === ws.workspaceId ? ws.preferences : undefined
  if (serverPrefs) prefs.setWorkspace(wsId, serverPrefs)
  const preferred = prefs.project(wsId)
  const projects = ws.projects ?? ['General']
  state.project = preferred && projects.includes(preferred) ? preferred : projects[0] || 'General'
  restoreDelivery()
  state.pending = outbox.pending()
  refreshAndroidReady()
}

function pushState() {
  if (tray) {
    const isRec = state.phase === 'recording'
    tray.setImage(trayImage(isRec))
    tray.setToolTip(isRec ? `Repro · Recording ${formatElapsed(state.elapsedSec)}` : 'Repro — Click to record')
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send('state:update', { ...state })
  }
}

function formatElapsed(seconds: number): string {
  const m = String(Math.floor(seconds / 60)).padStart(2, '0')
  const s = String(seconds % 60).padStart(2, '0')
  return `${m}:${s}`
}

function setRecordingShortcuts(enabled: boolean) {
  globalShortcut.unregisterAll()
  state.shortcuts = { mark: false, stop: false, toggle: false }
  if (!enabled) return
  state.shortcuts.mark = globalShortcut.register('CommandOrControl+Shift+M', () => {
    win?.webContents.send('capture:shortcut', 'mark')
  })
  state.shortcuts.stop = globalShortcut.register('CommandOrControl+Shift+R', () => {
    win?.webContents.send('capture:shortcut', 'stop')
  })
  state.shortcuts.toggle = globalShortcut.register('CommandOrControl+Shift+H', togglePopover)
}

async function refreshWorkspace() {
  if (state.phase !== 'idle' || state.loading) return
  state.loading = true
  pushState()
  try {
    const ws = await runtime.connect()
    applyWorkspace(ws)
  } catch (error) {
    state.workspace = null
    state.delivery = 'draft'
    if (error instanceof WorkspaceAuthError) {
      state.signInRequired = true
      state.workspaceError = null
    } else {
      state.signInRequired = false
      state.workspaceError = 'Workspace unavailable. Recordings stay on this PC.'
    }
  } finally {
    state.loading = false
    pushState()
  }
}

const reviewTimer = new ReviewTimer()

function afterCapture(take: OfflineTake) {
  state.notes = ''
  state.markers = []
  if (state.sendMode === 'immediate') return uploadTake(take)
  return openReview(take, state.sendMode === 'countdown')
}

function openReview(take: OfflineTake, countdown = false) {
  state.error = null
  state.phase = 'review'
  state.review = { take, url: pathToFileURL(outbox.moviePath(take)).href, seconds: null }
  showPopover(false)
  if (countdown && state.workspace?.media) {
    reviewTimer.start(seconds => {
      if (state.review?.take.id !== take.id) return
      state.review.seconds = seconds
      pushState()
    }, () => finishReview(take.id, 'send'))
  } else {
    pushState()
  }
}

function finishReview(id: string, action: 'review' | 'send' | 'cancel') {
  const review = state.review
  if (!review || review.take.id !== id || state.phase !== 'review') return
  reviewTimer.stop()
  if (action === 'review') {
    review.seconds = null
    pushState()
    return
  }
  state.review = null
  if (action === 'send') return uploadTake(review.take)
  state.pending = outbox.pending()
  state.phase = 'idle'
  state.notice = 'Recording saved on this PC.'
  pushState()
}

async function uploadTake(take: OfflineTake) {
  state.pending = outbox.pending()
  if (!state.workspace?.media) {
    state.phase = 'idle'
    state.notice = 'Saved locally on this PC. Reopen when the workspace is ready to upload.'
    pushState()
    return
  }
  state.phase = 'sending'
  state.progress = 0
  state.error = null
  pushState()
  try {
    await outbox.upload(take, runtime, p => {
      state.progress = p
      pushState()
    })
    state.pending = outbox.pending()
    state.notice = null
    state.phase = 'idle'
    pushState()
    await refreshWorkspace()
  } catch (error) {
    state.pending = outbox.pending()
    state.phase = 'idle'
    state.error = error instanceof Error ? error.message : 'Could not send recording. Saved locally for retry.'
    pushState()
  }
}

function positionPopover() {
  if (!win) return
  const bounds = tray?.getBounds()
  const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()
  const area = display.workArea
  const width = POPOVER_WIDTH
  const height = Math.max(240, Math.min(popoverHeight, POPOVER_MAX_HEIGHT, area.height - 24))
  let x = area.x + area.width - width - 12
  let y = area.y + area.height - height - 12
  if (bounds && bounds.width > 0 && bounds.height > 0) {
    x = Math.round(bounds.x + bounds.width / 2 - width / 2)
    if (bounds.y > area.y + area.height / 2) {
      y = bounds.y - height - 8
    } else if (bounds.y + bounds.height <= area.y + 40) {
      y = area.y + 8
    }
  }
  x = Math.max(area.x + 8, Math.min(x, area.x + area.width - width - 8))
  y = Math.max(area.y + 8, Math.min(y, area.y + area.height - height - 8))
  // At fractional display scales, reusing getSize() can compound rounding on every move.
  win.setBounds({ x, y, width, height }, false)
}

function showPopover(refresh = true) {
  if (!win) return
  if (!win.isVisible()) {
    positionPopover()
    win.show()
  }
  win.focus()
  if (refresh) void refreshWorkspace()
}

function togglePopover() {
  if (!win) return
  if (win.isVisible()) {
    win.hide()
  } else if (state.phase === 'idle' && Date.now() - lastBlurAt < 180) {
    return
  } else {
    showPopover()
  }
}

function buildContextMenu() {
  const rec = state.phase === 'recording'
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: 'Open Repro', enabled: state.phase === 'idle' && !!(state.workspace || workspaceWindow.exists), click: openRepro },
    { label: win?.isVisible() ? 'Hide recorder' : 'Open recorder', click: () => (win?.isVisible() ? win.hide() : showPopover()) },
    ...(rec
      ? [
          { label: state.shortcuts.mark ? 'Mark moment (Ctrl+Shift+M)' : 'Mark moment', click: () => win?.webContents.send('capture:shortcut', 'mark') },
          { label: state.shortcuts.stop ? 'Stop recording (Ctrl+Shift+R)' : 'Stop recording', click: () => win?.webContents.send('capture:shortcut', 'stop') },
        ]
      : [
          { label: 'Open library', enabled: Boolean(state.workspace), click: () => openWorkspace('', { view: 'library' }) },
          { label: 'Settings…', enabled: Boolean(state.workspace), click: () => openWorkspace('setup/settings') },
        ]),
    { type: 'separator' },
    { label: 'Quit Repro', click: () => { void requestQuit() } },
  ]
  return Menu.buildFromTemplate(items)
}

function openRepro() {
  if (state.phase !== 'idle') return
  // Resume the current review, dialog or session without navigating away from it.
  if (workspaceWindow.focus()) return win?.hide()
  return openWorkspace('', { view: 'library' })
}

async function openWorkspace(path: string, query?: Record<string, string>) {
  try {
    // The taskbar window may have switched projects since the tray was last open.
    if (!win?.isVisible() && workspaceWindow.exists) await refreshWorkspace()
    if (!state.workspace || state.phase !== 'idle') return showPopover(false)
    win?.hide()
    await workspaceWindow.open(runtime.browserURL(path, state.project, query))
  } catch {
    state.error = 'Could not open the workspace. Refresh Repro and try again.'
    showPopover()
  }
}

async function requestQuit() {
  if (askingToQuit || quitting || !win) return
  askingToQuit = true
  try {
    // A hidden library or idle tray can have an older snapshot of the worker.
    const current = runtime.managed ? await runtime.fetchWorkspace().catch(() => state.workspace) : null
    const working = current?.recordings?.some(row => row.status === 'processing' ||
      row.transcriptState === 'pending' || row.run?.state === 'running' || row.run?.state === 'waiting')
    const pending = await workspaceWindow.hasPendingWork()
    const capturing = state.phase !== 'idle'
    if (pending || capturing || working || state.notes.trim()) {
      preventBlurHide = true
      showPopover(false)
      const res = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Keep running', 'Quit Repro'],
        defaultId: 0, cancelId: 0,
        title: 'Quit Repro?',
        message: capturing ? 'Interrupt the current recording or upload?' : 'Quit with unfinished work?',
        detail: 'Unsaved edits can be lost. Quitting interrupts active transfers and local agent runs.',
      })
      if (res.response !== 1) return
    }
    quitting = true
    setRecordingShortcuts(false)
    if (activeAndroid) {
      await activeAndroid.session.stop(activeAndroid.micPath, true).catch(() => {})
      activeAndroid = null
    }
    workspaceWindow.quit()
    runtime.close()
    app.quit()
  } finally {
    askingToQuit = false
    preventBlurHide = false
  }
}

function requestScreen() {
  if (state.phase === 'idle' && !state.installingTools) {
    state.screenRequested = true
    state.source = 'display'
    pushState()
  }
  // Refresh the web workspace's active project and its saved destination before
  // enabling the source picker. A link never starts recording on its own.
  showPopover()
}

function setupIPC(popover: BrowserWindow) {
  // Scope every privileged recorder operation to the bundled popover.
  const ipcMain = popover.webContents.ipc
  popover.webContents.session.setDisplayMediaRequestHandler((request, callback) => {
    if (!pendingDisplayId || request.frame !== popover.webContents.mainFrame) {
      callback({})
      return
    }
    const id = pendingDisplayId
    const audio = pendingSystemAudio
    pendingDisplayId = null
    callback({
      video: { id, name: 'Repro capture' },
      ...(audio ? { audio: 'loopback' } : {}),
    })
  })

  ipcMain.handle('prefs:send-mode', (_event, mode: SendMode) => {
    if (state.phase !== 'idle' || !['immediate', 'countdown', 'review'].includes(mode)) return
    prefs.setSendMode(mode)
    state.sendMode = mode
    pushState()
  })
  ipcMain.handle('review:action', (_event, id: string, action: 'review' | 'send' | 'cancel') =>
    finishReview(id, action))
  ipcMain.handle('review:markers', (_event, id: string, markers: Marker[]) => {
    const review = state.review
    if (!review || review.take.id !== id || review.seconds !== null || !validMarkers(markers)) return
    try {
      review.take = outbox.finalizeTake(review.take, markers, review.take.durationMs)
      state.error = null
    } catch {
      state.error = 'Could not save marker changes. Check available disk space.'
    }
    pushState()
  })

  ipcMain.handle('state:get', () => ({ ...state }))

  ipcMain.handle('window:resize', (_event, height: number) => {
    if (!win || !Number.isFinite(height)) return
    popoverHeight = Math.round(height)
    positionPopover()
  })

  ipcMain.handle('window:hide', () => win?.hide())
  ipcMain.handle('app:quit', () => requestQuit())
  ipcMain.handle('workspace:open', openRepro)
  ipcMain.handle('workspace:refresh', () => refreshWorkspace())

  ipcMain.handle('workspace:login', async (_event, password: string) => {
    state.error = null
    try {
      await runtime.login(password)
      await refreshWorkspace()
    } catch (error) {
      state.error = error instanceof Error ? error.message : 'Sign-in failed.'
      pushState()
    }
  })

  ipcMain.handle('prefs:project', (_event, project: string) => {
    if (state.phase !== 'idle' || state.loading || !state.workspace?.projects?.includes(project)) return
    state.project = project
    saveSelection()
    restoreDelivery()
    pushState()
  })

  ipcMain.handle('prefs:delivery', (_event, delivery: DeliveryMode) => {
    if (state.phase !== 'idle' || state.loading || !state.workspace?.media) return
    let value: string = delivery
    if (delivery === 'codex') {
      const repo = activeBinding()
      if (!repo || !canRunCodex()) return
      value = repo.id
    }
    state.delivery = delivery
    saveSelection({ [state.project]: value })
    pushState()
  })

  ipcMain.handle('prefs:source', (_event, source: CaptureSource) => {
    if (state.phase !== 'idle' || state.screenRequested) return
    state.source = source === 'android' ? 'android' : 'display'
    prefs.setAudioAndSource({ source: state.source })
    refreshAndroidReady()
    state.error = null
    pushState()
  })

  ipcMain.handle('prefs:audio', (_event, patch: { microphone?: boolean; systemAudio?: boolean }) => {
    if (state.phase !== 'idle') return
    if (typeof patch.microphone === 'boolean') state.microphone = patch.microphone
    if (typeof patch.systemAudio === 'boolean') state.systemAudio = patch.systemAudio
    prefs.setAudioAndSource({ microphone: state.microphone, systemAudio: state.systemAudio })
    pushState()
  })

  ipcMain.handle('prefs:notes', (_event, notes: string) => {
    state.notes = String(notes ?? '').slice(0, 4000)
  })

  ipcMain.handle('capture:dismiss-request', () => {
    state.screenRequested = false
    state.source = prefs.get().source
    pushState()
  })

  ipcMain.handle('repo:pick', async () => {
    if (!win) return []
    preventBlurHide = true
    try {
      const paths = await chooseRepositoryFolders(win, true)
      showPopover(false)
      return paths
    } finally {
      preventBlurHide = false
    }
  })

  ipcMain.handle('repo:connect', async (_event, input: ConnectInput) => {
    if (!state.workspace?.workspaceId || state.phase !== 'idle' || state.loading) return false
    const workspaceId = state.workspace.workspaceId
    state.loading = true
    state.error = null
    pushState()
    try {
      const added = await runtime.connectRepositories(input, workspaceId)
      const [repo] = added
      const fresh = await runtime.connect()
      if (fresh.workspaceId !== workspaceId) throw new Error('The workspace changed. Reopen the original workspace.')
      applyWorkspace(fresh)
      state.project = repo.project
      state.delivery = 'workspaces' in input ? 'draft' : savedDelivery(fresh, repo.project, repo.id)
      const delivery = Object.fromEntries(added.map(item => [item.project, state.delivery === 'codex' ? item.id : 'draft']))
      saveSelection(delivery)
      return true
    } catch (error) {
      state.error = error instanceof Error ? error.message : 'Could not connect repository.'
      return false
    } finally {
      state.loading = false
      pushState()
    }
  })

  ipcMain.handle('android:install', async () => {
    if (state.installingTools || state.phase !== 'idle') return
    state.installingTools = true
    state.error = null
    pushState()
    try {
      await runtime.installAndroidTools()
      refreshAndroidReady()
      state.notice = 'Android USB tools installed for Repro.'
    } catch (error) {
      state.error = error instanceof Error ? error.message : 'Android USB install failed.'
    } finally {
      state.installingTools = false
      pushState()
    }
  })

  ipcMain.handle('sources:list', async (_event, previews: boolean) => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: previews ? { width: 240, height: 150 } : { width: 0, height: 0 },
      fetchWindowIcons: false,
    })
    return sources
      .filter(src => src.name !== 'Repro' && (!previews || !src.thumbnail.isEmpty()))
      .map(src => ({
        id: src.id,
        name: src.name,
        kind: src.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: previews ? src.thumbnail.toDataURL() : '',
      }))
  })

  ipcMain.handle('capture:begin-screen', (_event, input: { sourceId: string; ext: 'mp4' | 'webm' }) => {
    if (state.phase !== 'idle' || state.loading) throw new Error('The recorder is busy.')
    pendingDisplayId = input.sourceId
    pendingSystemAudio = state.systemAudio
    const take = outbox.begin({
      workspaceId: workspaceKey(),
      project: state.project,
      title: '',
      notes: state.notes,
      source: 'screen',
      delivery: state.delivery,
      repositoryId: state.delivery === 'codex' ? activeBinding()?.id : undefined,
      ext: input.ext,
    })
    activeScreen = take
    state.phase = 'recording'
    state.elapsedSec = 0
    state.markers = []
    state.error = null
    state.notice = null
    state.screenRequested = false
    setRecordingShortcuts(true)
    pushState()
    return take
  })

  ipcMain.handle('capture:chunk', async (_event, id: string, data: ArrayBuffer) => {
    await outbox.writeChunk(id, Buffer.from(data))
  })

  ipcMain.handle('capture:finish-screen', async (_event, input: {
    id: string
    markers: Marker[]
    durationMs: number
    discard: boolean
  }) => {
    const take = activeScreen
    if (!take || take.id !== input.id) throw new Error('This recording is no longer active.')
    activeScreen = null
    setRecordingShortcuts(false)
    pendingDisplayId = null
    state.phase = 'finishing'
    pushState()
    let saved: OfflineTake
    try {
      if (input.discard) {
        await outbox.discard(input.id)
        state.phase = 'idle'
        state.pending = outbox.pending()
        pushState()
        return
      }
      await outbox.finishStream(input.id)
      // Keep the exact workspace and repository chosen before capture, even if
      // the user has since switched projects in the library.
      saved = outbox.finalizeTake(take, input.markers, input.durationMs)
    } catch (error) {
      await outbox.discard(input.id).catch(() => {})
      state.phase = 'idle'
      state.error = error instanceof Error ? error.message : 'Could not save recording.'
      pushState()
      return
    }
    return afterCapture(saved)
  })

  ipcMain.handle('capture:begin-android', async (_event, withMic: boolean) => {
    if (state.phase !== 'idle' || state.loading || state.screenRequested) throw new Error('The recorder is busy.')
    state.phase = 'selecting'
    state.error = null
    state.notice = null
    pushState()

    const take = outbox.begin({
      workspaceId: workspaceKey(),
      project: state.project,
      title: '',
      notes: state.notes,
      source: 'phone',
      delivery: state.delivery,
      repositoryId: state.delivery === 'codex' ? activeBinding()?.id : undefined,
      ext: 'mp4',
    })
    // Close empty Screen MP4 placeholder handle; AndroidSession writes Recording.mp4 directly on stop.
    await outbox.finishStream(take.id)

    let micStream: WriteStream | undefined
    let micPath: string | undefined
    if (withMic) {
      micPath = join(outbox.directory(take.id), 'mic.webm')
      micStream = createWriteStream(micPath, { flags: 'w', mode: 0o600 })
    }
    const android = new AndroidSession(outbox.moviePath(take), resourcesDir)
    try {
      await android.start(supportDir)
    } catch (error) {
      micStream?.close()
      rmSync(outbox.directory(take.id), { recursive: true, force: true })
      state.phase = 'idle'
      state.error = error instanceof Error ? error.message : 'Could not start Android USB recording.'
      pushState()
      throw error
    }

    activeAndroid = { session: android, take, micStream, micPath }
    state.phase = 'recording'
    state.elapsedSec = 0
    state.markers = []
    setRecordingShortcuts(true)
    pushState()
    return take
  })

  ipcMain.handle('capture:mic-chunk', async (_event, _id: string, data: ArrayBuffer) => {
    const stream = activeAndroid?.micStream
    if (!stream) return
    if (!stream.write(Buffer.from(data))) {
      await new Promise<void>((done, fail) => {
        stream.once('drain', done)
        stream.once('error', fail)
      })
    }
  })

  ipcMain.handle('capture:finish-android', async (_event, input: {
    id: string
    markers: Marker[]
    durationMs: number
    discard: boolean
  }) => {
    setRecordingShortcuts(false)
    const active = activeAndroid
    activeAndroid = null
    if (!active || active.take.id !== input.id) {
      state.phase = 'idle'
      pushState()
      return
    }
    state.phase = 'finishing'
    pushState()
    let saved: OfflineTake
    if (active.micStream) {
      await new Promise<void>(done => {
        active.micStream!.once('finish', done)
        active.micStream!.end()
      })
    }
    try {
      await active.session.stop(active.micPath, input.discard)
      if (input.discard) {
        await outbox.discard(input.id)
        state.phase = 'idle'
        state.pending = outbox.pending()
        pushState()
        return
      }
      saved = outbox.finalizeTake(active.take, input.markers, input.durationMs)
    } catch (error) {
      await outbox.discard(input.id).catch(() => {})
      state.phase = 'idle'
      state.error = error instanceof Error ? error.message : 'Android USB capture failed.'
      pushState()
      return
    }
    return afterCapture(saved)
  })

  ipcMain.handle('capture:telemetry', (_event, input: { elapsedSec?: number; markers?: Marker[]; error?: string | null }) => {
    if (typeof input.elapsedSec === 'number') state.elapsedSec = input.elapsedSec
    if (Array.isArray(input.markers)) state.markers = input.markers
    if (input.error !== undefined) state.error = input.error
    pushState()
  })

  ipcMain.handle('outbox:retry', async (_event, id: string) => {
    if (state.phase !== 'idle') return
    const take = outbox.retryable(state.workspace).find(item => item.id === id)
    if (!take) return
    if (state.sendMode !== 'immediate') return openReview(take)
    await uploadTake(take)
  })

  ipcMain.handle('outbox:reveal', () => {
    void shell.openPath(outbox.root)
  })

  ipcMain.handle('web:open', (_event, path: string, query?: Record<string, string>) => {
    return openWorkspace(path, query)
  })
}

function createWindow() {
  win = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: popoverHeight,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#0f0f10',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-frame-navigate', event => event.preventDefault())
  win.webContents.on('will-redirect', event => event.preventDefault())
  setupIPC(win)
  win.on('blur', () => {
    lastBlurAt = Date.now()
    if (!preventBlurHide && state.phase === 'idle') {
      win?.hide()
    }
  })
  win.on('close', event => {
    if (!quitting) {
      event.preventDefault()
      win?.hide()
    }
  })

  void win.loadFile(join(__dirname, 'popover.html'))
}

function activateRecorder(argv: string[]) {
  if (argv.includes('repro://record/screen')) return requestScreen()
  showPopover()
}

app.on('second-instance', (_event, argv) => activateRecorder(argv))

app.on('before-quit', event => {
  if (quitting || !win) return
  event.preventDefault()
  void requestQuit()
})

app.on('window-all-closed', () => {
  // Stay resident in the Windows system tray like a background menu bar app.
})

function startUpdates() {
  // The ZIP has no NSIS installation to update.
  if (!app.isPackaged || !existsSync(join(app.getPath('exe'), '..', 'Uninstall Repro.exe'))) return
  autoUpdater.disableDifferentialDownload = true
  autoUpdater.disableWebInstaller = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('error', error => console.warn('Windows update failed:', error.message))
  const check = () => {
    if (state.phase !== 'idle' || quitting) return
    void autoUpdater.checkForUpdates().then(result => result?.downloadPromise).catch(() => { /* reported by the error listener */ })
  }
  setTimeout(check, 30_000).unref()
  setInterval(check, 6 * 60 * 60 * 1000).unref()
}

app.whenReady().then(() => {
  workspaceWindow = new WorkspaceWindow(runtime.origin, requestScreen)
  createWindow()
  startUpdates()
  tray = new Tray(trayImage(false))
  tray.setToolTip('Repro — Click to record')
  tray.on('click', togglePopover)
  tray.on('right-click', () => tray?.popUpContextMenu(buildContextMenu()))
  refreshAndroidReady()
  activateRecorder(process.argv)
})
