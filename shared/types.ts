import type { HandoffReceipt } from './handoffs.ts'
import type { Redaction } from './redaction.ts'

export type FeedbackStatus = 'queued' | 'in_progress' | 'resolved'
// Coordinates are fractions of the displayed video, excluding letterboxing.
export type Marker = TimedText & { x?: number; y?: number }
export function pinLabel(marker: Marker) {
  return marker.x == null || marker.y == null ? '' :
    ` (pin: ${(marker.x * 100).toFixed(1)}% from left, ${(marker.y * 100).toFixed(1)}% from top)`
}
export type TimedText = { atMs: number; text: string }
export type State = FeedbackStatus | 'draft' | 'processing' | 'failed'
export type TranscriptState = 'pending' | 'ready' | 'unavailable' | 'failed' | 'silent'
export type Repository = {
  id: string
  project: string
  repo: string
  apply: boolean
  allowDirty?: boolean
  model?: string
  astra?: boolean
}
export type AgentRun = {
  repositoryId: string
  state: 'waiting' | 'running' | 'review' | 'failed' | 'cancelled'
  apply: boolean
  allowDirty?: boolean
  startedAt?: string
  endedAt?: string
  message?: string
  log?: string
  diff?: string
  changedFiles?: string[]
  analysis?: { state: 'running' } | { state: 'ready'; text: string }
}

// Owner-only comparison. A follow-up never joins the original agent handoff.
export type Verification = {
  recordingId: string
  originalMs: number
  followUpMs: number
  note: string
  decision: 'pending' | 'verified' | 'reopened'
  updatedAt: string
  receiptId?: string
}

export interface Recording {
  id: string
  title: string
  project: string
  notes: string
  markers: Marker[]
  source: 'screen' | 'upload'
  durationMs: number
  hasAudio: boolean
  originalAvailable?: boolean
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
  receipt?: HandoffReceipt
  verification?: Verification
  reviewCopy?: boolean
  // Retain the render job only until the independent, edited MP4 is ready.
  pendingEdit?: { sourceId: string; edits: Redaction }
  cloudSpeech?: boolean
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
export type TranscriptionInfo = {
  available: boolean
  engine: 'whisper' | 'openai' | 'none'
  whisperCli: boolean
  whisperModel: boolean
  downloadingModel: boolean
  openAiTranscription: boolean
}
export type WorkspaceSettingsView = {
  openaiKeySource: 'settings' | 'env' | null
  openAiTranscription: boolean
  codexBin: string
}
export type WorkspacePreferences = {
  workspaceId: string
  project?: string
  delivery?: Record<string, string>
}
export type Workspace = {
  workspaceId: string
  authenticated: boolean
  requiresPassword: boolean
  transcription: boolean
  transcriptionInfo: TranscriptionInfo
  media: boolean
  projects: string[]
  localAgent: 'ready' | 'unavailable' | 'remote'
  folderPicker: boolean
  astra: boolean
  plugin: 'available' | 'configured' | 'manual'
  settings: WorkspaceSettingsView
  preferences: WorkspacePreferences
  repositories: Repository[]
  connections: Connection[]
  devices: Device[]
  recordings: Recording[]
}
export const MAX_BYTES = 1_073_741_824
export const MAX_DURATION_MS = 30 * 60_000
export const CHUNK_SIZE = 5 * 1024 * 1024
export const MAX_MARKERS = 100
export const MAX_REPO_BATCH = 16
export const DEFAULT_PROJECT = 'General'

export function agentActive(item: Recording) {
  return item.run?.state === 'running' || item.run?.state === 'waiting'
}
