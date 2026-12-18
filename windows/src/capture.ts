import type { Marker, OfflineTake } from './types.ts'

export interface ActiveCapture {
  stop: (discard?: boolean) => Promise<void>
  mark: (text: string) => Marker | null
  elapsedSec: () => number
  markers: () => Marker[]
}

function chooseMimeType(): { mimeType: string; ext: 'mp4' | 'webm' } {
  const candidates: Array<{ mimeType: string; ext: 'mp4' | 'webm' }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ]
  for (const item of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(item.mimeType)) return item
  }
  return { mimeType: '', ext: 'webm' }
}

function chooseAudioMimeType(): string {
  for (const mime of ['audio/webm;codecs=opus', 'audio/webm']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) return mime
  }
  return ''
}

export async function startScreenCapture(options: {
  sourceId: string
  microphone: boolean
  systemAudio: boolean
  onTelemetry: (sec: number, markers: Marker[]) => void
  onTrackEnded: () => void
}): Promise<ActiveCapture> {
  const desktop = window.reproDesktop
  const { mimeType, ext } = chooseMimeType()
  const take: OfflineTake = await desktop.beginScreenTake({ sourceId: options.sourceId, ext })

  let displayStream: MediaStream | undefined
  let micStream: MediaStream | undefined
  let audioCtx: AudioContext | undefined
  let recorder: MediaRecorder | undefined
  let timer: number | undefined
  let queue: Promise<void> = Promise.resolve()

  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: options.systemAudio,
    })

    if (options.microphone) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      } catch {
        // Continue capture without mic if the microphone is unavailable or denied.
      }
    }

    const streams = [displayStream, ...(micStream ? [micStream] : [])]
    const audioTracks: MediaStreamTrack[] = []
    const sysAudioTracks = displayStream.getAudioTracks()
    const micAudioTracks = micStream?.getAudioTracks() ?? []

    let mixedTrack: MediaStreamTrack | undefined
    if (sysAudioTracks.length && micAudioTracks.length) {
      audioCtx = new AudioContext({ sampleRate: 48_000 })
      const dest = audioCtx.createMediaStreamDestination()
      audioCtx.createMediaStreamSource(new MediaStream(sysAudioTracks)).connect(dest)
      audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest)
      mixedTrack = dest.stream.getAudioTracks()[0]
    } else if (micAudioTracks.length) {
      mixedTrack = micAudioTracks[0]
    } else if (sysAudioTracks.length) {
      mixedTrack = sysAudioTracks[0]
    }
    if (mixedTrack) audioTracks.push(mixedTrack)

    const composed = new MediaStream([...displayStream.getVideoTracks(), ...audioTracks])
    const startMs = Date.now()
    const markers: Marker[] = []
    let stopped = false

    const enqueue = (blob: Blob) => {
      if (!blob.size) return
      queue = queue.then(async () => {
        await desktop.writeChunk(take.id, await blob.arrayBuffer())
      })
    }

    recorder = mimeType ? new MediaRecorder(composed, { mimeType, videoBitsPerSecond: 4_500_000 }) : new MediaRecorder(composed)
    recorder.ondataavailable = event => enqueue(event.data)
    const videoTrack = displayStream.getVideoTracks()[0]
    videoTrack?.addEventListener('ended', () => {
      if (!stopped) options.onTrackEnded()
    }, { once: true })

    recorder.start(500)
    timer = window.setInterval(() => {
      options.onTelemetry(Math.floor((Date.now() - startMs) / 1000), markers)
    }, 250)

    const cleanup = async () => {
      if (timer !== undefined) window.clearInterval(timer)
      for (const s of streams) {
        for (const t of s.getTracks()) t.stop()
      }
      if (audioCtx) await audioCtx.close().catch(() => {})
    }

    return {
      elapsedSec: () => Math.floor((Date.now() - startMs) / 1000),
      markers: () => markers.slice(),
      mark(text: string) {
        if (stopped || markers.length >= 100) return null
        const entry = { atMs: Math.max(0, Date.now() - startMs), text: text.trim().slice(0, 500) }
        markers.push(entry)
        options.onTelemetry(Math.floor((Date.now() - startMs) / 1000), markers)
        return entry
      },
      async stop(discard = false) {
        if (stopped) return
        stopped = true
        if (recorder && recorder.state !== 'inactive') {
          await new Promise<void>(resolveStop => {
            recorder!.addEventListener('stop', () => resolveStop(), { once: true })
            recorder!.stop()
          })
        }
        await cleanup()
        await queue.catch(() => {})
        await desktop.finishScreenTake({
          id: take.id,
          markers,
          durationMs: Date.now() - startMs,
          discard,
        })
      },
    }
  } catch (error) {
    if (timer !== undefined) window.clearInterval(timer)
    displayStream?.getTracks().forEach(t => t.stop())
    micStream?.getTracks().forEach(t => t.stop())
    if (audioCtx) await audioCtx.close().catch(() => {})
    await desktop.finishScreenTake({ id: take.id, markers: [], durationMs: 0, discard: true }).catch(() => {})
    throw error
  }
}

export async function startAndroidCapture(options: {
  microphone: boolean
  onTelemetry: (sec: number, markers: Marker[]) => void
}): Promise<ActiveCapture> {
  const desktop = window.reproDesktop
  let micStream: MediaStream | undefined
  if (options.microphone) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      micStream = undefined
    }
  }

  const take = await desktop.beginAndroidTake(Boolean(micStream))
  const startMs = Date.now()
  const markers: Marker[] = []
  let stopped = false
  let queue: Promise<void> = Promise.resolve()
  let recorder: MediaRecorder | undefined

  if (micStream) {
    const audioMime = chooseAudioMimeType()
    recorder = audioMime ? new MediaRecorder(micStream, { mimeType: audioMime }) : new MediaRecorder(micStream)
    recorder.ondataavailable = event => {
      if (!event.data.size) return
      queue = queue.then(async () => {
        await desktop.writeMicChunk(take.id, await event.data.arrayBuffer())
      })
    }
    recorder.start(500)
  }

  const timer = window.setInterval(() => {
    options.onTelemetry(Math.floor((Date.now() - startMs) / 1000), markers)
  }, 250)

  return {
    elapsedSec: () => Math.floor((Date.now() - startMs) / 1000),
    markers: () => markers.slice(),
    mark(text: string) {
      if (stopped || markers.length >= 100) return null
      const entry = { atMs: Math.max(0, Date.now() - startMs), text: text.trim().slice(0, 500) }
      markers.push(entry)
      options.onTelemetry(Math.floor((Date.now() - startMs) / 1000), markers)
      return entry
    },
    async stop(discard = false) {
      if (stopped) return
      stopped = true
      window.clearInterval(timer)
      if (recorder && recorder.state !== 'inactive') {
        await new Promise<void>(resolveStop => {
          recorder!.addEventListener('stop', () => resolveStop(), { once: true })
          recorder!.stop()
        })
      }
      micStream?.getTracks().forEach(t => t.stop())
      await queue.catch(() => {})
      await desktop.finishAndroidTake({
        id: take.id,
        markers,
        durationMs: Date.now() - startMs,
        discard,
      })
    },
  }
}
