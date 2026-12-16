import { agentActive, type AgentRun, type Recording, type Repository, type Workspace } from '../shared/types.ts'
import { runLocalAgent, validateRepo } from '../scripts/agent.ts'
import { findExecutable } from './media.ts'
import { nameSchema, now, RequestError, Store } from './store.ts'
import { reviewVideo } from './astra.ts'
import { z } from 'zod'

const bindingSchema = z.strictObject({
  project: nameSchema,
  repo: z.string().trim().min(1).max(2048),
  apply: z.boolean(),
  astra: z.boolean().optional(),
  model: z.string().trim().regex(/^[\w][\w.:\-/]{0,127}$/).optional(),
})

class VideoReviewError extends Error {}

/** One local worker. A run belongs to a binding ID, never just a reusable project name. */
export class Agents {
  readonly availability: Workspace['localAgent']
  readonly astra: boolean
  private executable: string | undefined
  private active?: { id: string; controller: AbortController }
  private closed = false

  constructor(
    private store: Store, hosted: boolean, binary = process.env.REPRO_CODEX_BIN || 'codex',
    private astraKey = process.env.REPRO_OPENAI_API_KEY?.trim(), private review = reviewVideo,
  ) {
    this.executable = hosted ? undefined : findExecutable(binary)
    this.availability = hosted ? 'remote' : this.executable ? 'ready' : 'unavailable'
    this.astra = !hosted && !!astraKey
    for (const item of store.list()) {
      if (item.run?.state === 'running' || (agentActive(item) && this.availability !== 'ready')) {
        this.finish(item.id, 'failed', 'The worker stopped. Check the repository before starting another run.')
      }
    }
    this.pump()
  }

  private requireLocal() {
    if (this.availability !== 'ready') {
      throw new RequestError(403, 'Connect a repository from a local Repro instance with Codex installed.')
    }
  }

  private checkReview(enabled?: boolean) {
    if (enabled && !this.astra) {
      throw new RequestError(409, 'Set REPRO_OPENAI_API_KEY and restart Repro, or reconnect without Astra review.')
    }
  }

  async bind(data: unknown) {
    this.requireLocal()
    const input = bindingSchema.parse(data)
    this.checkReview(input.astra)
    let repo: string
    try {
      repo = await validateRepo(input.repo, input.apply)
    } catch {
      throw new RequestError(400, input.apply
        ? 'Use a trusted Git repository root with a clean working tree, or select review only.'
        : 'Enter the full path to a trusted Git repository root.')
    }
    return this.store.linkRepo({ ...input, repo })
  }

  unlink(id: string) {
    this.requireLocal()
    if (this.store.list().some(item => item.run?.repositoryId === id && agentActive(item))) {
      throw new RequestError(409, 'Stop active runs for this repository before disconnecting it.')
    }
    this.store.unlinkRepo(id)
  }

  plan(id: string, project: string): AgentRun {
    this.requireLocal()
    const repo = this.store.repositories().find(row => row.id === id && row.project === project)
    if (!repo) throw new RequestError(409, 'The selected repository is no longer connected to this project.')
    this.checkReview(repo.astra)
    return { repositoryId: id, apply: repo.apply, state: 'waiting' }
  }

  start(id: string, repositoryId: string) {
    const item = this.store.change(id, item => {
      if (!item.durationMs || item.sharedAt || item.sendWhenReady || agentActive(item)) {
        throw new RequestError(409, 'Use a ready, private recording to start a local run.')
      }
      item.run = this.plan(repositoryId, item.project)
      item.status = 'in_progress'
      item.reply = null
    })
    this.pump()
    return item
  }

  cancel(id: string) {
    const item = this.store.require(id)
    if (!agentActive(item)) throw new RequestError(409, 'No active run for this recording.')
    if (this.active?.id === id) this.active.controller.abort()
    return this.finish(id, 'cancelled', item.run?.state === 'running'
      ? 'Run stopped. Review any local changes before trying again.' : 'Run cancelled before it started.')
  }

  private finish(id: string, state: 'failed' | 'cancelled' | 'review', message: string) {
    return this.store.change(id, item => {
      if (!item.run) return
      item.run.state = state
      item.run.endedAt = now()
      if (item.run.analysis?.state === 'running') delete item.run.analysis
      if (state === 'review') {
        item.reply = message
      } else {
        item.run.message = message
        if (item.status === 'in_progress') item.status = 'draft'
      }
    })
  }

  private async execute(binding: Repository, recording: Recording, signal: AbortSignal) {
    const path = this.store.video(recording.id)
    if (binding.astra) {
      // Validate before sending any media, then let the runner recheck immediately before launching Codex.
      if (await validateRepo(binding.repo, binding.apply) !== binding.repo) throw new Error('Repository moved')
      signal.throwIfAborted()
      if (!this.astraKey) throw new VideoReviewError()
      let text: string
      try {
        text = (await this.review(recording, path, this.astraKey, signal)).trim()
          .replaceAll(this.astraKey, '[redacted]').replace(/rp_[a-zA-Z0-9_-]{43}/g, '[redacted]').slice(0, 12000)
        if (!text) throw new VideoReviewError()
      } catch {
        throw new VideoReviewError()
      }
      signal.throwIfAborted()
      recording = this.store.change(recording.id, item => {
        item.run!.analysis = { state: 'ready', text }
      })
    }
    return runLocalAgent(binding, recording, path, signal, this.executable)
  }

  pump() {
    if (this.closed || !this.executable || this.active) return
    // A voice-only bug report is easy to misread from screenshots. Wait for
    // local speech when enabled, unless Astra will inspect the audio itself.
    // Another ready recording can use the worker in the meantime.
    const bindings = this.store.repositories()
    const next = this.store.list().findLast(item => item.run?.state === 'waiting' && item.durationMs > 0 &&
      (item.transcriptState !== 'pending' || bindings.some(repo => repo.id === item.run?.repositoryId && repo.astra)))
    if (!next) return
    const binding = bindings.find(repo =>
      repo.id === next.run?.repositoryId && repo.project === next.project && repo.apply === next.run.apply)
    if (!binding || next.sharedAt) {
      this.finish(next.id, 'failed', 'Repository connection changed. Confirm the destination and retry.')
      queueMicrotask(() => this.pump())
      return
    }
    const { id } = next
    const recording = this.store.change(id, item => {
      item.run!.state = 'running'
      item.run!.startedAt = now()
      if (binding.astra) item.run!.analysis = { state: 'running' }
      item.status = 'in_progress'
    })
    const controller = new AbortController()
    this.active = { id, controller }
    void this.execute(binding, recording, controller.signal).then(
      answer => {
        if (!controller.signal.aborted) this.finish(id, 'review', answer.slice(0, 4000))
      },
      error => {
        if (!controller.signal.aborted) this.finish(id, 'failed',
          error instanceof VideoReviewError
            ? 'Astra video review failed. Codex did not start. Check API access and retry, or reconnect without Astra.'
            : 'Codex could not finish. Check CLI sign-in, repository access and any uncommitted changes, then retry.')
      },
    ).finally(() => {
      this.active = undefined
      this.pump()
    }).catch(() => console.error('Could not save the Codex result. Check database access.'))
  }

  close() {
    this.closed = true
    this.active?.controller.abort()
  }
}
