import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { findExecutable } from '../server/media.ts'
import { defaultModelPath } from '../server/transcription.ts'

// OpenAI's multilingual base model. Pin the digest from the official manifest
// at https://github.com/openai/whisper/blob/main/whisper/__init__.py .
const expected = 'ed3a0b6b1c0edf879ad9b11b1af5a0e6ab5db9205f891f668f8b0e6c6326e34e'
const url = `https://openaipublic.azureedge.net/main/whisper/models/${expected}/base.pt`
const target = defaultModelPath()

async function verify(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== expected) throw new Error(`Unexpected SHA-256 digest for ${path}.`)
}

async function setup() {
  if (!findExecutable(process.env.REPRO_WHISPER_BIN || 'whisper')) {
    throw new Error('Install the openai-whisper CLI first. On macOS run brew install openai-whisper.')
  }
  if (existsSync(target)) {
    await verify(target)
    return
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(dirname(target), '.repro-'))
  try {
    console.log('Downloading the Whisper base model (145 MB)…')
    const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) })
    if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}).`)
    const temp = join(directory, 'base.pt')
    await pipeline(response.body, async function* (source) {
      let bytes = 0
      for await (const chunk of source) {
        bytes += chunk.byteLength
        if (bytes > 145_262_807) throw new Error('Unexpected model size.')
        yield chunk
      }
    }, createWriteStream(temp, { mode: 0o600, flags: 'wx' }))
    await verify(temp)
    await link(temp, target)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

try {
  await setup()
  console.log(`Verified the local Whisper model at ${target}.`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
