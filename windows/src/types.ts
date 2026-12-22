export type CaptureSource = 'display' | 'android'
export type DeliveryMode = 'draft' | 'mcp' | 'codex'

export type SendMode = 'immediate' | 'countdown' | 'review'

export interface Marker {
  x?: number
  y?: number
  atMs: number
  text: string
}

export interface Repository {
  id: string
  project: string
  repo: string
  apply: boolean
  allowDirty?: boolean
  astra?: boolean
  model?: string
}

export type WorkspaceFolder = Pick<Repository, 'project' | 'repo'>
export type ConnectInput = (WorkspaceFolder & { apply: boolean; allowDirty: boolean; astra: boolean }) |
  { workspaces: WorkspaceFolder[] }

export interface WorkspacePreferences {
  project?: string
  delivery?: Record<string, string>
  workspaceId: string
}

export interface WorkspaceRecording {
  id: string
  project: string
  title: string
  durationMs: number
  status: string
  transcriptState?: string
  reply?: string | null
  error?: string | null
  run?: { state: string; message?: string }
}

export interface WorkspaceState {
  authenticated: boolean
  requiresPassword?: boolean
  workspaceId?: string
  media?: boolean
  transcription?: boolean
  projects?: string[]
  repositories?: Repository[]
  recordings?: WorkspaceRecording[]
  localAgent?: 'ready' | 'unavailable' | 'remote'
  astra?: boolean
  preferences?: WorkspacePreferences
}

export interface OfflineTake {
  id: string
  workspaceId: string
  project: string
  title: string
  notes: string
  source: 'screen' | 'phone'
  delivery: DeliveryMode
  repositoryId?: string
  markers: Marker[]
  durationMs: number
  ext: 'mp4' | 'webm'
  createdAt: string
}

export interface DesktopSource {
  id: string
  name: string
  kind: 'screen' | 'window'
  thumbnail: string
}

export interface DesktopBridgeState {
  platform: 'win32'
  workspace: WorkspaceState | null
  workspaceError: string | null
  signInRequired: boolean
  loading: boolean
  phase: 'idle' | 'selecting' | 'recording' | 'finishing' | 'sending' | 'review'
  sendMode: SendMode
  review: { take: OfflineTake; url: string; seconds: number | null } | null
  progress: number
  project: string
  delivery: DeliveryMode
  source: CaptureSource
  microphone: boolean
  systemAudio: boolean
  notes: string
  elapsedSec: number
  markers: Marker[]
  androidToolsReady: boolean
  installingTools: boolean
  pending: OfflineTake[]
  screenRequested: boolean
  shortcuts: { mark: boolean; stop: boolean; toggle: boolean }
  notice: string | null
  error: string | null
}
