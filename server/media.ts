import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { redactionError, type Redaction, type TimeRange } from '../shared/redaction.ts'
import { MAX_BYTES, MAX_DURATION_MS, type Recording } from '../shared/types.ts'
import { execCommand, findExecutable } from './exec.ts'

export { findExecutable }

const maxPixels = 16_777_216
const maxVideoBytes = 2 * MAX_BYTES
const invalidVideo = 'Use a playable WebM, MP4 or MOV file with a video track.'
const encoderCache = new Map<string, Set<string>>()

function mediaEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path ?? '' }
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return env
}

export function parseVideoEncoders(stdout: string): Set<string> {
  const detected = new Set<string>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*V[A-Z.]{5}\s+(\S+)/)
    if (match) detected.add(match[1])
  }
  return detected
}

export async function h264EncodeArgs(binary?: string, { fast = false } = {}): Promise<string[]> {
  const tool = binary ?? findExecutable('ffmpeg')
  let encoders = tool ? encoderCache.get(tool) : undefined
  if (tool && !encoders) {
    try {
      const { stdout } = await execCommand(tool, ['-hide_banner', '-encoders'], {
        encoding: 'utf8', timeout: 10_000, env: mediaEnv(),
      })
      const detected = parseVideoEncoders(String(stdout))
      if (detected.size) {
        encoderCache.set(tool, detected)
        encoders = detected
      }
    } catch {
      encoders = undefined
    }
  }
  if (!encoders || encoders.has('libx264')) {
    return ['-c:v', 'libx264', '-threads:v', fast ? '1' : '3', '-preset', fast ? 'ultrafast' : 'veryfast', ...(!fast ? ['-crf', '19'] : [])]
  }
  if (encoders.has('libopenh264')) {
    return ['-c:v', 'libopenh264', '-threads:v', fast ? '1' : '3', '-b:v', '4M']
  }
  if (encoders.has('h264_mf')) {
    return ['-c:v', 'h264_mf', '-b:v', '4M']
  }
  return ['-c:v', 'libx264', '-threads:v', fast ? '1' : '3', '-preset', fast ? 'ultrafast' : 'veryfast', ...(!fast ? ['-crf', '19'] : [])]
}

export function mediaAvailable(): boolean {
  return Boolean(findExecutable('ffmpeg') && findExecutable('ffprobe'))
}

// Only parse local files with these two container demuxers. In particular, never
// resolve playlists or nested network protocols from an uploaded file.
const inputLimits = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,matroska,webm',
  '-max_alloc', '268435456', '-max_pixels', String(maxPixels),
  '-threads', '2', '-max_streams', '16',
  '-probesize', '10000000', '-analyzeduration', '5000000',
]

async function mediaProcess(
  command: 'ffprobe' | 'ffmpeg', args: string[], message: string,
  signal?: AbortSignal, timeout = 30_000,
) {
  signal?.throwIfAborted()
  const binary = findExecutable(command)
  if (!binary) throw new Error('Install FFmpeg and FFprobe on the server to process recordings.')
  const options = command === 'ffmpeg'
    ? ['-nostdin', '-xerror', '-filter_threads', '2', '-abort_on', 'empty_output+empty_output_stream']
    : []
  try {
    const result = await execCommand(binary, ['-hide_banner', '-v', 'error', ...options, ...inputLimits, ...args], {
      signal, timeout, killSignal: 'SIGKILL', encoding: 'buffer',
      maxBuffer: 8 * 1024 * 1024,
      // Do not inherit FFREPORT, which would copy private metadata into a log.
      env: mediaEnv(),
    })
    return {
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout),
      stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr),
    }
  } catch (error) {
    signal?.throwIfAborted()
    // Never forward raw decoder errors, which can include paths and uploaded data.
    if ((error as { killed?: boolean }).killed) throw new Error('Media processing timed out. Try a shorter clip.')
    throw new Error(message)
  }
}

async function mediaTool(...args: Parameters<typeof mediaProcess>) {
  return (await mediaProcess(...args)).stdout
}

type Stream = {
  index: number
  codec_type: string
  codec_name: string
  profile?: string
  pix_fmt?: string
  width?: number
  height?: number
  channels?: number
  start_time?: string
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  nb_frames?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}

async function inspect(file: string, signal?: AbortSignal, source: Recording['source'] = 'upload') {
  const data = await mediaTool('ffprobe', [
    '-show_entries', [
      'format=duration,start_time', 'format_tags=major_brand',
      'stream=index,codec_type,codec_name,profile,pix_fmt,width,height,channels,start_time,duration,avg_frame_rate,r_frame_rate,nb_frames',
      'stream_side_data=rotation', 'stream_disposition=attached_pic',
    ].join(':'),
    '-of', 'json', resolve(file),
  ], invalidVideo, signal)
  const { streams, format } = JSON.parse(data.toString('utf8')) as {
    streams: Stream[]
    format: { duration?: string; start_time?: string; tags?: { major_brand?: string } }
  }
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  // A capture may separate microphone and computer audio. Extra tracks on an
  // imported movie may instead be commentary or an alternate language.
  const [audio, secondary] = streams.filter(stream => stream.codec_type === 'audio').slice(0, source === 'screen' ? 2 : 1)
  if (!video || !video.width || !video.height || /^(avif|avis|heic|heix|mif1|msf1)$/i.test(format.tags?.major_brand ?? '')) {
    throw new Error(invalidVideo)
  }
  if (video.width * video.height > maxPixels || Math.max(video.width, video.height) > 8192) {
    throw new Error('This video is too large. Export it at 4K or lower.')
  }
  // WebM from MediaRecorder frequently has no duration until it has been muxed.
  const seconds = Math.max(...[format.duration, video.duration, audio?.duration, secondary?.duration].map(d => Number(d) || 0))
  if (seconds * 1000 > MAX_DURATION_MS) throw new Error('Recordings must be 30 minutes or shorter.')
  const start = Number(format.start_time) || 0
  const delayed = source === 'screen' && Number(audio?.start_time) > start
  const videoStartMs = Math.max(0, Math.round((Number(video.start_time) - start) * 1e6) / 1000 || 0)
  const videoEndMs = videoStartMs + (Number(video.duration) || seconds) * 1000
  return { video, audio, secondary, delayed, videoStartMs, videoEndMs,
    width: video.width, height: video.height, durationMs: Math.round(seconds * 1000) }
}

const fit = (size: number) =>
  `scale=w='min(${size},iw)':h='min(${size},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`

function audioOptions({ audio, secondary, delayed }: Awaited<ReturnType<typeof inspect>>): string[] {
  if (!audio) return ['-an']
  const map = ['-map', `0:${audio.index}`]
  const compatible = audio.codec_name === 'aac' && audio.profile === 'LC' && (audio.channels ?? 0) <= 2
  if (!secondary && !delayed && compatible) return [...map, '-c:a', 'copy']

  const mono = audio.channels === 1 && (!secondary || secondary.channels === 1)
  const encode = ['-c:a', 'aac', '-threads:a', '1', '-b:a', '128k', '-ar', '48000', '-ac', mono ? '1' : '2']
  // amix combines samples, not timestamps. Pad each track from the common
  // video timeline before mixing, including when the first track starts later.
  const align = 'aresample=48000:async=1:first_pts=0'
  if (!secondary) return [...map, ...(delayed ? ['-af', align] : []), ...encode]
  const filter = `${align},aformat=sample_fmts=fltp:channel_layouts=${mono ? 'mono' : 'stereo'}`
  const graph = [
    `[0:${audio.index}]${filter}[a]`, `[0:${secondary.index}]${filter}[b]`,
    '[a][b]amix=inputs=2:duration=longest:normalize=1[mix]',
  ].join(';')
  return ['-filter_complex_threads', '2', '-filter_complex', graph, '-map', '[mix]', ...encode]
}

async function videoEncoder() {
  // The self-contained Apple silicon build uses the system encoder. Source and
  // standalone web installs continue to use the system FFmpeg with libx264.
  const ffmpegPath = findExecutable('ffmpeg')
  const nativeEncoder = process.platform === 'darwin'
    && process.execPath.endsWith('/Contents/Helpers/node')
    && ffmpegPath === join(dirname(process.execPath), 'ffmpeg')
  return nativeEncoder
    ? ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-q:v', '72', '-profile:v', 'high']
    : h264EncodeArgs(ffmpegPath)
}

export async function prepareVideo(
  inputPath: string, directory: string, signal?: AbortSignal, source: Recording['source'] = 'upload',
) {
  signal?.throwIfAborted()
  const file = await lstat(inputPath)
  if (!file.isFile() || file.size < 1 || file.size > MAX_BYTES) throw new Error(invalidVideo)
  const input = await inspect(inputPath, signal, source)
  const { video, width, height } = input
  // Normalize rotation and non-web pixel formats while keeping compatible tracks lossless.
  const copyVideo = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p'
    && ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(video.profile ?? '')
    && !video.side_data_list?.some(item => item.rotation)
    && Math.max(width, height) <= 4096

  return writeVideo(directory, [
    '-i', resolve(inputPath), '-map', `0:${video.index}`, ...audioOptions(input),
    ...(copyVideo ? ['-c:v', 'copy'] : [
      ...await videoEncoder(),
      '-vf', fit(2560), '-pix_fmt', 'yuv420p', '-fps_mode', 'vfr', '-enc_time_base:v', '1/60',
    ]),
  ], signal)
}

const editFps = 30
const editFrames = (ms: number) => Math.ceil(ms * editFps / 1000)

function overlaps(edit: TimeRange, kept: TimeRange) {
  return edit.startMs < kept.endMs && edit.endMs > kept.startMs
}

function maskedVideo(input: Awaited<ReturnType<typeof inspect>>, edits: Redaction) {
  const { startMs, endMs, masks } = edits
  const { width, height, videoStartMs, videoEndMs } = input
  const frames = editFrames(endMs - startMs)
  const audioOnly = endMs <= videoStartMs || startMs >= videoEndMs
  const tail = editFrames(Math.max(0, endMs - Math.max(videoEndMs, startMs)))
  const filters = [
    // A VFR screen frame can span a mask boundary or an entire trim. Sample
    // the frame already visible at each tick, never a future frame.
    'settb=1/1000000', audioOnly ? 'trim=end_frame=1' : `trim=end_pts=${endMs * 1000}`,
    audioOnly ? 'setpts=PTS-STARTPTS' : `setpts='max(0,PTS-${startMs * 1000})'`,
    `fps=${editFps}:start_time=0:round=up`,
    // FFmpeg 7 can keep requesting infinite tpad frames after trim ends.
    // Only pad audio-only gaps and two ticks of rounding at the output rate.
    `tpad=stop_mode=clone:stop=${(audioOnly ? frames : tail) + 2}`, `trim=end_frame=${frames}`,
    'sidedata=mode=delete', 'format=yuv420p',
  ]
  // fps and tpad repeat the first and last picture to fill audio-only gaps.
  // Those copies would otherwise expose a picture outside its timed masks.
  if (videoStartMs > startMs || videoEndMs < endMs) {
    const from = editFrames(videoStartMs - startMs)
    const until = editFrames(videoEndMs - startMs)
    filters.push(`drawbox=0:0:iw:ih:black:t=fill:enable='lt(n,${from})+gte(n,${until})'`)
  }
  for (const mask of masks) {
    if (!overlaps(mask, edits)) continue
    // Round outward to chroma boundaries before scaling the picture. Cover
    // every output frame whose display time intersects the selected interval.
    const x = 2 * Math.floor(mask.x * width / 2)
    const y = 2 * Math.floor(mask.y * height / 2)
    const w = 2 * Math.ceil((mask.x + mask.width) * width / 2) - x
    const h = 2 * Math.ceil((mask.y + mask.height) * height / 2) - y
    const first = Math.floor((mask.startMs - startMs) * editFps / 1000)
    const last = editFrames(mask.endMs - startMs) - 1
    filters.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=black:t=fill:enable='between(n,${first},${last})'`)
  }
  return [...filters, fit(2560)].join(',')
}

function mutedAudio(audio: Stream | undefined, edits: Redaction) {
  if (!audio) return
  const { startMs, endMs, mutes } = edits
  // Use fixed 10 ms blocks with a 50 ms margin on each side to cover AAC
  // overlap. A fully muted interval removes the audio track altogether.
  const blocks = mutes.filter(m => overlaps(m, edits)).map(m => ({
    from: Math.floor((m.startMs - startMs) / 10) - 5,
    to: Math.ceil((m.endMs - startMs) / 10) + 5,
  })).sort((a, b) => a.from - b.from)
  let covered = 0
  for (const { from, to } of blocks) {
    if (from > covered) break
    covered = Math.max(covered, to)
  }
  if (covered * 10 >= endMs - startMs) return
  // Align narration to the original video before sample-accurate trimming.
  // FFmpeg normally ignores gaps under 100 ms. A skipped packet could then
  // shift speech outside its mute. Correct timestamp gaps down to 1 ms.
  const filters = [
    'aresample=48000:async=1:first_pts=0:min_hard_comp=0.001:min_comp=0.001', `apad=whole_len=${endMs * 48}`,
    `atrim=start_sample=${startMs * 48}:end_sample=${endMs * 48}`, 'asetpts=N/SR/TB', 'asidedata=mode=delete',
  ]
  if (blocks.length) {
    const enabled = blocks.map(({ from, to }) => `between(n,${from},${to - 1})`).join('+')
    filters.push('asetnsamples=n=480:p=0', `volume=0:enable='${enabled}'`)
  }
  return ['-map', `0:${audio.index}`, '-af', filters.join(','), '-c:a', 'aac', '-threads:a', '1', '-b:a', '128k']
}

// The source is the workspace's normalized MP4. Always encode a distinct
// copy. Never copy packets, extra tracks, metadata, posters or transcripts.
export async function renderRedaction(inputPath: string, directory: string, edits: Redaction, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const file = await lstat(inputPath)
  if (!file.isFile() || file.size < 1 || file.size > maxVideoBytes) throw new Error(invalidVideo)
  const input = await inspect(inputPath, signal)
  const error = redactionError(edits, { durationMs: input.durationMs, hasAudio: !!input.audio })
  if (error) throw new RangeError(error)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory() || (await readdir(directory)).length) {
    throw new Error('Edited recordings need a new destination.')
  }
  const audio = mutedAudio(input.audio, edits)
  return writeVideo(directory, [
    '-i', resolve(inputPath), '-map', `0:${input.video.index}`, ...(audio ?? ['-an']),
    ...await videoEncoder(), '-vf', maskedVideo(input, edits), '-pix_fmt', 'yuv420p',
    '-fps_mode', 'passthrough', '-enc_time_base:v', `1/${editFps}`,
  ], signal, { durationMs: edits.endMs - edits.startMs, hasAudio: Boolean(audio) })
}

async function writeVideo(
  directory: string, args: string[], signal?: AbortSignal, expected?: { durationMs: number; hasAudio: boolean },
) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(resolve(directory), '.prepare-'))
  const output = join(staging, 'video.mp4')
  const poster = join(staging, 'poster.jpg')
  try {
    await mediaTool('ffmpeg', [
      ...args,
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-tag:v', 'avc1',
      // Encode one second beyond the limit so a stream without duration is
      // rejected by the second probe instead of silently truncating its feedback.
      '-t', String(MAX_DURATION_MS / 1000 + 1), '-fs', String(maxVideoBytes),
      '-movflags', '+faststart', output,
    ], expected ? 'Could not render these edits. Check FFmpeg and try again.'
      : 'Could not convert this recording. Try exporting it as an H.264 MP4.', signal, 30 * 60_000)
    if ((await lstat(output)).size >= maxVideoBytes) throw new Error('The converted recording is too large.')
    const result = await inspect(output, signal)
    if (result.durationMs < 1) throw new Error(invalidVideo)
    // A complete audio track can hide a truncated video in the MP4 duration.
    if (expected && (Number(result.video.nb_frames) !== editFrames(expected.durationMs) ||
      Math.abs(result.durationMs - expected.durationMs) > Math.ceil(1000 / editFps) ||
      Boolean(result.audio) !== expected.hasAudio)) throw new Error('The edited recording is incomplete.')
    if (process.platform !== 'win32') await chmod(output, 0o600)
    await writeFile(poster, await jpeg(output, 0, 800, signal), { mode: 0o600 })
    signal?.throwIfAborted()
    await rename(poster, join(directory, 'poster.jpg'))
    await rename(output, join(directory, 'video.mp4'))
    return {
      durationMs: result.durationMs, width: result.width, height: result.height, hasAudio: Boolean(result.audio),
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

function timestamp(atMs: number): string {
  if (!Number.isInteger(atMs) || atMs < 0 || atMs >= MAX_DURATION_MS) throw new RangeError('Invalid timestamp.')
  return String(atMs / 1000)
}

function jpeg(videoPath: string, atMs: number, size: number, signal?: AbortSignal) {
  // Keep earlier frames from the preceding keyframe. Pick the frame visible
  // at the requested moment, even in the middle of a long, static screen.
  return mediaTool('ffmpeg', [
    '-ss', timestamp(atMs), '-noaccurate_seek', '-i', resolve(videoPath), '-map', '0:V:0',
    '-vf', `tpad=stop_mode=clone:stop=-1,fps=1:start_time=0:round=up,${fit(size)}`,
    '-frames:v', '1', '-threads:v', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
  ], 'Could not read a frame at this timestamp.', signal)
}

export async function getFrame(videoPath: string, atMs: number, signal?: AbortSignal): Promise<Buffer> {
  return jpeg(videoPath, atMs, 1600, signal)
}

const wav = ['-map', '0:a:0', '-map_metadata', '-1', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-bitexact', '-f', 'wav']
const noAudio = 'There is no playable audio in this range.'

export async function getAudio(videoPath: string, atMs: number, durationMs: number, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isInteger(durationMs) || durationMs <= 0 || durationMs > 30_000) {
    throw new RangeError('Audio clips must be between 1 ms and 30 seconds.')
  }
  const audio = await mediaTool('ffmpeg', [
    '-ss', timestamp(atMs), '-i', resolve(videoPath), '-t', String(durationMs / 1000),
    ...wav, 'pipe:1',
  ], noAudio, signal)
  return finishWav(audio)
}

function finishWav(audio: Buffer) {
  // FFmpeg can't seek back to fill in the RIFF lengths when writing to a pipe.
  if (audio.length <= 44 || audio.toString('ascii', 36, 40) !== 'data') throw new Error(noAudio)
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.writeUInt32LE(audio.length - 44, 40)
  return audio
}

// Client-side video reads use the already-normalized local MP4. Preserve the
// presentation times of actual source frames, including variable-rate captures.
export async function videoMetadata(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const file = await lstat(path)
  if (!file.isFile() || file.size > maxVideoBytes) throw new Error(invalidVideo)
  const { video, width, height, durationMs, audio } = await inspect(path, signal)
  for (const rate of [video.avg_frame_rate, video.r_frame_rate]) {
    const [n, d] = (rate ?? '').split('/').map(Number)
    if (durationMs > 0 && n / d > 0 && Number.isFinite(n / d)) {
      return { duration_seconds: durationMs / 1000, width, height, source_fps: n / d, has_audio: Boolean(audio) }
    }
  }
  throw new Error(invalidVideo)
}

type Size = { width: number; height: number }
export type FrameRead = {
  start: number; end: number; fps: number; count: number
  crop: Size & { x: number; y: number }
  size: Size
}

export async function readFrames(path: string, read: FrameRead, signal: AbortSignal) {
  const { start, end, fps, count, crop: { x, y, width, height }, size } = read
  if (![start, end, fps].every(Number.isFinite) || ![x, y, width, height, size.width, size.height, count].every(Number.isSafeInteger)) {
    throw new RangeError('Invalid frame request.')
  }
  // Pick the first presentation in each sampling interval without duplicating
  // frames across gaps. framecrc gives us byte lengths and timestamps for the
  // JPEG packets in the other pipe, so no files or guessed timestamps are needed.
  const bin = (time: string) => `floor((${time}-${start})*${fps}+0.0000001)`
  const filters = [
    `trim=start=${start.toFixed(6)}:end=${end.toFixed(6)}`,
    `select='isnan(prev_selected_t)+gt(${bin('t')},${bin('prev_selected_t')})'`,
    `crop=${width}:${height}:${x}:${y}:exact=1`,
    `scale=${size.width}:${size.height}:flags=bicubic`, 'setsar=1',
  ]
  const { stdout, stderr } = await mediaProcess('ffmpeg', [
    '-copyts', '-start_at_zero', '-ss', start.toFixed(6), '-to', end.toFixed(6), '-i', resolve(path),
    '-map', '0:V:0', '-vf', filters.join(','), '-frames:v', String(count), '-threads:v', '1',
    '-c:v', 'mjpeg', '-q:v', '4', '-enc_time_base:v', '1/1000000', '-fps_mode', 'passthrough',
    '-f', 'tee', '[f=image2pipe]pipe:1|[f=framecrc]pipe:2',
  ], 'No readable frames in this interval.', signal)
  const frames: { timestamp: number; image: Buffer }[] = []
  let offset = 0
  const index = stderr.toString('ascii')
  if (!/^#tb 0:\s*1\/1000000\s*$/m.test(index)) throw new Error(invalidVideo)
  for (const line of index.split('\n')) {
    if (!line.startsWith('0,')) continue
    const [, , pts, , bytes] = line.split(',').map(Number)
    const image = stdout.subarray(offset, offset + bytes)
    offset += bytes
    if (image.length !== bytes || image.readUInt16BE() !== 0xffd8) throw new Error(invalidVideo)
    const timestamp = pts / 1_000_000
    if (timestamp >= start && timestamp < end && timestamp > (frames.at(-1)?.timestamp ?? -1)) {
      frames.push({ timestamp, image })
    }
  }
  if (offset !== stdout.length || !frames.length || frames.length > count) throw new Error(invalidVideo)
  return frames
}

export async function readSoundtrack(path: string, start: number, end: number, signal: AbortSignal) {
  const samples = Math.round((end - start) * 16_000)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || samples < 200 || samples > 60 * 16_000) {
    throw new RangeError('Invalid audio request.')
  }
  const audio = await mediaTool('ffmpeg', [
    '-ss', start.toFixed(6), '-i', resolve(path), '-t', String(samples / 16_000),
    '-af', `aresample=16000:async=1:first_pts=0,apad=whole_len=${samples}`, ...wav, 'pipe:1',
  ], noAudio, signal)
  if (audio.length !== 44 + 2 * samples) throw new Error(noAudio)
  return finishWav(audio)
}

// Only hand a bounded, locally decoded, audio-only file to the transcription CLI.
export async function writeNarration(videoPath: string, destination: string, signal?: AbortSignal) {
  await mediaTool('ffmpeg', [
    '-i', resolve(videoPath), '-t', String(MAX_DURATION_MS / 1000),
    ...wav, resolve(destination),
  ], noAudio, signal, 120_000)
}
