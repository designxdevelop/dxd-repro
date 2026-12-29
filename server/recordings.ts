import {
  closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync,
  readSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { agentActive, CHUNK_SIZE, MAX_BYTES, type Recording, type TranscriptionInfo } from '../shared/types.ts'
import { redactionError, type Redaction } from '../shared/redaction.ts'
import { mediaAvailable, prepareVideo, renderRedaction } from './media.ts'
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

export const copySchema = z.strictObject({
  copyId: identifier,
  expectedUpdatedAt: z.string().max(64),
  title: metadataSchema.shape.title,
  edits: z.unknown(),
})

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
      ...((share || run) && this.transcriptionInfo.engine === 'openai' ? { cloudSpeech: true } : {}),
      transcript: [], transcriptState: 'unavailable',
    })
    this.pump()
    return item
  }

  // A privacy edit always produces an independent draft. Queue the recipe in
  // SQLite so closing the editor or restarting Repro cannot lose a long render.
  editCopy(id: string, { copyId, expectedUpdatedAt, title, edits }: z.infer<typeof copySchema>) {
    const original = this.store.require(id)
    const existing = this.store.get(copyId)
    if (existing || existsSync(this.store.directory(copyId))) {
      throw new RequestError(409, 'This copy already exists. Check the library before creating another.')
    }
    if (original.updatedAt !== expectedUpdatedAt) throw new RequestError(409, 'The recording changed. Open the editor again.')
    if (!this.media || !original.durationMs || agentActive(original) || original.sendWhenReady) {
      throw new RequestError(409, 'Wait until the recording and handoff are ready before editing.')
    }
    const problem = redactionError(edits, original)
    if (problem) throw new RequestError(400, problem)
    const recipe = edits as Redaction
    // Rebase retained marks. Never bring across free text, transcripts, agent
    // outputs, a destination or previously exported media from the original.
    const markers = original.markers
      .filter(m => m.atMs >= recipe.startMs && m.atMs < recipe.endMs)
      .map(({ atMs, x, y }) => ({ atMs: atMs - recipe.startMs, x, y, text: '' }))
    const date = now()
    const copy = this.store.create({
      id: copyId, project: original.project, title, notes: '', markers, source: original.source,
      createdAt: date, updatedAt: date, durationMs: 0, hasAudio: false, width: 0, height: 0,
      status: 'processing', sharedAt: null, reply: null, error: null, reviewCopy: true,
      transcript: [], transcriptState: 'unavailable', pendingEdit: { sourceId: id, edits: recipe },
    })
    this.pump()
    return copy
  }

  retry(id: string, allowCloud = false) {
    const updated = this.store.change(id, item => {
      if (item.status === 'failed') {
        if (item.pendingEdit && !this.store.get(item.pendingEdit.sourceId)) {
          throw new RequestError(409, 'The original recording was deleted.')
        }
        item.status = 'processing'
        item.error = null
      } else if (item.hasAudio && ['failed', 'unavailable'].includes(item.transcriptState) && this.transcription) {
        if (this.transcriptionInfo.engine === 'openai' && !allowCloud) {
          throw new RequestError(409, 'Confirm sending the narration to OpenAI before transcribing.')
        }
        if (allowCloud && this.transcriptionInfo.engine === 'openai') item.cloudSpeech = true
        item.transcriptState = 'pending'
      } else {
        throw new RequestError(409, 'This recording cannot be retried.')
      }
    })
    this.pump()
    return updated
  }

  remove(id: string) {
    if (this.store.list().some(item => item.status === 'processing' && item.pendingEdit?.sourceId === id)) {
      throw new RequestError(409, 'An edited copy still needs this recording. Wait for it to finish or delete the copy first.')
    }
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

  private run(recording: Recording, kind: 'video' | 'audio') {
    const { id } = recording
    const controller = new AbortController()
    this.active.set(id, controller)
    const task = kind === 'video' ? this.convert(recording, controller.signal) : this.listen(recording, controller.signal)
    void task.catch(error => {
      if (controller.signal.aborted) return
      this.store.change(id, item => {
        if (kind === 'audio') {
          delete item.cloudSpeech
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

  private async convert({ id, source, pendingEdit }: Recording, signal: AbortSignal) {
    if (pendingEdit) {
      if (id === pendingEdit.sourceId || !this.store.get(pendingEdit.sourceId)?.durationMs) {
        throw new Error('The original recording is unavailable.')
      }
      // A crash may leave staging files or a full render without a committed
      // recording. Only this unpublished, job-owned directory is disposable.
      rmSync(this.store.directory(id), { recursive: true, force: true })
    }
    const result = pendingEdit
      ? await renderRedaction(this.store.video(pendingEdit.sourceId), this.store.directory(id), pendingEdit.edits, signal)
      : await prepareVideo(this.source(id), this.store.directory(id), signal, source)
    signal.throwIfAborted()
    this.store.change(id, item => {
      delete item.pendingEdit
      Object.assign(item, result)
      item.status = 'draft'
      item.markers = markersWithin(item.markers, result.durationMs)
      const engine = this.transcriptionInfo.engine
      // The cloud fallback is opt-in for direct handoffs. A draft may contain
      // speech its owner still intends to mute, even with that setting on.
      if (!result.hasAudio || engine !== 'openai' || !(item.run?.state === 'waiting' || item.sendWhenReady)) delete item.cloudSpeech
      item.transcriptState = !result.hasAudio ? 'silent' : engine === 'whisper' || item.cloudSpeech ? 'pending' : 'unavailable'
    })
    try { rmSync(this.source(id), { force: true }) } catch { console.warn('Could not remove the upload source.') }
    this.agents.pump()
  }

  private async listen({ id, cloudSpeech }: Recording, signal: AbortSignal) {
    // A queued local job must not silently switch to cloud if Whisper is removed.
    const options = cloudSpeech ? this.transcriptionOptions : {}
    const available = transcriptionStatus(options).available
    const transcript = available ? await transcribe(this.store.video(id), signal, options) : []
    signal.throwIfAborted()
    const path = join(this.store.directory(id), 'transcript.txt')
    writeFileSync(path + '.tmp', transcript.map(line => '[' + line.atMs + 'ms] ' + line.text).join('\n'), { mode: 0o600 })
    renameSync(path + '.tmp', path)
    this.store.change(id, item => {
      delete item.cloudSpeech
      item.transcript = markersWithin(transcript, item.durationMs)
      item.transcriptState = !available ? 'unavailable' : transcript.length ? 'ready' : 'silent'
    })
  }

  close() {
    this.closed = true
    clearInterval(this.cleanupTimer)
    for (const task of this.active.values()) task.abort()
  }
}
