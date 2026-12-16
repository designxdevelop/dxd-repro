export type FeedbackStatus = 'queued' | 'in_progress' | 'resolved'
export type TimedText = { atMs: number; text: string }
export type State = FeedbackStatus | 'draft' | 'processing' | 'failed'
export type TranscriptState = 'pending' | 'ready' | 'unavailable' | 'failed' | 'silent'
export type Repository = {
  id: string
  project: string
  repo: string
  apply: boolean
  model?: string
  astra?: boolean
}
export type AgentRun = {
  repositoryId: string
  state: 'waiting' | 'running' | 'review' | 'failed' | 'cancelled'
  apply: boolean
  startedAt?: string
  endedAt?: string
  message?: string
  analysis?: { state: 'running' } | { state: 'ready'; text: string }
}

export interface Recording {
  id: string
  title: string
  project: string
  notes: string
  markers: TimedText[]
  source: 'screen' | 'upload'
  durationMs: number
  hasAudio: boolean
  width: number
  height: number
  transcript: TimedText[]
  transcriptState: TranscriptState
  createdAt: string
  updatedAt: string
  sharedAt: string | null
  status: State
  reply: string | null
  error: string | null
  sendWhenReady?: boolean
  run?: AgentRun
}

export type Feedback = Recording & { status: FeedbackStatus; sharedAt: string }
export type Metadata = Pick<Recording, 'title' | 'project' | 'notes' | 'markers'>
export type Connection = {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
  prefix: string
  project: string | null
}
export type Device = {
  id: string
  name: string
  project: string
  destination: 'draft' | 'codex' | 'mcp'
  apply: boolean
  astra: boolean
  createdAt: string
  pairedAt: string | null
  lastUsedAt: string | null
  expiresAt: string | null
}
export type Workspace = {
  workspaceId: string
  authenticated: boolean
  requiresPassword: boolean
  transcription: boolean
  media: boolean
  projects: string[]
  localAgent: 'ready' | 'unavailable' | 'remote'
  folderPicker: boolean
  astra: boolean
  plugin: 'available' | 'configured' | 'manual'
  repositories: Repository[]
  connections: Connection[]
  devices: Device[]
  recordings: Recording[]
}
export const MAX_BYTES = 1_073_741_824
export const MAX_DURATION_MS = 30 * 60_000
export const CHUNK_SIZE = 5 * 1024 * 1024
export const MAX_MARKERS = 100
export const DEFAULT_PROJECT = 'General'

export function agentActive(item: Recording) {
  return item.run?.state === 'running' || item.run?.state === 'waiting'
}
