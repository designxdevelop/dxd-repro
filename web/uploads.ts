import { CHUNK_SIZE, MAX_BYTES, type Marker, type Metadata, type Recording } from '../shared/types.ts'
import { api, ApiError, message } from './api.ts'
import { remember, reserveUpload, type Checkpoint, type Pending, type Restored } from './recordingCache.ts'

export type Delivery = { project: string; repositoryId?: string; share: boolean }
export type Fields = Metadata & Delivery & { source: 'screen' | 'upload' }
const workspaceMismatch = 'Reopen the original workspace or download the original.'
const storageWarning = 'Browser storage unavailable. Keep this tab open until you save or download the recording.'
export type Transfer = {
  id: string; title: string; sent: number; total: number; error?: string
  canDraft: boolean; uncertain: boolean
}

// Stream ordered chunks while recording. Retain the blobs until the server
// acknowledges completion, so a dropped connection needn't cost another take.
export class Upload {
  readonly id: string
  readonly workspaceId: string | undefined
  private parts: Blob[] = []
  private buffered = 0
  private sent = 0
  private pending?: Pending
  private error?: string
  private aborted = new AbortController()
  private chain = Promise.resolve()
  private paused = false
  private stored = Promise.resolve()
  private checkpoint?: Checkpoint
  private cached = false
  private storageFailed = false
  private warn?: (text: string) => void
  readonly release: () => void
  private saving = false
  private uncertain = false

  constructor(
    private activeWorkspace: string,
    private onChange: (transfer: Transfer) => void,
    private onDone: (id: string, result: 'saved' | 'alreadySaved' | 'discarded', cached: boolean) => void,
    restored?: Restored,
  ) {
    this.id = restored?.item.id ?? crypto.randomUUID()
    this.workspaceId = restored ? restored.item.workspaceId : activeWorkspace
    if (restored) {
      this.cached = true
      this.release = restored.release
      this.pending = restored.item
      if (restored.chunks) {
        const { video, ...entry } = restored.item
        this.checkpoint = { ...entry, chunks: restored.chunks, mimeType: video.type }
      }
      this.uncertain = true
    } else {
      const lock = reserveUpload(this.id)
      this.release = lock.release
      this.stored = lock.acquired.then(acquired => { if (!acquired) this.failedStorage() })
    }
  }

  defer = false
  preview() { return new Blob(this.parts, { type: this.parts[0]?.type }) }

  get bytes() { return this.buffered }

  get recovered() { return this.pending?.recovery ? this.pending : undefined }

  // Only a confirmed handoff may store an agent destination. Live and review
  // checkpoints always restore into a private, untimed review.
  beginCapture(project: string, title: string, warn: (text: string) => void) {
    this.warn = warn
    this.checkpoint = {
      id: this.id, workspaceId: this.workspaceId, chunks: 0, mimeType: '', recovery: 'incomplete',
      fields: { project, title, source: 'screen', notes: '', markers: [], share: false },
    }
  }

  private failedStorage() {
    this.storageFailed = true
    if (this.pending) {
      this.error = storageWarning
      this.publish()
    } else this.warn?.(storageWarning)
  }

  private persist(chunk?: Blob) {
    const entry = this.checkpoint
    if (!entry?.chunks) return
    const snapshot = { ...entry }
    this.stored = this.stored.then(async () => {
      // Never bridge a missing chunk with later bytes or mark a prefix complete.
      if (this.storageFailed) return
      await remember(snapshot, chunk)
      this.cached = true
    }).catch(() => this.failedStorage())
  }

  annotate(markers: Marker[], ready = false) {
    if (!this.checkpoint) return
    if (ready) this.checkpoint.recovery = 'review'
    this.checkpoint.fields = { ...this.checkpoint.fields, markers: [...markers] }
    if (this.pending) this.pending.fields = this.checkpoint.fields
    this.persist()
  }

  private storePending(pending: Pending) {
    if (this.checkpoint) {
      this.checkpoint.fields = pending.fields
      this.checkpoint.recovery = pending.recovery
      this.persist()
      return
    }
    // Never try to replace an incomplete capture with a second full copy
    // after a quota failure. Only file imports arrive without a checkpoint.
    this.stored = this.stored.then(async () => {
      if (this.storageFailed || this.checkpoint) return
      this.checkpoint = await remember(pending)
      this.cached = true
    }).catch(() => this.failedStorage())
  }

  private get bound() { return !!this.workspaceId && this.workspaceId === this.activeWorkspace }

  workspaceChanged(id: string) {
    if (id === this.activeWorkspace) return
    this.activeWorkspace = id
    this.paused = true
    if (!this.pending) return
    this.uncertain = true
    if (this.bound && !this.saving) void this.reconcile()
    else this.publish()
  }

  publish() {
    if (!this.pending || this.aborted.signal.aborted) return
    const blocked = !this.workspaceId ? 'Original workspace unknown. Download the original to keep a copy.'
      : !this.bound ? workspaceMismatch : undefined
    this.onChange({
      id: this.id, title: this.pending.fields.title, sent: this.sent, total: this.pending.video.size,
      error: blocked ?? this.error, canDraft: !!(this.pending.fields.repositoryId || this.pending.fields.share),
      uncertain: !this.bound || this.uncertain,
    })
  }

  private request<T>(suffix: string, method: string, body?: unknown, signal?: AbortSignal) {
    if (!this.bound) throw new ApiError(409, workspaceMismatch)
    return api<T>('uploads/' + this.id + suffix, method, body, signal, this.workspaceId)
  }

  private status() {
    return this.request<{ offset: number; completed: boolean }>('', 'GET', undefined,
      AbortSignal.any([this.aborted.signal, AbortSignal.timeout(12_000)]))
  }

  // A lost /complete acknowledgement can mean Codex is already running.
  // Reconcile before offering a destination change or discarding the browser copy.
  async reconcile(reason?: string) {
    if (!this.pending || !this.uncertain) return
    this.error = undefined
    this.publish()
    try {
      const { completed, offset } = await this.status()
      if (completed) return await this.clear('alreadySaved')
      this.sent = offset
      this.uncertain = false
      this.error = reason ?? (this.pending.recovery === 'incomplete'
        ? 'Incomplete recording. The end may be missing.'
        : this.pending.recovery === 'review' ? 'Ready to review. Nothing was sent.'
        : 'Upload interrupted. Resume to finish saving.')
    } catch (error) {
      this.error = error instanceof ApiError && error.status === 409
        ? workspaceMismatch
        : 'The recording may already be saved. Reconnect and check its status before trying again.'
    }
    this.publish()
  }

  private async send(blob: Blob) {
    for (let start = 0; start < blob.size; start += CHUNK_SIZE) {
      const piece = blob.slice(start, start + CHUNK_SIZE)
      const result = await this.request<{ offset: number }>('?offset=' + this.sent, 'PUT', piece,
        AbortSignal.any([this.aborted.signal, AbortSignal.timeout(60_000)]))
      this.sent = result.offset
      this.publish()
    }
  }

  append(blob: Blob) {
    if (!blob.size || this.aborted.signal.aborted) return
    if (this.buffered + blob.size > MAX_BYTES) throw new Error('Recording is too large.')
    this.parts.push(blob)
    this.buffered += blob.size
    if (this.checkpoint) {
      this.checkpoint.mimeType ||= blob.type
      // MediaRecorder can coalesce many timeslices after a device sleeps.
      for (let start = 0; start < blob.size; start += CHUNK_SIZE) {
        this.checkpoint.chunks++
        this.persist(blob.slice(start, start + CHUNK_SIZE))
      }
    }
    if (this.defer) return
    this.chain = this.chain.then(async () => {
      if (this.paused || this.pending || this.aborted.signal.aborted) return
      // Check before streaming each live blob in case a different workspace
      // replaced the server between chunks. The PUT is independently bound.
      try {
        const state = await this.status()
        if (state.completed || state.offset !== this.sent) this.paused = true
        else await this.send(blob)
      } catch { this.paused = true }
    })
  }

  finish(fields: Fields, action: 'save' | 'keep' | 'review' | 'incomplete' = 'save') {
    if (this.aborted.signal.aborted) return
    const video = this.parts.length === 1 ? this.parts[0] : new Blob(this.parts, { type: this.parts[0]?.type })
    this.parts = []
    this.pending = { id: this.id, workspaceId: this.workspaceId, video, fields,
      recovery: action === 'incomplete' || action === 'review' ? action : undefined }
    this.storePending(this.pending)
    if (action !== 'save') {
      this.error = this.storageFailed ? storageWarning
        : action === 'incomplete' ? 'Incomplete recording. The end may be missing.'
        : action === 'review' ? 'Kept in this browser. Nothing was sent.' : 'Kept in this browser. Resume to send.'
      this.publish()
    } else void this.save(false)
  }

  async save(asDraft = false) {
    const pending = this.pending
    if (!pending || this.saving || this.uncertain) return
    if (!this.bound) return this.publish()
    this.saving = true
    if (asDraft || pending.recovery) {
      delete pending.fields.repositoryId
      pending.fields.share = false
      this.storePending(pending)
    }
    this.error = undefined
    this.publish()
    try {
      await this.chain
      const signal = this.aborted.signal
      const { offset, completed } = await this.status()
      if (completed) return await this.clear('alreadySaved')
      if (offset > pending.video.size) throw new ApiError(409, 'This upload is longer than the original video.')
      this.sent = offset
      await this.send(pending.video.slice(offset))
      this.uncertain = true
      await this.request<Recording>('/complete', 'POST', {
        ...pending.fields, bytes: pending.video.size,
      }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
      await this.clear('saved')
    } catch (error) {
      const conflict = error instanceof ApiError && error.status === 409
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500
      if (conflict || (this.uncertain && !rejected)) {
        this.uncertain = true
        return await this.reconcile(conflict ? message(error) : undefined)
      }
      this.uncertain = false
      this.error = message(error)
      this.publish()
    } finally {
      this.saving = false
    }
  }

  private async clear(result: 'saved' | 'alreadySaved' | 'discarded') {
    await this.stored
    if (this.cached) {
      try {
        await remember(this.id)
        this.cached = false
      } catch {
        // Never report a successful discard while a recovery copy remains.
        // A completed handoff, however, must not be offered for submission again.
        if (result === 'discarded' && this.pending) {
          this.error = 'Could not remove the browser copy. Try discarding again.'
          return this.publish()
        }
      }
    }
    this.aborted.abort()
    this.release()
    this.pending = undefined
    this.parts = []
    this.onDone(this.id, result, this.cached)
  }

  download() {
    if (!this.pending) return
    const { video, fields } = this.pending
    const a = document.createElement('a')
    a.href = URL.createObjectURL(video)
    a.download = fields.title + (video.type.includes('mp4') ? '.mp4' : video.type.includes('quicktime') ? '.mov' : '.webm')
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000)
  }

  async discard() {
    if (this.saving || this.uncertain) return
    if (!this.pending) this.aborted.abort()
    await this.chain
    try {
      await this.request('', 'DELETE')
    } catch (error) {
      if (this.pending) {
        if (error instanceof ApiError && error.status === 409) {
          // Both an existing recording and a workspace mismatch return 409.
          // Only a successful bound status check can release the browser copy.
          this.uncertain = true
          return await this.reconcile()
        }
        this.error = 'Could not discard the upload. Reconnect and try again.'
        this.publish()
        return
      }
      // An unfinished capture was never submitted. The server expires stray chunks.
    }
    await this.clear('discarded')
  }
}
