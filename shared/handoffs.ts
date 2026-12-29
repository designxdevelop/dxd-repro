import type { AgentRun } from './types.ts'

// The current receipt is small enough to travel with the workspace. Older
// replies, logs and diffs are loaded on demand, only by the recording owner.
export type HandoffReceipt = {
  id: string
  attempt: number
  destination: 'codex' | 'mcp'
  project: string
  access: 'review' | 'edit' | 'queue'
  repo?: string
  astra?: boolean
  state: 'preparing' | 'queued' | 'claimed' | 'running' | 'replied' | 'failed' | 'cancelled' | 'withdrawn' | 'resolved' | 'reopened'
  createdAt: string
  updatedAt: string
  claimedAt?: string
  claimedBy?: string
  repliedAt?: string
}

export type HandoffAttempt = {
  receipt: HandoffReceipt
  reply: string | null
  run?: AgentRun
}

export const ATTEMPTS_PER_PAGE = 10
