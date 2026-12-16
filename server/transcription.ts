import { execFile } from 'node:child_process'
import { accessSync, constants, createReadStream, existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { MAX_DURATION_MS, type TimedText } from '../shared/types.ts'
import { findExecutable, writeNarration } from './media.ts'
import { workspaceDir } from './paths.ts'

const run = promisify(execFile)

export function defaultModelPath() {
  const local = resolve(workspaceDir(), 'whisper', 'base.pt')
  const cache = resolve(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'whisper', 'base.pt')
  return !existsSync(local) && existsSync(cache) ? cache : local
}

function localWhisper() {
  // Passing a model name to Whisper may download a checkpoint. Always use an
  // existing absolute path instead, even for the default model.
  const model = process.env.REPRO_WHISPER_MODEL || defaultModelPath()
  if (!isAbsolute(model)) return
  try {
    accessSync(model, constants.R_OK)
    const file = statSync(model)
    if (!file.isFile() || !file.size) return
  } catch {
    return
  }
  const binary = findExecutable(process.env.REPRO_WHISPER_BIN || 'whisper')
  if (binary) return { binary, model }
}

export function transcriptionAvailable(): boolean {
  return Boolean(localWhisper())
}

// Whisper can invent a short phrase on an entirely silent microphone track.
// The WAV we just encoded is signed 16-bit PCM with a 44-byte header.
async function hasSound(path: string, signal?: AbortSignal) {
  for await (const pcm of createReadStream(path, { start: 44, signal })) {
    for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
      if (Math.abs(pcm.readInt16LE(offset)) >= 4) return true
    }
  }
  return false
}

export async function transcribe(videoPath: string, signal?: AbortSignal): Promise<TimedText[]> {
  signal?.throwIfAborted()
  const whisper = localWhisper()
  if (!whisper) throw new Error('Install the Whisper CLI and a local model to transcribe recordings.')
  const directory = await mkdtemp(join(tmpdir(), 'repro-speech-'))
  try {
    const audio = join(directory, 'narration.wav')
    await writeNarration(videoPath, audio, signal)
    if (!(await hasSound(audio, signal))) return []
    signal?.throwIfAborted()
    await run(whisper.binary, [
      audio, '--model', whisper.model, '--output_format', 'json', '--output_dir', directory,
      '--device', 'cpu', '--fp16', 'False', '--threads', '4', '--verbose', 'False',
      '--condition_on_previous_text', 'False',
    ], {
      cwd: directory, timeout: 30 * 60_000, killSignal: 'SIGKILL', signal,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH, HOME: homedir(), TMPDIR: directory,
        PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
      },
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
    await rm(directory, { recursive: true, force: true })
  }
}
