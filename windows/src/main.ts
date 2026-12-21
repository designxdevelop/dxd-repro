import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  Tray,
} from 'electron'
import { autoUpdater } from 'electron-updater'
import { createWriteStream, existsSync, readFileSync, rmSync, type WriteStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { AndroidSession, findAndroidTools } from './android.ts'
import { Outbox } from './outbox.ts'
import { appDataRoot, PrefsStore } from './prefs.ts'
import { WorkspaceAuthError, WorkspaceRuntime } from './runtime.ts'
import type { CaptureSource, DeliveryMode, DesktopBridgeState, Marker, OfflineTake, WorkspaceState } from './types.ts'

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
const runtime = new WorkspaceRuntime({ resourcesDir, supportDir })
const outbox = new Outbox(supportDir)
const prefs = new PrefsStore(supportDir)

let tray: Tray | null = null
let win: BrowserWindow | null = null
let popoverHeight = 460
let quitting = false
let preventBlurHide = false
let lastBlurAt = 0
let lastPrefsSig: string | null = null
let pendingDisplayId: string | null = null
let pendingSystemAudio = false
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
  const repo = activeBinding()
  if (!ws || !repo || ws.localAgent !== 'ready') return false
  return !repo.astra || Boolean(ws.astra)
}

function restoreDelivery() {
  if (!state.workspace?.media) {
    state.delivery = 'draft'
    return
  }
  const saved = prefs.delivery(workspaceKey(), state.project)
  if (saved === 'mcp') {
    state.delivery = 'mcp'
    return
  }
  const repo = activeBinding()
  if (canRunCodex() && repo && saved === repo.id) {
    state.delivery = 'codex'
    return
  }
  state.delivery = 'draft'
}

function applyWorkspace(ws: WorkspaceState) {
  state.workspace = ws
  state.signInRequired = false
  state.workspaceError = null
  const wsId = ws.workspaceId || 'offline'
  const serverPrefs = ws.preferences?.workspaceId === ws.workspaceId ? ws.preferences : undefined
  const sig = serverPrefs
    ? (serverPrefs.project ?? '') + '|' + Object.entries(serverPrefs.delivery ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',')
    : null
  if (serverPrefs && sig !== lastPrefsSig) {
    lastPrefsSig = sig
    if (serverPrefs.project && ws.projects?.includes(serverPrefs.project)) {
      prefs.setProject(wsId, serverPrefs.project)
    }
    if (serverPrefs.delivery) {
      for (const [proj, val] of Object.entries(serverPrefs.delivery)) {
        prefs.setDelivery(wsId, proj, val)
      }
    }
  } else if (!serverPrefs) {
    lastPrefsSig = null
  }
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

function showPopover() {
  if (!win) return
  if (win.isVisible()) {
    win.focus()
    return
  }
  positionPopover()
  win.show()
  win.focus()
  void refreshWorkspace()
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
    { label: win?.isVisible() ? 'Hide Repro' : 'Open Repro', click: () => (win?.isVisible() ? win.hide() : showPopover()) },
    ...(rec
      ? [
          { label: state.shortcuts.mark ? 'Mark moment (Ctrl+Shift+M)' : 'Mark moment', click: () => win?.webContents.send('capture:shortcut', 'mark') },
          { label: state.shortcuts.stop ? 'Stop recording (Ctrl+Shift+R)' : 'Stop recording', click: () => win?.webContents.send('capture:shortcut', 'stop') },
        ]
      : [
          { label: 'Open library', enabled: Boolean(state.workspace), click: () => openExternalPath('', { view: 'library' }) },
          { label: 'Settings…', enabled: Boolean(state.workspace), click: () => openExternalPath('setup/settings') },
        ]),
    { type: 'separator' },
    { label: 'Quit Repro', click: () => { void requestQuit() } },
  ]
  return Menu.buildFromTemplate(items)
}

function openExternalPath(path: string, query?: Record<string, string>) {
  const target = runtime.browserURL(path, state.project, query)
  const parsed = new URL(target)
  if (parsed.origin !== runtime.origin) return
  win?.hide()
  void shell.openExternal(parsed.toString())
}

function hasActiveBackgroundWork(): boolean {
  return Boolean(
    state.workspace?.recordings?.some(row => ['processing', 'in_progress'].includes(row.status) || row.run?.state === 'running' || row.run?.state === 'waiting'),
  )
}

async function requestQuit() {
  if (state.phase === 'recording' || state.phase === 'sending') {
    showPopover()
    const res = await dialog.showMessageBox(win!, {
      type: 'question',
      buttons: ['Cancel', 'Quit anyway'],
      defaultId: 0,
      title: 'Recording in progress',
      message: state.phase === 'recording' ? 'Stop and discard the current recording?' : 'Upload is still finishing.',
      detail: 'Quitting now interrupts the active capture.',
    })
    if (res.response !== 1) return
  } else if (runtime.managed && hasActiveBackgroundWork()) {
    preventBlurHide = true
    try {
      const res = await dialog.showMessageBox(win!, {
        type: 'question',
        buttons: ['Keep running', 'Quit Repro'],
        defaultId: 0,
        title: 'Repro is still processing',
        message: 'Quit Repro while a recording or agent run is active?',
        detail: 'Quitting closes the local Repro workspace and interrupts active work.',
      })
      if (res.response !== 1) return
    } finally {
      preventBlurHide = false
    }
  }
  quitting = true
  setRecordingShortcuts(false)
  if (activeAndroid) {
    await activeAndroid.session.stop(activeAndroid.micPath, true).catch(() => {})
    activeAndroid = null
  }
  runtime.close()
  app.quit()
}

function handleDeepLinks(argv: string[]) {
  if (argv.some(arg => arg === 'repro://record/screen')) {
    if (state.phase === 'idle' && !state.installingTools) {
      state.screenRequested = true
      state.source = 'display'
      pushState()
    }
    showPopover()
  }
}

function setupIPC() {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    if (!pendingDisplayId) {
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

  ipcMain.handle('state:get', () => ({ ...state }))

  ipcMain.handle('window:resize', (_event, height: number) => {
    if (!win || !Number.isFinite(height)) return
    popoverHeight = Math.round(height)
    positionPopover()
  })

  ipcMain.handle('window:hide', () => win?.hide())
  ipcMain.handle('app:quit', () => requestQuit())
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
    if (state.phase !== 'idle' || !state.workspace?.projects?.includes(project)) return
    state.project = project
    const wsId = workspaceKey()
    prefs.setProject(wsId, project)
    restoreDelivery()
    pushState()
    if (state.workspace.workspaceId) {
      void runtime.savePreferences({ project }, state.workspace.workspaceId).catch(() => {})
    }
  })

  ipcMain.handle('prefs:delivery', (_event, delivery: DeliveryMode) => {
    if (state.phase !== 'idle' || !state.workspace?.media) return
    let value: string = delivery
    if (delivery === 'codex') {
      const repo = activeBinding()
      if (!repo || !canRunCodex()) return
      value = repo.id
    }
    state.delivery = delivery
    state.notice = null
    const wsId = workspaceKey()
    prefs.setDelivery(wsId, state.project, value)
    pushState()
    if (state.workspace.workspaceId) {
      void runtime.savePreferences({ delivery: { [state.project]: value } }, state.workspace.workspaceId).catch(() => {})
    }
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
    pushState()
  })

  ipcMain.handle('repo:pick', async () => {
    if (!win) return null
    preventBlurHide = true
    try {
      const result = await dialog.showOpenDialog(win, {
        title: 'Choose the root of a Git repository you trust',
        buttonLabel: 'Choose repository',
        properties: ['openDirectory'],
      })
      showPopover()
      return result.canceled || !result.filePaths.length ? null : result.filePaths[0]
    } finally {
      preventBlurHide = false
    }
  })

  ipcMain.handle('repo:connect', async (_event, input: {
    repo: string
    project: string
    apply: boolean
    allowDirty: boolean
    astra: boolean
  }) => {
    if (!state.workspace?.workspaceId || state.phase !== 'idle' || state.loading) return
    state.loading = true
    state.error = null
    pushState()
    try {
      const repo = await runtime.connectRepository({
        ...input,
        workspaceId: state.workspace.workspaceId,
      })
      const fresh = await runtime.connect()
      applyWorkspace(fresh)
      state.project = repo.project
      prefs.setProject(fresh.workspaceId || 'offline', repo.project)
      state.delivery = canRunCodex(fresh) ? 'codex' : 'draft'
      if (fresh.workspaceId && state.delivery === 'codex') {
        prefs.setDelivery(fresh.workspaceId, repo.project, repo.id)
        void runtime.savePreferences({ project: repo.project, delivery: { [repo.project]: repo.id } }, fresh.workspaceId).catch(() => {})
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : 'Could not connect repository.'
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
    if (state.phase !== 'idle') throw new Error('A capture is already running.')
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
    setRecordingShortcuts(false)
    pendingDisplayId = null
    state.phase = 'finishing'
    pushState()
    try {
      if (input.discard) {
        await outbox.discard(input.id)
        state.phase = 'idle'
        state.pending = outbox.pending()
        pushState()
        return
      }
      await outbox.finishStream(input.id)
      const pending = outbox.pending()
      const current = pending.find(item => item.id === input.id)
      const take = current ?? {
        id: input.id,
        workspaceId: workspaceKey(),
        project: state.project,
        title: 'Screen recording',
        notes: state.notes,
        source: 'screen' as const,
        delivery: state.delivery,
        repositoryId: state.delivery === 'codex' ? activeBinding()?.id : undefined,
        markers: input.markers,
        durationMs: input.durationMs,
        ext: (existsSync(outbox.moviePath({ id: input.id, ext: 'mp4' })) ? 'mp4' : 'webm') as 'mp4' | 'webm',
        createdAt: new Date().toISOString(),
      }
      const saved = outbox.finalizeTake(take, input.markers, input.durationMs)
      state.notes = ''
      state.markers = []
      await uploadTake(saved)
    } catch (error) {
      await outbox.discard(input.id).catch(() => {})
      state.phase = 'idle'
      state.error = error instanceof Error ? error.message : 'Could not save recording.'
      pushState()
    }
  })

  ipcMain.handle('capture:begin-android', async (_event, withMic: boolean) => {
    if (state.phase !== 'idle') throw new Error('A capture is already running.')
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
      const saved = outbox.finalizeTake(active.take, input.markers, input.durationMs)
      state.notes = ''
      state.markers = []
      await uploadTake(saved)
    } catch (error) {
      await outbox.discard(input.id).catch(() => {})
      state.phase = 'idle'
      state.error = error instanceof Error ? error.message : 'Android USB capture failed.'
      pushState()
    }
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
    await uploadTake(take)
  })

  ipcMain.handle('outbox:reveal', () => {
    void shell.openPath(outbox.root)
  })

  ipcMain.handle('web:open', (_event, path: string, query?: Record<string, string>) => {
    openExternalPath(path, query)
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

app.on('second-instance', (_event, argv) => {
  handleDeepLinks(argv)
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

app.whenReady().then(async () => {
  setupIPC()
  createWindow()
  startUpdates()
  tray = new Tray(trayImage(false))
  tray.setToolTip('Repro — Click to record')
  tray.on('click', togglePopover)
  tray.on('right-click', () => tray?.popUpContextMenu(buildContextMenu()))
  refreshAndroidReady()
  handleDeepLinks(process.argv)
  await refreshWorkspace()
})
