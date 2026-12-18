import {
  closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync,
  readSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { CHUNK_SIZE, MAX_BYTES, type Recording, type TranscriptionInfo } from '../shared/types.ts'
import { mediaAvailable, prepareVideo } from './media.ts'
import type { SettingsStore } from './settings.ts'
import { identifier, metadataSchema, now, RequestError, Store } from './store.ts'
import { transcribe, transcriptionStatus } from './transcription.ts'
import type { Agents } from './agents.ts'

export const completeSchema = metadataSchema.extend({
  source: z.enum(['screen', 'upload']),
  bytes: z.int().positive().max(MAX_BYTES),
  share: z.boolean(),
  repositoryId: identifier.optional(),
}).refine(value => !(value.share && value.repositoryId), 'Choose a single destination.')

export function markersWithin(markers: Recording['markers'], durationMs: number) {
  return markers.map(marker => ({ ...marker, atMs: Math.min(marker.atMs, durationMs - 1) }))
    .sort((a, b) => a.atMs - b.atMs)
}

export class Recordings {
  private active = new Map<string, AbortController>()
  private converting = false
  private transcribing = false
  private closed = false
  private cleanupTimer: NodeJS.Timeout
  readonly media = mediaAvailable()

  constructor(
    readonly store: Store,
    private agents: Agents,
    private settings?: SettingsStore,
    private hosted = false,
    private envOpenAiKey = process.env.REPRO_OPENAI_API_KEY?.trim(),
  ) {
    this.collectAbandoned()
    this.cleanupTimer = setInterval(() => this.collectAbandoned(), 60 * 60_000)
    this.cleanupTimer.unref()
    this.pump()
  }

  private get transcriptionOptions() {
    if (this.hosted) return {}
    const config = this.settings?.get()
    return {
      openAiKey: config?.openaiApiKey?.trim() || this.envOpenAiKey?.trim() || undefined,
      openAiTranscription: Boolean(config?.openAiTranscription),
    }
  }

  get transcriptionInfo(): TranscriptionInfo {
    return transcriptionStatus(this.transcriptionOptions)
  }

  get transcription(): boolean {
    return this.transcriptionInfo.available
  }

  refreshCapabilities() {
    this.pump()
    this.agents.pump()
  }

  private source(id: string) {
    return join(this.store.directory(id), 'source')
  }

  private collectAbandoned() {
    for (const id of readdirSync(join(this.store.root, 'media'))) {
      if (!identifier.safeParse(id).success) continue
      const dir = this.store.directory(id)
      if (!this.store.get(id)) {
        const file = this.source(id)
        if (statSync(existsSync(file) ? file : dir).mtimeMs < Date.now() - 86400_000) {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    }
  }

  offset(id: string) {
    const file = this.source(id)
    return existsSync(file) ? statSync(file).size : 0
  }

  // Each append is bounded and synchronous so two overlapping PUTs can't race.
  // The server offset is authoritative if the client loses an acknowledgement.
  append(id: string, offset: number, chunk: Buffer) {
    if (!this.media) throw new RequestError(503, 'Install FFmpeg and FFprobe to process recordings.')
    if (!Buffer.isBuffer(chunk) || !chunk.length || chunk.length > CHUNK_SIZE) {
      throw new RequestError(400, 'Send a nonempty video chunk up to 5 MiB.')
    }
    if (offset + chunk.length > MAX_BYTES) throw new RequestError(413, 'The maximum recording size is 1 GiB.')
    if (this.store.get(id)) throw new RequestError(409, 'Upload already completed.')
    const path = this.source(id)
    if (!offset) mkdirSync(this.store.directory(id), { recursive: true, mode: 0o700 })
    if (offset && !existsSync(path)) throw new RequestError(409, 'Upload expired. Start again.')
    const fd = openSync(path, 'a+', 0o600)
    try {
      const size = fstatSync(fd).size
      if (offset !== size) {
        if (offset + chunk.length === size) {
          const previous = Buffer.alloc(chunk.length)
          readSync(fd, previous, 0, chunk.length, offset)
          if (previous.equals(chunk)) return size
        }
        throw new RequestError(409, 'The upload offset changed. Resume the upload.')
      }
      try {
        let written = 0
        while (written < chunk.length) written += writeSync(fd, chunk, written)
        fsyncSync(fd)
        return size + written
      } catch (error) {
        truncateSync(path, size)
        throw error
      }
    } finally {
      closeSync(fd)
    }
  }

  complete(id: string, input: z.infer<typeof completeSchema>) {
    const existing = this.store.get(id)
    if (existing) return existing
    if (this.offset(id) !== input.bytes) throw new RequestError(409, 'The video has not finished uploading.')
    const { share, bytes: _bytes, repositoryId, ...fields } = input
    const project = this.store.ensureProject(fields.project)
    const run = repositoryId ? this.agents.plan(repositoryId, project) : undefined
    const date = now()
    const item = this.store.create({
      ...fields, project, run, id, createdAt: date, updatedAt: date,
      durationMs: 0, hasAudio: false, width: 0, height: 0,
      status: 'processing', sharedAt: null, sendWhenReady: share, reply: null, error: null,
      transcript: [], transcriptState: 'unavailable',
    })
    this.pump()
    return item
  }

  retry(id: string) {
    const updated = this.store.change(id, item => {
      if (item.status === 'failed') {
        item.status = 'processing'
        item.error = null
      } else if (item.hasAudio && ['failed', 'unavailable'].includes(item.transcriptState) && this.transcription) {
        item.transcriptState = 'pending'
      } else {
        throw new RequestError(409, 'This recording cannot be retried.')
      }
    })
    this.pump()
    return updated
  }

  remove(id: string) {
    this.active.get(id)?.abort()
    this.store.delete(id)
    rmSync(this.store.directory(id), { recursive: true, force: true })
  }

  // Processing state lives in SQLite. A restart picks up incomplete jobs.
  // A long transcription must not block playback of the next recording.
  private pump() {
    if (this.closed || (this.converting && this.transcribing)) return
    const items = this.store.list().reverse()
    const video = items.find(item => item.status === 'processing')
    if (video && !this.converting) {
      this.converting = true
      this.run(video, 'video')
    }
    const audio = items.find(item => item.transcriptState === 'pending')
    if (audio && !this.transcribing) {
      this.transcribing = true
      this.run(audio, 'audio')
    }
  }

  private run({ id, source }: Recording, kind: 'video' | 'audio') {
    const controller = new AbortController()
    this.active.set(id, controller)
    const task = kind === 'video' ? this.convert(id, source, controller.signal) : this.listen(id, controller.signal)
    void task.catch(error => {
      if (controller.signal.aborted) return
      this.store.change(id, item => {
        if (kind === 'audio') {
          item.transcriptState = 'failed'
        } else {
          item.status = 'failed'
          item.sendWhenReady = false
          if (item.run) item.run.state = 'failed'
          item.error = error instanceof Error && !('code' in error) && error.message.length < 160
            ? error.message : 'Could not process this video. Check storage and try again.'
        }
      })
    }).finally(() => {
      this.active.delete(id)
      if (kind === 'video') this.converting = false
      else this.transcribing = false
      this.pump()
      if (kind === 'audio') this.agents.pump()
    }).catch(() => console.error('Could not update the media queue. Check database and disk access.'))
  }

  private async convert(id: string, source: Recording['source'], signal: AbortSignal) {
    const result = await prepareVideo(this.source(id), this.store.directory(id), signal, source)
    signal.throwIfAborted()
    this.store.change(id, item => {
      Object.assign(item, result)
      item.status = 'draft'
      item.markers = markersWithin(item.markers, result.durationMs)
      item.transcriptState = !result.hasAudio ? 'silent' : this.transcription ? 'pending' : 'unavailable'
    })
    try { rmSync(this.source(id), { force: true }) } catch { console.warn('Could not remove the upload source.') }
    this.agents.pump()
  }

  private async listen(id: string, signal: AbortSignal) {
    const transcript = this.transcription ? await transcribe(this.store.video(id), signal, this.transcriptionOptions) : []
    signal.throwIfAborted()
    const path = join(this.store.directory(id), 'transcript.txt')
    writeFileSync(path + '.tmp', transcript.map(line => '[' + line.atMs + 'ms] ' + line.text).join('\n'), { mode: 0o600 })
    renameSync(path + '.tmp', path)
    this.store.change(id, item => {
      item.transcript = markersWithin(transcript, item.durationMs)
      item.transcriptState = !this.transcription ? 'unavailable' : transcript.length ? 'ready' : 'silent'
    })
  }

  close() {
    this.closed = true
    clearInterval(this.cleanupTimer)
    for (const task of this.active.values()) task.abort()
  }
}
