import { openDB } from 'idb'
import { CHUNK_SIZE, MAX_BYTES, type Metadata, type Recording } from '../shared/types.ts'
import { api, ApiError, message } from './api.ts'

export type Delivery = { project: string; repositoryId?: string; share: boolean }
export type Fields = Metadata & Delivery & { source: 'screen' | 'upload' }
// Records created before workspace binding have no trustworthy destination.
type Pending = { id: string; workspaceId?: string; video: Blob; fields: Fields }
const workspaceMismatch = 'Reopen the original workspace or download the original.'
export type Transfer = { id: string; title: string; sent: number; total: number; error?: string; canDraft: boolean; uncertain: boolean }

const storage = () => openDB('repro-uploads', 1, {
  upgrade(db) { db.createObjectStore('pending', { keyPath: 'id' }) },
})
async function remember(item: Pending | string) {
  const db = await storage()
  try {
    if (typeof item === 'string') await db.delete('pending', item)
    else await db.put('pending', item)
  } finally { db.close() }
}

export async function recoverUploads() {
  try {
    const db = await storage()
    try { return await db.getAll('pending') as Pending[] } finally { db.close() }
  } catch { return [] }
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
  private saving = false
  private uncertain = false

  constructor(
    private activeWorkspace: string,
    private onChange: (transfer: Transfer) => void,
    private onDone: (id: string, saved: boolean, alreadySaved?: boolean) => void,
    restored?: Pending,
  ) {
    this.id = restored?.id ?? crypto.randomUUID()
    this.workspaceId = restored ? restored.workspaceId : activeWorkspace
    if (restored) {
      this.pending = restored
      this.uncertain = true
    }
  }

  defer = false
  preview() { return new Blob(this.parts, { type: this.parts[0]?.type }) }

  get bytes() { return this.buffered }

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

  private async saved(alreadySaved: boolean) {
    await this.clear()
    this.onDone(this.id, true, alreadySaved)
  }

  // A lost /complete acknowledgement can mean Codex is already running.
  // Reconcile before offering a destination change or discarding the browser copy.
  async reconcile(reason = 'Upload interrupted. Resume to finish saving.') {
    if (!this.pending || !this.uncertain) return
    this.error = undefined
    this.publish()
    try {
      const { completed, offset } = await this.status()
      if (completed) return await this.saved(true)
      this.sent = offset
      this.uncertain = false
      this.error = reason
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

  finish(fields: Fields, local = false) {
    if (this.aborted.signal.aborted) return
    const video = this.parts.length === 1 ? this.parts[0] : new Blob(this.parts, { type: this.parts[0]?.type })
    this.parts = []
    this.pending = { id: this.id, workspaceId: this.workspaceId, video, fields }
    if (!local) this.stored = remember(this.pending).catch(() => { /* Keep the in-memory copy if browser storage is full. */ })
    if (local) {
      this.error = 'Kept in this browser. Resume to send.'
      this.publish()
      this.stored = remember(this.pending).catch(() => {
        this.error = 'Browser storage full. Download the original before closing.'
        this.publish()
      })
    } else void this.save(false)
  }

  async save(asDraft = false) {
    const pending = this.pending
    if (!pending || this.saving || this.uncertain) return
    if (!this.bound) return this.publish()
    this.saving = true
    if (asDraft) {
      delete pending.fields.repositoryId
      pending.fields.share = false
      this.stored = this.stored.then(() => remember(pending)).catch(() => {})
    }
    this.error = undefined
    this.publish()
    try {
      await this.chain
      const signal = this.aborted.signal
      const { offset, completed } = await this.status()
      if (completed) return await this.saved(true)
      if (offset > pending.video.size) throw new ApiError(409, 'This upload is longer than the original video.')
      this.sent = offset
      await this.send(pending.video.slice(offset))
      this.uncertain = true
      await this.request<Recording>('/complete', 'POST', {
        ...pending.fields, bytes: pending.video.size,
      }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
      await this.saved(false)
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

  private async clear() {
    await this.stored
    await remember(this.id).catch(() => {})
    this.pending = undefined
    this.parts = []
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
    this.aborted.abort()
    await this.clear()
    this.onDone(this.id, false)
  }
}
