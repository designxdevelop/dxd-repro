import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, open, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { CaptureResult, DeliveryMode, Marker, OfflineTake, WorkspaceState } from './types.ts'
import type { WorkspaceRuntime } from './runtime.ts'
import { appDataRoot } from './prefs.ts'
import { canReview } from './review.ts'

const CHUNK_BYTES = 1024 * 1024

function fileSize(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}

function privateTake(take: OfflineTake): OfflineTake {
  const { repositoryId: _repositoryId, ...rest } = take
  return { ...rest, delivery: 'draft', interrupted: true }
}

export class Outbox {
  readonly root: string
  private streams = new Map<string, { file: string; writes: Promise<void>; closed: boolean }>()

  constructor(supportDir = appDataRoot()) {
    this.root = resolve(supportDir, 'Recordings')
  }

  directory(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid recording ID.')
    return join(this.root, id.toLowerCase())
  }

  moviePath(take: Pick<OfflineTake, 'id' | 'ext'>): string {
    return join(this.directory(take.id), 'Recording.' + (take.ext === 'webm' ? 'webm' : 'mp4'))
  }

  infoPath(id: string): string {
    return join(this.directory(id), 'info.json')
  }

  micPath(id: string): string {
    return join(this.directory(id), 'mic.webm')
  }

  private saveInfo(take: OfflineTake) {
    const path = this.infoPath(take.id)
    writeFileSync(path + '.tmp', JSON.stringify(take, null, 2) + '\n', { mode: 0o600, flush: true })
    renameSync(path + '.tmp', path)
  }

  pending(): OfflineTake[] {
    if (!existsSync(this.root)) return []
    const items: OfflineTake[] = []
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || this.streams.has(entry.name)) continue
      const info = join(this.root, entry.name, 'info.json')
      try {
        if (!fileSize(info)) continue
        const take = JSON.parse(readFileSync(info, 'utf8')) as OfflineTake
        if (take.id === entry.name && typeof take.createdAt === 'string' && Array.isArray(take.markers) &&
          fileSize(this.moviePath(take))) {
          items.push(take.interrupted ? privateTake(take) : take)
        }
      } catch { /* ignore unreadable takes */ }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  retryable(workspace: WorkspaceState | null): OfflineTake[] {
    return this.pending().filter(take => canReview(take, workspace))
  }

  begin(meta: {
    workspaceId: string
    project: string
    title: string
    notes: string
    source: 'screen' | 'phone'
    delivery: DeliveryMode
    repositoryId?: string
    ext: 'mp4' | 'webm'
  }): OfflineTake {
    const id = randomUUID()
    const dir = this.directory(id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const take: OfflineTake = {
      id,
      workspaceId: meta.workspaceId,
      project: meta.project,
      title: meta.title || (meta.source === 'phone' ? 'Android USB recording' : 'Screen recording'),
      notes: meta.notes,
      source: meta.source,
      delivery: meta.delivery,
      ...(meta.repositoryId ? { repositoryId: meta.repositoryId } : {}),
      markers: [],
      durationMs: 0,
      ext: meta.ext,
      createdAt: new Date().toISOString(),
    }
    // Keep the intended agent destination in memory until capture finishes cleanly.
    // A crash or a failed final rename leaves a workspace-bound private copy.
    this.saveInfo(privateTake(take))
    this.streams.set(id, {
      file: take.source === 'phone' ? this.micPath(id) : this.moviePath(take),
      writes: Promise.resolve(),
      closed: false,
    })
    return take
  }

  checkpoint(take: OfflineTake, markers: Marker[], durationMs: number) {
    const stream = this.streams.get(take.id)
    if (!stream || stream.closed) return
    this.saveInfo({ ...privateTake(take), markers, durationMs })
  }

  async writeChunk(id: string, chunk: Buffer): Promise<void> {
    const stream = this.streams.get(id)
    if (!stream || stream.closed) throw new Error('Recording stream is not active.')
    // A failed append poisons the queue. Later chunks cannot bridge the gap,
    // even if the renderer loses the original IPC rejection.
    stream.writes = stream.writes.then(() => appendFile(stream.file, chunk, { mode: 0o600, flush: true }))
    await stream.writes
  }

  async finishStream(id: string): Promise<void> {
    const stream = this.streams.get(id)
    if (!stream) return
    stream.closed = true
    await stream.writes
  }

  async finish(take: OfflineTake, result: CaptureResult, stopPhone?: () => Promise<void>) {
    if (take.id !== result.id || !this.streams.has(take.id)) throw new Error('This recording is no longer active.')
    let interrupted = result.interrupted
    try {
      if (result.discard) {
        // A USB process can take several seconds to stop. Honor the discard
        // across a restart even while that shutdown is in progress.
        try { rmSync(this.infoPath(take.id), { force: true }) } catch { /* retry after close */ }
      }
      try { await this.finishStream(take.id) } catch { interrupted = true }
      // Always stop scrcpy, even when the microphone ran out of disk space.
      try { await stopPhone?.() } catch { interrupted = true }
      if (result.discard) {
        await this.discard(take.id)
        return
      }
      if (!fileSize(this.moviePath(take))) {
        await this.discard(take.id)
        throw new Error('Recording stopped before any video was saved.')
      }
      return this.finalizeTake(interrupted ? privateTake(take) : take, result.markers, result.durationMs)
    } finally {
      this.streams.delete(take.id)
    }
  }

  finalizeTake(take: OfflineTake, markers: Marker[], durationMs: number): OfflineTake {
    const finalized: OfflineTake = {
      ...take,
      markers,
      durationMs: Math.max(1000, Math.round(durationMs)),
    }
    this.saveInfo(finalized)
    this.streams.delete(take.id)
    return finalized
  }

  async discard(id: string): Promise<void> {
    await this.finishStream(id).catch(() => {})
    this.streams.delete(id)
    // An open video handle can delay folder removal on Windows. Remove the
    // recovery manifest first so a discarded take cannot reappear at startup.
    rmSync(this.infoPath(id), { force: true })
    await rm(this.directory(id), { recursive: true, force: true, maxRetries: 3 })
  }

  async upload(take: OfflineTake, runtime: WorkspaceRuntime, onProgress?: (value: number) => void): Promise<void> {
    const filePath = this.moviePath(take)
    const size = fileSize(filePath)
    if (!size) throw new Error('Recording file is empty.')

    const statusRes = await runtime.request('/api/uploads/' + take.id, {}, take.workspaceId)
    if (!statusRes.ok) {
      const err = await statusRes.json().catch(() => ({})) as { error?: string }
      throw new Error(err.error || 'Could not inspect workspace upload state.')
    }
    const status = await statusRes.json() as { offset: number; completed: boolean }
    if (status.completed) {
      rmSync(this.directory(take.id), { recursive: true, force: true })
      onProgress?.(1)
      return
    }

    let offset = status.offset
    if (offset > 0) onProgress?.(Math.min(1, offset / size))
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, size - offset), offset)
        if (!bytesRead) break
        const part = buffer.subarray(0, bytesRead)
        const putRes = await runtime.request(`/api/uploads/${take.id}?offset=${offset}`, {
          method: 'PUT',
          headers: { 'X-Repro': '1', 'Content-Type': 'application/octet-stream' },
          body: part,
          signal: AbortSignal.timeout(60_000),
        }, take.workspaceId)
        if (!putRes.ok) {
          const err = await putRes.json().catch(() => ({})) as { error?: string }
          throw new Error(err.error || 'Upload interrupted.')
        }
        const next = await putRes.json() as { offset: number }
        offset = next.offset
        onProgress?.(Math.min(1, offset / size))
      }
    } finally {
      await handle.close()
    }

    const completeRes = await runtime.request(`/api/uploads/${take.id}/complete`, {
      method: 'POST',
      headers: { 'X-Repro': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: take.project,
        title: take.title,
        notes: take.notes,
        markers: take.markers,
        // The workspace treats USB and desktop video as live screen captures.
        source: 'screen',
        bytes: size,
        share: !take.interrupted && take.delivery === 'mcp',
        ...(!take.interrupted && take.delivery === 'codex' && take.repositoryId ? { repositoryId: take.repositoryId } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    }, take.workspaceId)
    if (!completeRes.ok) {
      const err = await completeRes.json().catch(() => ({})) as { error?: string }
      throw new Error(err.error || 'Could not finalize recording upload.')
    }
    rmSync(this.directory(take.id), { recursive: true, force: true })
  }
}
