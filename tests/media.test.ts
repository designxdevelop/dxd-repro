import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { getAudio, getFrame, h264EncodeArgs, mediaAvailable, prepareVideo, readSoundtrack, writeNarration } from '../server/media.ts'
import { defaultModelPath, transcribe, transcriptionAvailable, transcriptionStatus } from '../server/transcription.ts'
import { trySymlinkFile, cleanup, writeNodeStub } from './helpers.ts'

const run = promisify(execFile)
const ffmpeg = (...args: string[]) => run('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1', ...args], { timeout: 15_000 })

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'repro test-'))
  cleanup(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function setEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key]
  process.env[key] = value
  cleanup(t, () => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

async function source(dir: string, webm = false) {
  // Extensionless on purpose, like the assembled browser upload.
  const video = join(dir, 'source')
  const h264 = webm ? [] : [...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p']
  await ffmpeg(
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=2:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2',
    '-metadata', 'title=private-title', '-threads:v', '1',
    ...(webm
      ? ['-c:v', 'libvpx', '-c:a', 'libopus', '-f', 'webm', '-live', '1']
      : [...h264, '-c:a', 'aac', '-f', 'mp4']),
    video,
  )
  return video
}

async function streamHash(file: string, track: 'v' | 'a') {
  return (await ffmpeg('-i', file, '-map', '0:' + track + ':0', '-c', 'copy', '-f', 'hash', '-')).stdout
}

// Project 100 ms of the decoded mono 16 kHz PCM onto the exact tone. Using
// both phases makes the check independent of AAC delay and resampling phase.
function tone(wav: Buffer, atMs: number, hz: number, present: boolean) {
  let sine = 0
  let cosine = 0
  for (let i = 0; i < 1600; i++) {
    const sample = wav.readInt16LE(44 + 2 * (atMs * 16 + i))
    const angle = 2 * Math.PI * hz * i / 16000
    sine += sample * Math.sin(angle)
    cosine += sample * Math.cos(angle)
  }
  const level = Math.hypot(sine, cosine) / 800
  assert.ok(present ? level > 250 : level < 25, `Expected ${hz} Hz ${present ? 'present' : 'absent'} at ${atMs} ms, level ${level}`)
}

test('screen recordings mix delayed microphone and stereo system audio on the video timeline', async t => {
  const dir = await scratch(t)
  const input = join(dir, 'capture.mov')
  await ffmpeg(
    '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=5:d=3',
    '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100:duration=1',
    '-itsoffset', '0.3', '-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=48000:duration=2.5',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-ac:a:1', '2',
    ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', '-c:a', 'aac', input,
  )
  const signal = new AbortController().signal
  const info = await prepareVideo(input, dir, signal, 'screen')
  const output = join(dir, 'video.mp4')
  assert.equal(info.durationMs, 3000)
  assert.equal(info.hasAudio, true)
  assert.equal(await streamHash(output, 'v'), await streamHash(input, 'v'))
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,channels', '-of', 'json', output])
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: 'h264' }, { codec_name: 'aac', channels: 2 }])
  const speech = join(dir, 'narration.wav')
  await writeNarration(output, speech)
  for (const wav of [await getAudio(output, 0, 2700), await readFile(speech), await readSoundtrack(output, 0, 2.7, signal)]) {
    for (const [time, mic, system] of [[50, false, false], [450, false, true], [1200, true, true], [2450, false, true]] as const) {
      tone(wav, time, 700, mic)
      tone(wav, time, 1200, system)
    }
  }

  // The very same file imported as a movie must keep only its original first audio track.
  const upload = join(dir, 'import')
  await prepareVideo(input, upload, signal, 'upload')
  const movie = join(upload, 'video.mp4')
  const tracks = await run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'json', movie])
  assert.deepEqual(JSON.parse(tracks.stdout).streams, [{ codec_name: 'aac' }])
  assert.equal(await streamHash(movie, 'a'), await streamHash(input, 'a'))
  const imported = await getAudio(movie, 1000, 500)
  tone(imported, 100, 700, true)
  tone(imported, 100, 1200, false)
})

test('a screen capture never mixes a third audio stream into the recording', async t => {
  const dir = await scratch(t)
  const input = join(dir, 'multiple.mov')
  await ffmpeg(
    '-f', 'lavfi', '-i', 'color=black:s=160x90:r=5:d=1',
    ...[500, 1100, 1900].flatMap(hz => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=1`]),
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a',
    ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', input,
  )
  await prepareVideo(input, dir, undefined, 'screen')
  const wav = await getAudio(join(dir, 'video.mp4'), 0, 500)
  tone(wav, 100, 500, true)
  tone(wav, 100, 1100, true)
  tone(wav, 100, 1900, false)
})

test('a delayed single capture track keeps its leading silence for Whisper', async t => {
  const dir = await scratch(t)
  const input = join(dir, 'capture.mp4')
  await ffmpeg(
    '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=5:d=2',
    '-itsoffset', '0.6', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=1',
    ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', '-c:a', 'aac', input,
  )
  await prepareVideo(input, dir, undefined, 'screen')
  const speech = join(dir, 'narration.wav')
  await writeNarration(join(dir, 'video.mp4'), speech)
  const wav = await readFile(speech)
  tone(wav, 200, 900, false)
  tone(wav, 700, 900, true)
  tone(wav, 1350, 900, true)
})

test('MP4 remux preserves H.264 and AAC, strips metadata, and places its index first', async t => {
  assert.ok(mediaAvailable(), 'Install ffmpeg and ffprobe on PATH')
  const dir = await scratch(t)
  const input = await source(dir)
  const output = join(dir, 'video.mp4')
  const info = await prepareVideo(input, dir)
  assert.deepEqual(info, { width: 320, height: 180, durationMs: 2000, hasAudio: true })
  const data = await readFile(output)
  assert.ok(data.indexOf('moov') > 0 && data.indexOf('moov') < data.indexOf('mdat'))
  assert.ok(!data.includes('private-title'))
  assert.equal(await streamHash(input, 'v'), await streamHash(output, 'v'))
  assert.equal(await streamHash(input, 'a'), await streamHash(output, 'a'))
  const frame = await getFrame(output, 0)
  assert.equal(frame.readUInt16BE(), 0xffd8)
  assert.deepEqual(await getFrame(output, 499), frame)
  assert.notDeepEqual(await getFrame(output, 500), frame)
  assert.deepEqual(await getFrame(output, 1999), await getFrame(output, 1500))
})

test('live WebM with no duration becomes seekable MP4 with a poster and bounded mono WAV', async t => {
  const dir = await scratch(t)
  const input = await source(dir, true)
  const info = await prepareVideo(input, dir)
  assert.ok(info.durationMs >= 1950 && info.durationMs <= 2050)
  assert.equal(info.hasAudio, true)
  const output = join(dir, 'video.mp4')
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', output])
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: 'h264' }, { codec_name: 'aac' }])
  assert.equal((await readFile(join(dir, 'poster.jpg'))).readUInt16BE(), 0xffd8)
  const clip = await getAudio(output, 250, 500)
  assert.equal(clip.toString('ascii', 0, 4), 'RIFF')
  assert.equal(clip.readUInt32LE(4), clip.length - 8)
  assert.equal(clip.readUInt16LE(22), 1)
  assert.equal(clip.readUInt32LE(24), 16_000)
  assert.equal(clip.readUInt32LE(40), 16_000)
  assert.equal(clip.length, 16_044)
  for (const duration of [0, -1, Number.NaN, 30_001]) {
    await assert.rejects(getAudio(output, 0, duration), RangeError)
  }
  await assert.rejects(getFrame(output, -1), RangeError)
  await assert.rejects(getFrame(output, Number.POSITIVE_INFINITY), RangeError)
})

test('MOV without a microphone is playable and frame dimensions stay bounded', async t => {
  const dir = await scratch(t)
  const input = join(dir, 'portrait.mov')
  await ffmpeg('-f', 'lavfi', '-i', 'color=blue:s=960x1920:r=1:d=1', ...(await h264EncodeArgs(undefined, { fast: true })), '-pix_fmt', 'yuv420p', input)
  const info = await prepareVideo(input, dir)
  assert.deepEqual(info, { width: 960, height: 1920, durationMs: 1000, hasAudio: false })
  const output = join(dir, 'video.mp4')
  await assert.rejects(getAudio(output, 0, 100), /no playable audio/)
  const framePath = join(dir, 'frame.jpg')
  await writeFile(framePath, await getFrame(output, 100))
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', framePath])
  assert.deepEqual(JSON.parse(stdout).streams, [{ width: 800, height: 1600 }])
})

test('rejects damaged, playlist, symlink, audio-only, and oversized duration without publishing files', async t => {
  const dir = await scratch(t)
  const input = join(dir, 'private-path.mp4')
  await writeFile(input, 'corrupt')
  await assert.rejects(prepareVideo(input, dir), { message: 'Use a playable WebM, MP4 or MOV file with a video track.' })
  await writeFile(input, 'ffconcat version 1.0\nfile example.mp4\n')
  await assert.rejects(prepareVideo(input, dir), /playable/)
  const link = join(dir, 'link')
  if (await trySymlinkFile(input, link)) {
    await assert.rejects(prepareVideo(link, dir), /playable/)
  }
  const audio = join(dir, 'audio.m4a')
  await ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', audio)
  await assert.rejects(prepareVideo(audio, dir), /video track/)
  const mp4H264 = await h264EncodeArgs(undefined, { fast: true })
  for (const ext of ['mp4', 'webm']) {
    const long = join(dir, 'long.' + ext)
    await ffmpeg('-f', 'lavfi', '-i', 'color=red:s=64x64:r=1/901:d=2703',
      ...(ext === 'mp4' ? [...mp4H264, '-pix_fmt', 'yuv420p'] : ['-c:v', 'libvpx', '-live', '1']),
      '-threads:v', '1', long)
    await assert.rejects(prepareVideo(long, dir), /30 minutes/)
  }
  await assert.rejects(prepareVideo(input, dir, AbortSignal.abort()), { name: 'AbortError' })
  assert.ok(!(await readdir(dir)).some(name => /^(\.prepare-|video\.mp4|poster\.jpg)/.test(name)))
})

test('model setup uses the data directory and reuses a previously cached model', async t => {
  const dir = await scratch(t)
  const local = join(dir, 'project')
  const cache = join(dir, 'cache')
  setEnv(t, 'REPRO_DATA_DIR', local)
  setEnv(t, 'XDG_CACHE_HOME', cache)
  const model = (root: string) => join(root, 'whisper', 'base.pt')
  assert.equal(defaultModelPath(), model(local))
  for (const path of [cache, local]) {
    await mkdir(join(path, 'whisper'), { recursive: true })
    await writeFile(model(path), 'test')
    assert.equal(defaultModelPath(), model(path))
  }
})

test('local Whisper receives only a WAV and explicit model, returns timed speech, and cleans up after abort', async t => {
  const dir = await scratch(t)
  const video = await source(dir)
  const model = join(dir, 'model.pt')
  const binary = join(dir, process.platform === 'win32' ? 'whisper.cmd' : 'whisper')
  setEnv(t, 'REPRO_WHISPER_MODEL', 'off')
  setEnv(t, 'REPRO_WHISPER_BIN', binary)
  assert.equal(transcriptionAvailable(), false)
  await assert.rejects(transcribe(video), /local model/)
  process.env.REPRO_WHISPER_MODEL = model
  await writeFile(model, 'test-only model')
  assert.equal(transcriptionAvailable(), false)
  writeNodeStub(dir, 'whisper', `
    const fs = require('node:fs')
    const model = process.argv[process.argv.indexOf('--model') + 1]
    if (model !== ${JSON.stringify(model)} || fs.readFileSync(process.argv[2]).toString('ascii', 0, 4) !== 'RIFF') process.exit(1)
    fs.writeFileSync('narration.json', JSON.stringify({segments: [
      { start: 0.123, text: ' Fix the button. ' }, { start: 0.7, text: ' ' }
    ]}))
  `)
  assert.equal(transcriptionAvailable(), true)
  assert.deepEqual(await transcribe(video), [{ atMs: 123, text: 'Fix the button.' }])
  const silent = join(dir, 'silent.mp4')
  await ffmpeg('-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000:d=1', '-c:a', 'aac', silent)
  assert.deepEqual(await transcribe(silent), [])
  writeNodeStub(dir, 'whisper', 'process.exit(0)')
  await assert.rejects(transcribe(video), /Local transcription failed/)

  const marker = join(dir, 'ready')
  writeNodeStub(dir, 'whisper', `
    const fs = require('node:fs')
    const marker = ${JSON.stringify(marker)}
    fs.writeFileSync(marker + '.tmp', process.cwd())
    fs.renameSync(marker + '.tmp', marker)
    setInterval(() => {}, 10000)
  `)
  const controller = new AbortController()
  const timeout = AbortSignal.timeout(10_000)
  const stopped = transcribe(video, controller.signal).catch(error => error)
  try {
    while (!existsSync(marker)) await delay(15, undefined, { signal: timeout })
  } finally {
    controller.abort()
    assert.equal((await stopped).name, 'AbortError')
  }
  assert.equal(existsSync(await readFile(marker, 'utf8')), false)
})

test('OpenAI cloud transcription fallback sends bounded audio, redacts key, skips silence and respects off', async t => {
  const dir = await scratch(t)
  const video = await source(dir)
  const silent = join(dir, 'silent.mp4')
  await ffmpeg('-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000:d=1', '-c:a', 'aac', silent)
  setEnv(t, 'REPRO_WHISPER_BIN', join(dir, 'missing-whisper'))
  setEnv(t, 'REPRO_WHISPER_MODEL', join(dir, 'missing.pt'))

  const secret = 'sk-test-secret-value'
  const status = transcriptionStatus({ openAiKey: secret, openAiTranscription: true })
  assert.deepEqual(status, {
    available: true,
    engine: 'openai',
    whisperCli: false,
    whisperModel: false,
    downloadingModel: false,
    openAiTranscription: true,
  })

  let calls = 0
  const mockFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    calls++
    assert.equal(String(input), 'https://api.openai.com/v1/audio/transcriptions')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + secret)
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.body instanceof FormData)
    assert.equal(init.body.get('model'), 'whisper-1')
    return Response.json({
      segments: [{ start: 0.42, text: ` Cart stays at $32 ${secret} ` }],
    })
  }) as typeof fetch

  assert.deepEqual(await transcribe(silent, undefined, { openAiKey: secret, openAiTranscription: true, request: mockFetch }), [])
  assert.equal(calls, 0)

  const lines = await transcribe(video, undefined, { openAiKey: secret, openAiTranscription: true, request: mockFetch })
  assert.equal(calls, 1)
  assert.deepEqual(lines, [{ atMs: 420, text: 'Cart stays at $32 [redacted]' }])

  setEnv(t, 'REPRO_WHISPER_MODEL', 'off')
  assert.equal(transcriptionStatus({ openAiKey: secret, openAiTranscription: true }).available, false)
  await assert.rejects(transcribe(video, undefined, { openAiKey: secret, openAiTranscription: true, request: mockFetch }), /local model/)
})
