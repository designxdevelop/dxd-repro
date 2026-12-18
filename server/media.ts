import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}

async function inspect(file: string, signal?: AbortSignal, source: Recording['source'] = 'upload') {
  const data = await mediaTool('ffprobe', [
    '-show_entries', [
      'format=duration,start_time', 'format_tags=major_brand',
      'stream=index,codec_type,codec_name,profile,pix_fmt,width,height,channels,start_time,duration,avg_frame_rate,r_frame_rate',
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
  const delayed = source === 'screen' && Number(audio?.start_time) > Number(format.start_time ?? 0)
  return { video, audio, secondary, delayed, width: video.width, height: video.height, durationMs: Math.round(seconds * 1000) }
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

export async function prepareVideo(
  inputPath: string, directory: string, signal?: AbortSignal, source: Recording['source'] = 'upload',
) {
  signal?.throwIfAborted()
  const file = await lstat(inputPath)
  if (!file.isFile() || file.size < 1 || file.size > MAX_BYTES) throw new Error(invalidVideo)
  const input = await inspect(inputPath, signal, source)
  const { video, width, height } = input
  // Normalize rotation and non-web pixel formats while keeping compatible tracks lossless.
  // The self-contained Apple silicon build uses the system encoder. Source and
  // standalone web installs continue to use the system FFmpeg with libx264.
  const ffmpegPath = findExecutable('ffmpeg')
  const nativeEncoder = process.platform === 'darwin'
    && process.execPath.endsWith('/Contents/Helpers/node')
    && ffmpegPath === join(dirname(process.execPath), 'ffmpeg')
  const encode = nativeEncoder
    ? ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-q:v', '72', '-profile:v', 'high']
    : await h264EncodeArgs(ffmpegPath)
  const copyVideo = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p'
    && ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(video.profile ?? '')
    && !video.side_data_list?.some(item => item.rotation)
    && Math.max(width, height) <= 4096

  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(resolve(directory), '.prepare-'))
  const output = join(staging, 'video.mp4')
  const poster = join(staging, 'poster.jpg')
  try {
    await mediaTool('ffmpeg', [
      '-i', resolve(inputPath), '-map', `0:${video.index}`, ...audioOptions(input),
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      ...(copyVideo ? ['-c:v', 'copy'] : [
        ...encode,
        '-vf', fit(2560), '-pix_fmt', 'yuv420p', '-fps_mode', 'vfr', '-enc_time_base:v', '1/60',
      ]),
      '-tag:v', 'avc1',
      // Encode one second beyond the limit so a stream without duration is
      // rejected by the second probe instead of silently truncating its feedback.
      '-t', String(MAX_DURATION_MS / 1000 + 1), '-fs', String(maxVideoBytes),
      '-movflags', '+faststart', output,
    ], 'Could not convert this recording. Try exporting it as an H.264 MP4.', signal, 30 * 60_000)
    if ((await lstat(output)).size >= maxVideoBytes) throw new Error('The converted recording is too large.')
    const result = await inspect(output, signal)
    if (result.durationMs < 1) throw new Error(invalidVideo)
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
