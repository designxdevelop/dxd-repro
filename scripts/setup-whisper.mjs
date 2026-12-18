import { existsSync } from 'node:fs'
import { findExecutable } from '../server/media.ts'
import { defaultModelPath, downloadWhisperModel } from '../server/transcription.ts'

async function setup() {
  if (!findExecutable(process.env.REPRO_WHISPER_BIN || 'whisper')) {
    throw new Error('Install the openai-whisper CLI first. On macOS run brew install openai-whisper.')
  }
  const target = defaultModelPath()
  if (!existsSync(target)) {
    console.log('Downloading the Whisper base model (145 MB)…')
  }
  return await downloadWhisperModel()
}

try {
  const target = await setup()
  console.log(`Verified the local Whisper model at ${target}.`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
