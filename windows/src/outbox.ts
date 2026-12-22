import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DeliveryMode, Marker, OfflineTake, WorkspaceState } from './types.ts'
import type { WorkspaceRuntime } from './runtime.ts'
import { appDataRoot } from './prefs.ts'

const CHUNK_BYTES = 1024 * 1024

export class Outbox {
  readonly root: string
  private streams = new Map<string, WriteStream>()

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

  pending(): OfflineTake[] {
    if (!existsSync(this.root)) return []
    const items: OfflineTake[] = []
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const info = join(this.root, entry.name, 'info.json')
      if (!existsSync(info)) continue
      try {
        const take = JSON.parse(readFileSync(info, 'utf8')) as OfflineTake
        if (take.id && existsSync(this.moviePath(take)) && statSync(this.moviePath(take)).size > 0) {
          items.push(take)
        }
      } catch { /* ignore unreadable takes */ }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  retryable(workspace: WorkspaceState | null): OfflineTake[] {
    if (!workspace?.media || !workspace.workspaceId) return []
    return this.pending().filter(take => {
      if (take.workspaceId !== workspace.workspaceId) return false
      if (!take.repositoryId) return true
      return workspace.localAgent === 'ready' && Boolean(workspace.repositories?.some(repo =>
        repo.id === take.repositoryId
        && repo.project === take.project
        && (!repo.astra || workspace.astra),
      ))
    })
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
    const stream = createWriteStream(this.moviePath(take), { flags: 'w', mode: 0o600 })
    this.streams.set(id, stream)
    return take
  }

  async writeChunk(id: string, chunk: Buffer): Promise<void> {
    const stream = this.streams.get(id)
    if (!stream) throw new Error('Recording stream is not active.')
    if (!stream.write(chunk)) {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        stream.once('drain', resolveWrite)
        stream.once('error', rejectWrite)
      })
    }
  }

  async finishStream(id: string): Promise<void> {
    const stream = this.streams.get(id)
    if (!stream) return
    this.streams.delete(id)
    await new Promise<void>((resolveEnd, rejectEnd) => {
      stream.once('finish', resolveEnd)
      stream.once('error', rejectEnd)
      stream.end()
    })
  }

  finalizeTake(take: OfflineTake, markers: Marker[], durationMs: number): OfflineTake {
    const finalized: OfflineTake = {
      ...take,
      markers,
      durationMs: Math.max(1000, Math.round(durationMs)),
    }
    const path = this.infoPath(take.id)
    writeFileSync(path + '.tmp', JSON.stringify(finalized, null, 2) + '\n', { mode: 0o600 })
    renameSync(path + '.tmp', path)
    return finalized
  }

  async discard(id: string): Promise<void> {
    const stream = this.streams.get(id)
    if (stream) {
      this.streams.delete(id)
      await new Promise<void>(done => {
        stream.close(() => done())
      })
    }
    rmSync(this.directory(id), { recursive: true, force: true })
  }

  async upload(take: OfflineTake, runtime: WorkspaceRuntime, onProgress?: (value: number) => void): Promise<void> {
    const filePath = this.moviePath(take)
    const size = statSync(filePath).size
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
        source: take.source,
        bytes: size,
        share: take.delivery === 'mcp',
        ...(take.delivery === 'codex' && take.repositoryId ? { repositoryId: take.repositoryId } : {}),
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
