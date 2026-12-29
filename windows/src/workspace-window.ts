import { BrowserWindow, dialog, Menu, screen, session } from 'electron'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MAX_REPO_BATCH } from '../../shared/types.ts'
import { isVideoDownload, isWorkspacePage, navigateWorkspace } from './workspace.ts'

export async function chooseRepositoryFolders(parent: BrowserWindow, multiple: boolean): Promise<string[]> {
  const result = await dialog.showOpenDialog(parent, {
    title: multiple ? 'Choose up to ' + MAX_REPO_BATCH + ' trusted Git repository folders' : 'Choose a trusted Git repository',
    buttonLabel: multiple ? 'Choose folders' : 'Choose folder',
    properties: multiple ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
  })
  if (result.canceled || parent.isDestroyed()) return []
  if (result.filePaths.length > (multiple ? MAX_REPO_BATCH : 1)) {
    await dialog.showMessageBox(parent, { message: 'Select up to ' + MAX_REPO_BATCH + ' repositories at a time.' })
    return []
  }
  return result.filePaths
}

/** One taskbar window, independent of the always-on-top capture popover. */
export class WorkspaceWindow {
  // Persist IndexedDB so an interrupted import can be recovered after a restart.
  readonly session = session.fromPartition('persist:repro-workspace')
  private view?: BrowserWindow
  private navigating = Promise.resolve()
  private downloads = 0
  private readonly origin: string
  private readonly record: () => void

  constructor(origin: string, record: () => void, private onHide?: () => void) {
    this.origin = origin
    this.record = record

    const allowPermission = (sender: Electron.WebContents | null, name: string, main: boolean) =>
      !!sender && sender === this.view?.webContents && main && isWorkspacePage(origin, sender.getURL()) &&
      (name === 'clipboard-sanitized-write' || name === 'fullscreen')
    this.session.setPermissionCheckHandler((sender, name, _origin, details) =>
      allowPermission(sender, name, details.isMainFrame))
    this.session.setPermissionRequestHandler((sender, name, reply, details) =>
      reply(allowPermission(sender, name, details.isMainFrame)))
    this.session.setDisplayMediaRequestHandler((_request, reply) => reply({}))
    this.session.webRequest.onBeforeRequest((request, reply) => {
      const url = URL.parse(request.url)
      reply({ cancel: url?.origin !== origin || !['http:', 'blob:'].includes(url.protocol) })
    })
    this.session.on('will-download', (event, item, sender) => {
      if (sender !== this.view?.webContents || item.getURLChain().length > 1 ||
          !isVideoDownload(origin, item.getURL(), item.getFilename())) {
        event.preventDefault()
        return
      }
      item.setSaveDialogOptions({ title: 'Save recording' })
      this.downloads++
      item.once('done', (_event, result) => {
        this.downloads--
        if (result === 'interrupted' && this.view) {
          void dialog.showMessageBox(this.view, { type: 'error', message: 'Could not save the video. Try downloading it again.' })
        }
      })
    })
  }

  private create() {
    const area = screen.getPrimaryDisplay().workAreaSize
    const view = new BrowserWindow({
      title: 'Repro',
      width: Math.min(1160, area.width), height: Math.min(820, area.height),
      minWidth: 640, minHeight: 480,
      show: false,
      backgroundColor: '#0f0f10',
      webPreferences: {
        session: this.session,
        preload: join(__dirname, 'workspace-preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    })
    view.removeMenu()
    const contents = view.webContents
    contents.setUserAgent(contents.getUserAgent() + ' ReproDesktop/1')
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', event => {
      if (!event.isMainFrame || !isWorkspacePage(this.origin, event.url)) event.preventDefault()
    })
    contents.on('will-redirect', event => event.preventDefault())
    contents.ipc.on('workspace:record', event => {
      if (view.isFocused() && event.senderFrame === contents.mainFrame &&
          isWorkspacePage(this.origin, contents.getURL())) this.record()
    })
    let picking = false
    contents.ipc.handle('workspace:choose-folders', async (event, multiple: boolean) => {
      if (picking || typeof multiple !== 'boolean' || !view.isFocused() || event.senderFrame !== contents.mainFrame ||
          !isWorkspacePage(this.origin, contents.getURL())) return []
      picking = true
      try {
        const folders = await chooseRepositoryFolders(view, multiple)
        return !view.isDestroyed() && event.senderFrame === contents.mainFrame &&
          isWorkspacePage(this.origin, contents.getURL()) ? folders : []
      } finally {
        picking = false
      }
    })
    contents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
      if (!isEditable && !selectionText) return
      Menu.buildFromTemplate([
        { role: 'cut', visible: isEditable, enabled: editFlags.canCut },
        { role: 'copy', enabled: editFlags.canCopy },
        { role: 'paste', visible: isEditable, enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: editFlags.canSelectAll },
      ]).popup({ window: view })
    })
    contents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'w') {
        event.preventDefault()
        view.close()
      }
    })
    // Closing the workspace keeps its editor and transfers alive in the tray.
    view.on('close', event => {
      event.preventDefault()
      view.hide()
      this.onHide?.()
      void contents.executeJavaScript('document.querySelectorAll("video").forEach(video => video.pause())').catch(() => {})
    })
    view.on('closed', () => { this.view = undefined })
    contents.on('render-process-gone', () => view.destroy())
    this.view = view
    return view
  }

  get exists() { return !!this.view }

  focus(): boolean {
    if (!this.view) return false
    if (this.view.isMinimized()) this.view.restore()
    this.view.show()
    this.view.focus()
    return true
  }

  open(target: string) {
    const view = this.view ?? this.create()
    this.focus()
    // Serialize rapid tray actions while the first page is loading.
    const task = this.navigating.then(async () => {
      const firstLoad = !view.webContents.getURL()
      try {
        await navigateWorkspace(view.webContents, this.origin, target)
      } catch (error) {
        if (firstLoad && !view.isDestroyed()) view.destroy()
        throw error
      }
    })
    this.navigating = task.catch(() => {})
    return task
  }

  async hasPendingWork(): Promise<boolean> {
    if (this.downloads) return true
    const contents = this.view?.webContents
    if (!contents || !isWorkspacePage(this.origin, contents.getURL())) return false
    // If the renderer is unresponsive, ask before quitting instead of hanging.
    return Promise.race([
      contents.executeJavaScript('Boolean(window.reproHasPendingWork?.())').catch(() => true),
      delay(2000, true, { ref: false }),
    ])
  }

  quit() {
    // Only called after the main process has checked for pending work and
    // confirmed any interruption. A normal close merely hides the window.
    this.view?.destroy()
  }
}
