import { createHash } from 'node:crypto'
import { accessSync, constants, createReadStream, createWriteStream, existsSync, statSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { MAX_DURATION_MS, type TimedText, type TranscriptionInfo } from '../shared/types.ts'
import { execCommand } from './exec.ts'
import { findExecutable, writeNarration } from './media.ts'
import { workspaceDir } from './paths.ts'

// OpenAI's multilingual base model. Pin the digest from the official manifest
// at https://github.com/openai/whisper/blob/main/whisper/__init__.py .
export const WHISPER_BASE_DIGEST = 'ed3a0b6b1c0edf879ad9b11b1af5a0e6ab5db9205f891f668f8b0e6c6326e34e'
const WHISPER_BASE_URL = `https://openaipublic.azureedge.net/main/whisper/models/${WHISPER_BASE_DIGEST}/base.pt`
const WHISPER_BASE_MAX_BYTES = 145_262_807
const MAX_OPENAI_AUDIO_BYTES = 24 * 1024 * 1024

let activeDownload: Promise<string> | undefined

export function defaultModelPath() {
  const local = resolve(workspaceDir(), 'whisper', 'base.pt')
  const cache = resolve(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'whisper', 'base.pt')
  return !existsSync(local) && existsSync(cache) ? cache : local
}

export function whisperCliAvailable(): boolean {
  return Boolean(findExecutable(process.env.REPRO_WHISPER_BIN || 'whisper'))
}

function validModelPath(): string | undefined {
  const model = process.env.REPRO_WHISPER_MODEL || defaultModelPath()
  if (model === 'off' || !isAbsolute(model)) return undefined
  try {
    accessSync(model, constants.R_OK)
    const file = statSync(model)
    if (!file.isFile() || !file.size) return undefined
    return model
  } catch {
    return undefined
  }
}

export function whisperModelReady(): boolean {
  return Boolean(validModelPath())
}

export function isDownloadingWhisperModel(): boolean {
  return Boolean(activeDownload)
}

function localWhisper() {
  // Passing a model name to Whisper may download a checkpoint. Always use an
  // existing absolute path instead, even for the default model.
  const model = validModelPath()
  if (!model) return
  const binary = findExecutable(process.env.REPRO_WHISPER_BIN || 'whisper')
  if (binary) return { binary, model }
}

export type TranscriptionOptions = {
  openAiKey?: string
  openAiTranscription?: boolean
  request?: typeof fetch
}

export function transcriptionStatus(options?: TranscriptionOptions): TranscriptionInfo {
  const whisperCli = whisperCliAvailable()
  const downloadingModel = isDownloadingWhisperModel()
  if (process.env.REPRO_WHISPER_MODEL === 'off') {
    return {
      available: false,
      engine: 'none',
      whisperCli,
      whisperModel: false,
      downloadingModel,
      openAiTranscription: false,
    }
  }
  const whisperModel = whisperModelReady()
  const openAiTranscription = Boolean(options?.openAiTranscription)
  if (whisperCli && whisperModel) {
    return {
      available: true,
      engine: 'whisper',
      whisperCli,
      whisperModel,
      downloadingModel,
      openAiTranscription,
    }
  }
  if (openAiTranscription && options?.openAiKey?.trim()) {
    return {
      available: true,
      engine: 'openai',
      whisperCli,
      whisperModel,
      downloadingModel,
      openAiTranscription,
    }
  }
  return {
    available: false,
    engine: 'none',
    whisperCli,
    whisperModel,
    downloadingModel,
    openAiTranscription,
  }
}

export function transcriptionAvailable(options?: TranscriptionOptions): boolean {
  return transcriptionStatus(options).available
}

async function verifyWhisperDigest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== WHISPER_BASE_DIGEST) {
    throw new Error(`Unexpected SHA-256 digest for ${path}.`)
  }
}

export async function downloadWhisperModel(signal?: AbortSignal): Promise<string> {
  if (activeDownload) return activeDownload
  const runDownload = (async () => {
    const target = defaultModelPath()
    if (existsSync(target)) {
      await verifyWhisperDigest(target)
      return target
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const directory = await mkdtemp(join(dirname(target), '.repro-'))
    try {
      const deadline = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)])
        : AbortSignal.timeout(10 * 60_000)
      const response = await fetch(WHISPER_BASE_URL, { signal: deadline, redirect: 'error' })
      if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}).`)
      const temp = join(directory, 'base.pt')
      await pipeline(response.body, async function* (source) {
        let bytes = 0
        for await (const chunk of source) {
          bytes += chunk.byteLength
          if (bytes > WHISPER_BASE_MAX_BYTES) throw new Error('Unexpected model size.')
          yield chunk
        }
      }, createWriteStream(temp, { mode: 0o600, flags: 'wx' }))
      await verifyWhisperDigest(temp)
      try {
        await link(temp, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await verifyWhisperDigest(target)
      }
      return target
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })()
  activeDownload = runDownload
  try {
    return await runDownload
  } finally {
    if (activeDownload === runDownload) activeDownload = undefined
  }
}

// Whisper can invent a short phrase on an entirely silent microphone track.
// The WAV we just encoded is signed 16-bit PCM with a 44-byte header.
export function hasPcmSound(pcm: Buffer) {
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    if (Math.abs(pcm.readInt16LE(offset)) >= 4) return true
  }
  return false
}

async function hasSound(path: string, signal?: AbortSignal) {
  for await (const pcm of createReadStream(path, { start: 44, signal })) {
    if (hasPcmSound(pcm)) return true
  }
  return false
}

async function transcribeWithOpenAI(
  videoPath: string,
  apiKey: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<TimedText[]> {
  signal?.throwIfAborted()
  if (!apiKey || /\s/.test(apiKey)) {
    throw new Error('An OpenAI API key is required for transcription.')
  }
  const directory = await mkdtemp(join(tmpdir(), 'repro-speech-api-'))
  try {
    const audio = join(directory, 'narration.wav')
    await writeNarration(videoPath, audio, signal)
    if (!(await hasSound(audio, signal))) return []
    const info = await stat(audio)
    if (info.size > MAX_OPENAI_AUDIO_BYTES) {
      throw new Error('Recording audio exceeds the 24 MiB cloud transcription limit.')
    }
    const bytes = await readFile(audio, { signal })
    const form = new FormData()
    form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'narration.wav')
    form.append('model', 'whisper-1')
    form.append('response_format', 'verbose_json')
    form.append('timestamp_granularities[]', 'segment')

    const deadline = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
      : AbortSignal.timeout(180_000)
    const response = await request('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: form,
      redirect: 'error',
      signal: deadline,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error('OpenAI transcription failed. Check your API key and quota.')
    }
    const payload = await response.json() as {
      segments?: Array<{ start?: unknown; text?: unknown }>
      text?: unknown
    }
    const sanitize = (raw: string) => raw.trim().replaceAll(apiKey, '[redacted]').replace(/rp_[a-zA-Z0-9_-]{43}/g, '[redacted]')
    const lines: TimedText[] = []
    if (Array.isArray(payload.segments)) {
      for (const segment of payload.segments) {
        if (typeof segment?.text !== 'string' || !Number.isFinite(segment.start)) continue
        const text = sanitize(segment.text)
        const atMs = Math.round(Number(segment.start) * 1000)
        if (text && atMs >= 0 && atMs < MAX_DURATION_MS) lines.push({ atMs, text })
      }
    } else if (typeof payload.text === 'string') {
      const text = sanitize(payload.text)
      if (text) lines.push({ atMs: 0, text })
    }
    return lines
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message.includes('24 MiB')) throw error
    throw new Error('OpenAI transcription failed. Check your API key and network access.')
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

export async function transcribe(
  videoPath: string,
  signal?: AbortSignal,
  options?: TranscriptionOptions,
): Promise<TimedText[]> {
  signal?.throwIfAborted()
  const whisper = localWhisper()
  if (!whisper) {
    const key = options?.openAiKey?.trim()
    if (process.env.REPRO_WHISPER_MODEL !== 'off' && options?.openAiTranscription && key) {
      return transcribeWithOpenAI(videoPath, key, signal, options.request)
    }
    throw new Error('Install the Whisper CLI and a local model to transcribe recordings.')
  }
  const directory = await mkdtemp(join(tmpdir(), 'repro-speech-'))
  try {
    const audio = join(directory, 'narration.wav')
    await writeNarration(videoPath, audio, signal)
    if (!(await hasSound(audio, signal))) return []
    signal?.throwIfAborted()
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: homedir(), TMPDIR: directory,
      PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
    }
    if (process.platform === 'win32') {
      for (const name of ['SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
        if (process.env[name]) env[name] = process.env[name]
      }
    }
    await execCommand(whisper.binary, [
      audio, '--model', whisper.model, '--output_format', 'json', '--output_dir', directory,
      '--device', 'cpu', '--fp16', 'False', '--threads', '4', '--verbose', 'False',
      '--condition_on_previous_text', 'False',
    ], {
      cwd: directory, timeout: 30 * 60_000, killSignal: 'SIGKILL', signal,
      maxBuffer: 2 * 1024 * 1024,
      env,
    })
    signal?.throwIfAborted()
    // The Whisper CLI can exit successfully after skipping a failed input.
    const result = join(directory, 'narration.json')
    if ((await stat(result)).size > 8 * 1024 * 1024) throw new Error('Transcript too large.')
    const { segments } = JSON.parse(await readFile(result, { encoding: 'utf8', signal }))
    if (!Array.isArray(segments)) throw new Error('Invalid transcript.')
    const lines: TimedText[] = []
    for (const segment of segments) {
      if (typeof segment?.text !== 'string' || !Number.isFinite(segment.start)) continue
      const text = segment.text.trim()
      const atMs = Math.round(segment.start * 1000)
      if (text && atMs >= 0 && atMs < MAX_DURATION_MS) lines.push({ atMs, text })
    }
    return lines
  } catch {
    signal?.throwIfAborted()
    throw new Error('Local transcription failed. Check the Whisper CLI and model file.')
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
