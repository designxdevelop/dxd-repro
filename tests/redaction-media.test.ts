import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { getAudio, getFrame, h264EncodeArgs, renderRedaction } from '../server/media.ts'
import { MAX_MASKS, MAX_MUTES, redactionError, type Redaction } from '../shared/redaction.ts'
import { cleanup } from './helpers.ts'

const run = promisify(execFile)
const ffmpeg = (...args: string[]) => run('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', ...args], {
  timeout: 15_000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer',
})

async function fixture(t: TestContext, input: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'repro edit-'))
  cleanup(t, () => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const source = join(dir, 'video.mp4')
  await ffmpeg(...input, ...await h264EncodeArgs(undefined, { fast: true }), '-pix_fmt', 'yuv420p',
    '-metadata', 'title=private-source-name', '-metadata:s:v:0', 'handler_name=private-screen-name', source)
  return { dir, source, output: join(dir, 'edited') }
}

async function pixels(file: string) {
  return (await ffmpeg('-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough',
    '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1')).stdout
}

function at(data: Buffer, frame: number, x: number, y: number) {
  return data[frame * 160 * 96 + y * 160 + x]
}

test('privacy edits accept only bounded rectangles and original-timeline millisecond ranges', () => {
  const range = { startMs: 0, endMs: 1000 }
  const mask = { ...range, x: 0, y: .3, width: 1, height: .7 }
  const edits = { ...range, masks: [mask], mutes: [range] }
  const check = (value: unknown) => redactionError(value, { durationMs: 1000, hasAudio: true })
  assert.equal(check(edits), null)
  assert.equal(check({ ...edits, startMs: 100, endMs: 850 }), null)
  assert.ok(redactionError(edits, { durationMs: 1000, hasAudio: false }))
  for (const invalid of [
    null, {}, { ...edits, raw: true }, { ...edits, masks: [], mutes: [] },
    { ...edits, startMs: -1 }, { ...edits, endMs: 1001 }, { ...edits, startMs: 1000 },
    { ...edits, masks: Array(MAX_MASKS + 1).fill(mask) }, { ...edits, mutes: Array(MAX_MUTES + 1).fill(range) },
    ...[null, { ...range, startMs: .1 }, { ...range, startMs: -1 }, { ...range, endMs: Infinity },
      { ...range, endMs: 1001 }, { ...range, endMs: 0 }, { ...range, startMs: '1' }].map(mute => ({ ...edits, mutes: [mute] })),
    ...[{ x: '0' }, { width: NaN }, { height: Infinity }, { height: .701 }, { width: 0 }, { x: .01 },
      { y: -.1 }, { endMs: 0 }, { startMs: 10, endMs: 9 }, { extra: 1 }].map(patch => ({ ...edits, masks: [{ ...mask, ...patch }] })),
  ]) assert.ok(check(invalid), JSON.stringify(invalid))
})

test('a variable-rate screen recording finishes with a protected final frame on FFmpeg 7', async t => {
  // Match the Linux capture timeline. Infinite tpad before fps on 7.1 can
  // stall after processing the input, even when trim limits the frame count.
  const { source, output } = await fixture(t, [
    '-f', 'lavfi', '-i', 'color=white:s=160x96:r=60:d=6.783',
    '-itsoffset', '0.07933', '-f', 'lavfi', '-i', 'sine=frequency=680:sample_rate=48000:duration=5.44142',
    '-vf', "select='eq(n,0)+eq(n,1)+between(n,49,181)+between(n,340,406)'",
    '-fps_mode', 'vfr', '-bf', '0', '-c:a', 'aac',
  ])
  const result = await renderRedaction(source, output, {
    startMs: 0, endMs: 6783, mutes: [],
    masks: [{ startMs: 6221, endMs: 6783, x: .25, y: .25, width: .5, height: .5 }],
  }, AbortSignal.timeout(12_000))
  assert.equal(result.durationMs, 6800)
  assert.equal(result.hasAudio, true)
  const frames = await pixels(join(output, 'video.mp4'))
  assert.equal(frames.length, 160 * 96 * 204)
  assert.ok(at(frames, 185, 80, 48) > 220)
  for (let n = 186; n < 204; n++) {
    assert.ok(at(frames, n, 80, 48) < 32)
    assert.ok(at(frames, n, 10, 48) > 220)
  }
})

test('mask boundaries inside a held VFR picture survive trimming, encoding, posters and frame reads', async t => {
  // The white frame at 500 ms is held until 2500 ms. No input frame starts
  // anywhere within the chosen trim, even though the masks change five times.
  const { dir, source, output } = await fixture(t, [
    '-f', 'lavfi', '-i', 'color=black:s=160x96:r=4:d=3',
    '-vf', "drawbox=0:0:iw:ih:white:t=fill:enable='eq(n,2)',select='eq(n,0)+eq(n,2)+gte(n,10)'",
    '-fps_mode', 'vfr',
  ])
  const original = await readFile(source)
  const first = { startMs: 400, endMs: 1046, x: .31, y: .32, width: .21, height: .28 }
  const second = { startMs: 1277, endMs: 1797, x: .75, y: 0, width: .25, height: .25 }
  const tail = { ...first, startMs: 2406, endMs: 2700 }
  const result = await renderRedaction(source, output, {
    startMs: 825, endMs: 2407, masks: [first, second, tail], mutes: [],
  })
  assert.deepEqual(result, { width: 160, height: 96, durationMs: 1600, hasAudio: false })
  assert.deepEqual(await readFile(source), original)
  assert.deepEqual((await readdir(output)).sort(), ['poster.jpg', 'video.mp4'])
  const movie = join(output, 'video.mp4')
  const frames = await pixels(movie)
  assert.equal(frames.length, 160 * 96 * 48)
  for (let n = 0; n < 48; n++) {
    const dark = (x: number, y: number) => at(frames, n, x, y) < 32
    // Outward rounding protects pixels intersected by fractional edges.
    for (const [x, y] of [[49, 30], [83, 57], [70, 45]]) {
      assert.equal(dark(x, y), n <= 6 || n === 47, 'first region at frame ' + n)
    }
    assert.equal(dark(159, 0), n >= 13 && n <= 29, 'second region at frame ' + n)
    assert.ok(at(frames, n, 16, 74) > 220, 'trim selected the wrong source picture')
  }
  const poster = await pixels(join(output, 'poster.jpg'))
  assert.ok(at(poster, 0, 70, 45) < 32)
  assert.ok(at(poster, 0, 16, 74) > 220)
  const frame = join(dir, 'sample.jpg')
  await writeFile(frame, await getFrame(movie, 600))
  assert.ok(at(await pixels(frame), 0, 140, 10) < 32)
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', movie])
  assert.doesNotMatch(stdout, /private-source-name|private-screen-name/)
  assert.deepEqual(JSON.parse(stdout).streams.map((stream: { codec_name: string }) => stream.codec_name), ['h264'])
})

function peak(wav: Buffer, start: number, end: number) {
  assert.ok(wav.length >= 44 + 32 * end)
  let level = 0
  for (let i = start * 16; i < end * 16; i++) level = Math.max(level, Math.abs(wav.readInt16LE(44 + i * 2)))
  return level
}

test('a protected picture never extends into audio-only time before or after the video track', async t => {
  const { dir, source, output } = await fixture(t, [
    '-itsoffset', '0.7', '-f', 'lavfi', '-i', 'color=white:s=160x96:r=10:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=643:duration=4',
    '-fps_mode:v', 'vfr', '-c:a', 'aac',
  ])
  const edits = { startMs: 200, endMs: 4000, mutes: [],
    masks: [{ startMs: 700, endMs: 3700, x: 0, y: 0, width: 1, height: 1 }] }
  const result = await renderRedaction(source, output, edits)
  assert.equal(result.hasAudio, true)
  const frames = await pixels(join(output, 'video.mp4'))
  assert.equal(frames.length, 160 * 96 * 114)
  assert.ok(frames.every(level => level < 32))
  for (const [startMs, endMs] of [[100, 500], [3800, 4000]]) {
    const target = join(dir, String(startMs))
    const segment = await renderRedaction(source, target, { ...edits, startMs, endMs, masks: [] })
    assert.equal(segment.durationMs, endMs - startMs)
    assert.ok((await pixels(join(target, 'video.mp4'))).every(level => level < 32))
  }
})

test('edited audio preserves delayed speech, mutes whole selected intervals and never copies alternate tracks', async t => {
  const { dir, source, output } = await fixture(t, [
    '-f', 'lavfi', '-i', 'color=blue:s=160x96:r=5:d=4',
    '-itsoffset', '0.7', '-f', 'lavfi', '-i', 'sine=frequency=643:sample_rate=48000:duration=2.5',
    '-f', 'lavfi', '-i', 'sine=frequency=1200:duration=4',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:a', 'aac', '-ac:a:0', '2',
  ])
  const edits: Redaction = { startMs: 250, endMs: 3500, masks: [], mutes: [
    { startMs: 1077, endMs: 1487 }, { startMs: 1951, endMs: 2168 }, { startMs: 2150, endMs: 2309 },
  ] }
  const result = await renderRedaction(source, output, edits)
  assert.equal(result.hasAudio, true)
  const movie = join(output, 'video.mp4')
  const wav = await getAudio(movie, 0, 3200)
  for (const [start, end] of [[0, 360], [827, 1237], [1701, 2059], [3100, 3190]]) {
    assert.ok(peak(wav, start, end) < 4, 'unexpected audio at ' + start)
  }
  for (const [start, end] of [[550, 700], [1400, 1500], [2300, 2500]]) {
    assert.ok(peak(wav, start, end) > 500, 'missing audio at ' + start)
  }
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,channels', '-of', 'json', movie])
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_type: 'video' }, { codec_type: 'audio', channels: 2 }])

  const silent = join(dir, 'silent')
  const all = await renderRedaction(source, silent, { ...edits,
    mutes: [{ startMs: 1933, endMs: 3800 }, { startMs: 200, endMs: 1933 }],
  })
  assert.equal(all.hasAudio, false)
  await assert.rejects(getAudio(join(silent, 'video.mp4'), 0, 300), /no playable audio/i)
})

test('a dropped audio packet cannot shift a private sound out of a timed mute', async t => {
  // Leave an 85 ms timestamp gap before the only audible part of the clip.
  // Decoding as a continuous sample stream would expose its first 30 ms.
  const { source, output } = await fixture(t, [
    '-f', 'lavfi', '-i', 'color=blue:s=160x96:r=10:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=813:sample_rate=48000:duration=3',
    '-af', "volume=0:enable='lt(t,1.2)+gt(t,1.48)',aselect='not(between(t,0.49,0.56))'", '-c:a', 'aac',
  ])
  assert.ok(peak(await getAudio(source, 0, 2000), 1000, 1500) > 500)
  await renderRedaction(source, output, {
    startMs: 0, endMs: 3000, masks: [], mutes: [{ startMs: 1200, endMs: 1501 }],
  })
  assert.ok(peak(await getAudio(join(output, 'video.mp4'), 0, 3000), 0, 2950) < 4)
})

test('invalid, aborted and conflicting edits leave prior media alone', async t => {
  const { dir, source, output } = await fixture(t, ['-f', 'lavfi', '-i', 'color=red:s=160x96:r=5:d=1'])
  const edits = { startMs: 100, endMs: 250, masks: [], mutes: [] }
  const original = await readFile(source)
  await assert.rejects(renderRedaction(source, output, edits, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(renderRedaction(source, output, { ...edits, endMs: 1001 }), RangeError)
  await assert.rejects(renderRedaction(source, dir, edits), /new destination/)
  await mkdir(output)
  await writeFile(join(output, 'video.mp4'), 'previous')
  await assert.rejects(renderRedaction(source, output, edits), /new destination/)
  assert.equal(await readFile(join(output, 'video.mp4'), 'utf8'), 'previous')
  assert.deepEqual(await readFile(source), original)
})
