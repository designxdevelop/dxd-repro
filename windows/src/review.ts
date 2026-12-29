import type { Marker, OfflineTake, SendMode, WorkspaceState } from './types.ts'
import { savedDelivery } from './workspace.ts'

export function reviewMode(take: OfflineTake, mode: SendMode, retry = false): SendMode {
  if (take.interrupted || (retry && mode === 'countdown')) return 'review'
  return mode
}

export function canReview(take: OfflineTake, workspace: WorkspaceState | null): boolean {
  if (take.interrupted && take.workspaceId === 'offline') return true
  if (!workspace?.workspaceId || take.workspaceId !== workspace.workspaceId) return false
  return !!take.interrupted || (!!workspace.media && (!take.repositoryId ||
    savedDelivery(workspace, take.project, take.repositoryId) === 'codex'))
}

// Only the initial review is known to precede /complete. A retry may already
// have reached Codex or MCP even when its acknowledgement never arrived.
export function privateDraftForReview(
  review: { take: OfflineTake; fresh: boolean }, workspace: WorkspaceState | null,
): OfflineTake | undefined {
  const { take, fresh } = review
  if (!fresh || take.interrupted || !workspace?.media || workspace.workspaceId !== take.workspaceId ||
      (take.delivery !== 'codex' && take.delivery !== 'mcp')) return
  const { repositoryId: _repositoryId, ...rest } = take
  return { ...rest, delivery: 'draft' }
}

export function directSendNotice(
  take: Pick<OfflineTake, 'workspaceId' | 'project' | 'delivery' | 'repositoryId' | 'interrupted'>,
  workspace: WorkspaceState | null,
): string {
  if (!workspace?.media || workspace.workspaceId !== take.workspaceId || take.delivery === 'draft' || take.interrupted) return ''
  const astra = take.delivery === 'codex' && workspace.repositories?.some(repo =>
    repo.id === take.repositoryId && repo.project === take.project && repo.astra)
  const speech = workspace.transcriptionInfo
  const audio = speech?.engine === 'openai' || speech?.openAiTranscription
  if (astra && audio) return 'Sending uses OpenAI for Astra video review and may also send audio for transcription.'
  if (astra) return 'Sending shares the video with OpenAI for Astra review.'
  if (audio) return 'Sending may use OpenAI to transcribe audio if local Whisper is unavailable.'
  return ''
}

export class ReviewTimer {
  private timer?: ReturnType<typeof setInterval>

  start(tick: (remaining: number) => void, send: () => void) {
    this.stop()
    let seconds = 5
    this.timer = setInterval(() => {
      if (--seconds > 0) return tick(seconds)
      this.stop()
      send()
    }, 1000)
    tick(seconds)
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
  }
}

function coordinate(value: unknown) {
  return typeof value === 'number' && value >= 0 && value <= 1
}

export function validMarkers(markers: Marker[]) {
  return Array.isArray(markers) && markers.length <= 100 && markers.every(m =>
    m && Number.isSafeInteger(m.atMs) && m.atMs >= 0 && typeof m.text === 'string' && m.text.length <= 500 &&
    ((m.x === undefined && m.y === undefined) || (coordinate(m.x) && coordinate(m.y))))
}
