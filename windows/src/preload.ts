import { contextBridge, ipcRenderer } from 'electron'
import type { CaptureSource, ConnectInput, DeliveryMode, DesktopBridgeState, DesktopSource, Marker, OfflineTake, SendMode } from './types.ts'

const api = {
  getState: (): Promise<DesktopBridgeState> => ipcRenderer.invoke('state:get'),
  onState: (listener: (state: DesktopBridgeState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: DesktopBridgeState) => listener(state)
    ipcRenderer.on('state:update', wrapped)
    return () => ipcRenderer.removeListener('state:update', wrapped)
  },
  onShortcut: (listener: (action: 'mark' | 'stop') => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, action: 'mark' | 'stop') => listener(action)
    ipcRenderer.on('capture:shortcut', wrapped)
    return () => ipcRenderer.removeListener('capture:shortcut', wrapped)
  },
  resize: (height: number): Promise<void> => ipcRenderer.invoke('window:resize', height),
  refresh: (): Promise<void> => ipcRenderer.invoke('workspace:refresh'),
  login: (password: string): Promise<void> => ipcRenderer.invoke('workspace:login', password),
  setProject: (project: string): Promise<void> => ipcRenderer.invoke('prefs:project', project),
  setDelivery: (delivery: DeliveryMode): Promise<void> => ipcRenderer.invoke('prefs:delivery', delivery),
  setSendMode: (mode: SendMode): Promise<void> => ipcRenderer.invoke('prefs:send-mode', mode),
  reviewAction: (id: string, action: 'review' | 'send' | 'cancel'): Promise<void> =>
    ipcRenderer.invoke('review:action', id, action),
  editMarkers: (id: string, markers: Marker[]): Promise<void> => ipcRenderer.invoke('review:markers', id, markers),
  setSource: (source: CaptureSource): Promise<void> => ipcRenderer.invoke('prefs:source', source),
  setAudio: (patch: { microphone?: boolean; systemAudio?: boolean }): Promise<void> => ipcRenderer.invoke('prefs:audio', patch),
  setNotes: (notes: string): Promise<void> => ipcRenderer.invoke('prefs:notes', notes),
  pickFolders: (): Promise<string[]> => ipcRenderer.invoke('repo:pick'),
  connect: (input: ConnectInput): Promise<boolean> => ipcRenderer.invoke('repo:connect', input),
  installAndroidTools: (): Promise<void> => ipcRenderer.invoke('android:install'),
  listSources: (previews: boolean): Promise<DesktopSource[]> => ipcRenderer.invoke('sources:list', previews),
  beginScreenTake: (input: { sourceId: string; ext: 'mp4' | 'webm' }): Promise<OfflineTake> =>
    ipcRenderer.invoke('capture:begin-screen', input),
  writeChunk: (id: string, data: ArrayBuffer): Promise<void> => ipcRenderer.invoke('capture:chunk', id, data),
  finishScreenTake: (input: { id: string; markers: Marker[]; durationMs: number; discard: boolean }): Promise<void> =>
    ipcRenderer.invoke('capture:finish-screen', input),
  beginAndroidTake: (withMic: boolean): Promise<OfflineTake> => ipcRenderer.invoke('capture:begin-android', withMic),
  writeMicChunk: (id: string, data: ArrayBuffer): Promise<void> => ipcRenderer.invoke('capture:mic-chunk', id, data),
  finishAndroidTake: (input: { id: string; markers: Marker[]; durationMs: number; discard: boolean }): Promise<void> =>
    ipcRenderer.invoke('capture:finish-android', input),
  updateCaptureState: (input: { elapsedSec?: number; markers?: Marker[]; error?: string | null }): Promise<void> =>
    ipcRenderer.invoke('capture:telemetry', input),
  retryTake: (id: string): Promise<void> => ipcRenderer.invoke('outbox:retry', id),
  openRecordingsFolder: (): Promise<void> => ipcRenderer.invoke('outbox:reveal'),
  dismissScreenRequest: (): Promise<void> => ipcRenderer.invoke('capture:dismiss-request'),
  openRepro: (): Promise<void> => ipcRenderer.invoke('workspace:open'),
  openWeb: (path: string, query?: Record<string, string>): Promise<void> => ipcRenderer.invoke('web:open', path, query),
  hide: (): Promise<void> => ipcRenderer.invoke('window:hide'),
  quit: (): Promise<void> => ipcRenderer.invoke('app:quit'),
}

contextBridge.exposeInMainWorld('reproDesktop', api)
export type ReproDesktopApi = typeof api
