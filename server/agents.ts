import { agentActive, MAX_REPO_BATCH, type AgentRun, type Metadata, type Recording, type Repository, type Workspace } from '../shared/types.ts'
import { captureLocalDiff, runLocalAgent, validateRepo } from '../scripts/agent.ts'
import { findExecutable } from './media.ts'
import { markersWithin } from './recordings.ts'
import { reviewVideo } from './astra.ts'
import type { SettingsStore } from './settings.ts'
import { evidence, nameSchema, now, RequestError, Store } from './store.ts'
import { z } from 'zod'

const modelPattern = /^[\w][\w.:\-/]{0,127}$/

const bindingSchema = z.strictObject({
  project: nameSchema,
  repo: z.string().trim().min(1).max(2048),
  apply: z.boolean(),
  allowDirty: z.boolean().optional(),
  astra: z.boolean().optional(),
  model: z.string().trim().regex(modelPattern).optional(),
})

const batchSchema = z.array(bindingSchema.pick({ project: true, repo: true })).min(1).max(MAX_REPO_BATCH)

const updateBindingSchema = z.strictObject({
  repo: z.string().trim().min(1).max(2048).optional(),
  apply: z.boolean().optional(),
  allowDirty: z.boolean().optional(),
  astra: z.boolean().optional(),
  model: z.string().trim().regex(modelPattern).or(z.literal('')).nullable().optional(),
})

class VideoReviewError extends Error {}
class DirtyRepoError extends Error {}

type RunExtras = {
  log?: string
  diff?: string
  changedFiles?: string[]
}

/** One local worker. A run belongs to a binding ID, never just a reusable project name. */
export class Agents {
  private active?: { id: string; controller: AbortController }
  private liveLogs = new Map<string, string>()
  private closed = false

  constructor(
    private store: Store, private hosted: boolean, private envBinary = process.env.REPRO_CODEX_BIN || 'codex',
    private envAstraKey = process.env.REPRO_OPENAI_API_KEY?.trim(), private review = reviewVideo,
    private settings?: SettingsStore,
  ) {
    for (const item of store.list()) {
      if (item.run?.state === 'running' || (agentActive(item) && this.availability !== 'ready')) {
        this.finish(item.id, 'failed', 'The worker stopped. Check the repository before starting another run.')
      }
    }
    this.pump()
  }

  private get codexExecutable(): string | undefined {
    if (this.hosted) return undefined
    const configured = this.settings?.get().codexBin?.trim()
    return findExecutable(configured || this.envBinary)
  }

  get availability(): Workspace['localAgent'] {
    return this.hosted ? 'remote' : this.codexExecutable ? 'ready' : 'unavailable'
  }

  private get effectiveAstraKey(): string | undefined {
    if (this.hosted) return undefined
    return this.settings?.get().openaiApiKey?.trim() || this.envAstraKey?.trim() || undefined
  }

  get astra(): boolean {
    return !this.hosted && Boolean(this.effectiveAstraKey)
  }

  refreshConfig() {
    this.pump()
  }

  liveLog(id: string): string | undefined {
    return this.liveLogs.get(id)
  }

  private appendLog(id: string, chunk: string) {
    const key = this.effectiveAstraKey
    let clean = chunk.replace(/rp_[a-zA-Z0-9_-]{43}/g, '[redacted]')
    if (key) clean = clean.replaceAll(key, '[redacted]')
    if (!clean) return
    const next = ((this.liveLogs.get(id) ?? '') + clean).slice(-8000)
    this.liveLogs.set(id, next)
  }

  private requireLocal() {
    if (this.availability !== 'ready') {
      throw new RequestError(403, 'Connect a repository from a local Repro instance with Codex installed.')
    }
  }

  private checkReview(enabled?: boolean) {
    if (enabled && !this.astra) {
      throw new RequestError(409, 'Add an OpenAI API key in Settings (or set REPRO_OPENAI_API_KEY), or reconnect without Astra review.')
    }
  }

  async bind(data: unknown) {
    this.requireLocal()
    const input = bindingSchema.parse(data)
    this.checkReview(input.astra)
    let repo: string
    try {
      repo = await validateRepo(input.repo, input.apply, Boolean(input.allowDirty))
    } catch {
      throw new RequestError(400, input.apply && !input.allowDirty
        ? 'Use a trusted Git repository root with a clean working tree, or allow uncommitted changes.'
        : 'Enter the full path to a trusted Git repository root.')
    }
    return this.store.linkRepo({ ...input, repo })
  }

  async bindMany(data: unknown) {
    this.requireLocal()
    const inputs = batchSchema.parse(data)
    const roots = new Set<string>()
    const bindings = []
    // Validate everything before changing any project. Bulk connections never grant edits.
    for (const { project, repo } of inputs) {
      const root = await validateRepo(repo, false).catch(() => {
        throw new RequestError(400, `Choose the root of a trusted Git repository for “${project}”.`)
      })
      const key = process.platform === 'win32' ? root.toLowerCase() : root
      if (roots.has(key)) throw new RequestError(400, 'Choose a different Git folder for each project.')
      roots.add(key)
      bindings.push({ project, repo: root, apply: false })
    }
    return this.store.linkRepos(bindings)
  }

  private checkIdle(id: string) {
    if (this.store.list().some(item => item.run?.repositoryId === id && agentActive(item))) {
      throw new RequestError(409, 'Stop active runs for this repository before changing its settings.')
    }
  }

  async update(id: string, data: unknown): Promise<Repository> {
    this.requireLocal()
    const existing = this.store.repositories().find(item => item.id === id)
    if (!existing) throw new RequestError(404, 'Repository connection not found.')
    const input = updateBindingSchema.parse(data)
    const apply = input.apply ?? existing.apply
    const allowDirty = input.allowDirty ?? existing.allowDirty
    const astra = input.astra ?? existing.astra
    const model = input.model === undefined ? existing.model : (input.model || undefined)
    this.checkReview(astra)
    let repo: string
    try {
      repo = await validateRepo(input.repo ?? existing.repo, false)
    } catch {
      throw new RequestError(400, 'Enter the full path to a trusted Git repository root.')
    }
    // A recording could have arrived during the asynchronous Git check.
    this.checkIdle(id)
    return this.store.updateRepo(id, { repo, apply, allowDirty, astra, model })
  }

  unlink(id: string) {
    this.requireLocal()
    this.checkIdle(id)
    this.store.unlinkRepo(id)
  }

  plan(id: string, project: string): AgentRun {
    this.requireLocal()
    const repo = this.store.repositories().find(row => row.id === id && row.project === project)
    if (!repo) throw new RequestError(409, 'The selected repository is no longer connected to this project.')
    this.checkReview(repo.astra)
    return { repositoryId: id, apply: repo.apply, allowDirty: repo.allowDirty, state: 'waiting' }
  }

  start(id: string, repositoryId: string, edits?: { metadata: Metadata; expectedUpdatedAt: string }, requestId?: string) {
    const item = this.store.change(id, item => {
      if (!item.durationMs || item.sharedAt || item.sendWhenReady || agentActive(item)) {
        throw new RequestError(409, 'Use a ready, private recording to start a local run.')
      }
      if (edits) {
        if (item.updatedAt !== edits.expectedUpdatedAt) {
          throw new RequestError(409, 'The recording changed. Refresh and select the repository again.')
        }
        // Saving the notes, moving the draft and planning the run share a transaction.
        // The destination must already exist and match both the project and binding ID.
        if (item.project !== edits.metadata.project) delete item.verification
        Object.assign(item, edits.metadata, { markers: markersWithin(edits.metadata.markers, item.durationMs) })
      }
      item.run = this.plan(repositoryId, item.project)
      item.status = 'in_progress'
      item.reply = null
    }, requestId ? { requestId, payload: { repositoryId, edits } } : undefined)
    this.pump()
    return item
  }

  cancel(id: string) {
    const item = this.store.require(id)
    if (!agentActive(item)) throw new RequestError(409, 'No active run for this recording.')
    if (this.active?.id === id) this.active.controller.abort()
    const log = this.liveLogs.get(id)
    this.liveLogs.delete(id)
    return this.finish(id, 'cancelled', item.run?.state === 'running'
      ? 'Run stopped. Review any local changes before trying again.' : 'Run cancelled before it started.', { log })
  }

  private finish(id: string, state: 'failed' | 'cancelled' | 'review', message: string, extras?: RunExtras) {
    this.liveLogs.delete(id)
    return this.store.change(id, item => {
      if (!item.run) return
      item.run.state = state
      item.run.endedAt = now()
      if (extras?.log?.trim()) item.run.log = extras.log.trim()
      if (extras?.diff) item.run.diff = extras.diff
      if (extras?.changedFiles?.length) item.run.changedFiles = extras.changedFiles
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
    const executable = this.codexExecutable
    try {
      await validateRepo(binding.repo, binding.apply, Boolean(binding.allowDirty))
    } catch (error) {
      if (error instanceof Error && /clean checkout|Review the local changes/.test(error.message)) {
        throw new DirtyRepoError()
      }
      throw error
    }
    if (binding.astra) {
      const astraKey = this.effectiveAstraKey
      if (!astraKey) throw new VideoReviewError()
      // Validate before sending any media, then let the runner recheck immediately before launching Codex.
      if (await validateRepo(binding.repo, binding.apply, Boolean(binding.allowDirty)) !== binding.repo) {
        throw new Error('Repository moved')
      }
      signal.throwIfAborted()
      let text: string
      try {
        text = (await this.review({ ...evidence(recording), run: recording.run }, path, astraKey, signal)).trim()
          .replaceAll(astraKey, '[redacted]').replace(/rp_[a-zA-Z0-9_-]{43}/g, '[redacted]').slice(0, 12000)
        if (!text) throw new VideoReviewError()
      } catch {
        throw new VideoReviewError()
      }
      signal.throwIfAborted()
      recording = this.store.change(recording.id, item => {
        item.run!.analysis = { state: 'ready', text }
      })
    }
    return runLocalAgent(binding, { ...evidence(recording), run: recording.run }, path, signal, executable, {
      onLog: chunk => this.appendLog(recording.id, chunk),
    })
  }

  pump() {
    if (this.closed || !this.codexExecutable || this.active) return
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
      delete item.run!.log
      delete item.run!.diff
      delete item.run!.changedFiles
      if (binding.astra) item.run!.analysis = { state: 'running' }
      item.status = 'in_progress'
    })
    const controller = new AbortController()
    this.active = { id, controller }
    void this.execute(binding, recording, controller.signal).then(
      async answer => {
        if (controller.signal.aborted) return
        const log = this.liveLogs.get(id)
        const changes = binding.apply ? await captureLocalDiff(binding.repo).catch(() => undefined) : undefined
        if (!controller.signal.aborted) {
          this.finish(id, 'review', answer.slice(0, 4000), { log, ...changes })
        }
      },
      async error => {
        if (controller.signal.aborted) return
        const log = this.liveLogs.get(id)
        const changes = binding.apply && !(error instanceof DirtyRepoError)
          ? await captureLocalDiff(binding.repo).catch(() => undefined)
          : undefined
        if (controller.signal.aborted) return
        const message = error instanceof VideoReviewError
          ? 'Astra video review failed. Codex did not start. Check API access and retry, or reconnect without Astra.'
          : error instanceof DirtyRepoError
            ? 'Repository has uncommitted changes. Commit or stash them, or allow uncommitted changes in repository settings.'
            : 'Codex could not finish. Check CLI sign-in, repository access and any uncommitted changes, then retry.'
        this.finish(id, 'failed', message, { log, ...changes })
      },
    ).finally(() => {
      this.liveLogs.delete(id)
      this.active = undefined
      this.pump()
    }).catch(() => console.error('Could not save the Codex result. Check database access.'))
  }

  close() {
    this.closed = true
    this.active?.controller.abort()
  }
}
