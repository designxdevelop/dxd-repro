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

type CaptureHooks = {
  microphone: boolean
  onTelemetry: (sec: number, markers: Marker[]) => void
  onInterrupted: () => void
}

// On PipeWire getDisplayMedia can resolve before the chooser has a decision.
// The first decoded frame confirms the source. On cancellation the provisional
// track ends without a frame, so never start the microphone or the recorder.
async function waitForPortalFrame(stream: MediaStream) {
  const track = stream.getVideoTracks()[0]
  const video = document.createElement('video')
  video.muted = true
  const events = new AbortController()
  try {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => reject(new DOMException('Nothing was shared.', 'AbortError'))
      if (!track || track.readyState === 'ended') return cancel()
      track.addEventListener('ended', cancel, { signal: events.signal })
      video.addEventListener('error', cancel, { signal: events.signal })
      video.addEventListener('loadeddata', () => resolve(), { signal: events.signal })
      video.srcObject = stream
      void video.play().catch(cancel)
    })
  } finally {
    events.abort()
    video.srcObject = null
  }
}

async function microphoneStream() {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch {
    throw new Error('Microphone unavailable. Allow access or turn the microphone off and try again.')
  }
}

function record(take: OfflineTake, hooks: CaptureHooks, streams: MediaStream[], recorder?: MediaRecorder, audioCtx?: AudioContext): ActiveCapture {
  const desktop = window.reproDesktop
  const startMs = Date.now()
  const markers: Marker[] = []
  const elapsedSec = () => Math.floor((Date.now() - startMs) / 1000)
  let stopped = false
  let interrupted = false
  let writeFailed = false
  let queue = Promise.resolve()
  let ended: Promise<void> | undefined

  const interrupt = () => {
    if (interrupted) return
    interrupted = true
    if (!stopped) hooks.onInterrupted()
  }
  if (recorder) {
    // An error can leave the recorder inactive before it emits the final blob.
    // Wait for its stop event, then drain all writes in order.
    ended = new Promise<void>(resolve => {
      recorder.addEventListener('stop', () => {
        if (!stopped) interrupt()
        resolve()
      }, { once: true })
    })
    recorder.onerror = interrupt
    recorder.ondataavailable = event => {
      if (!event.data.size) return
      queue = queue.then(async () => {
        if (!writeFailed) await desktop.writeChunk(take.id, await event.data.arrayBuffer())
      }).catch(() => {
        writeFailed = true
        interrupt()
      })
    }
    recorder.start(500)
  }
  for (const stream of streams) {
    for (const track of stream.getTracks()) track.addEventListener('ended', interrupt, { once: true })
  }
  const timer = window.setInterval(() => hooks.onTelemetry(elapsedSec(), markers), 250)

  return {
    elapsedSec,
    markers: () => markers.slice(),
    mark(text) {
      if (stopped || markers.length >= 100) return null
      const entry = { atMs: Math.max(0, Date.now() - startMs), text: text.trim().slice(0, 500) }
      markers.push(entry)
      hooks.onTelemetry(elapsedSec(), markers)
      return entry
    },
    async stop(discard = false) {
      if (stopped) return
      stopped = true
      const durationMs = Date.now() - startMs
      window.clearInterval(timer)
      if (recorder && recorder.state !== 'inactive') recorder.stop()
      await ended
      for (const stream of streams) stream.getTracks().forEach(track => track.stop())
      if (audioCtx) await audioCtx.close().catch(() => {})
      await queue
      await desktop.finishTake({ id: take.id, markers, durationMs, discard, interrupted })
    },
  }
}

export async function startScreenCapture(options: CaptureHooks & {
  sourceId: string
  systemAudio: boolean
}): Promise<ActiveCapture> {
  const desktop = window.reproDesktop
  const { mimeType, ext } = chooseMimeType()
  const take = await desktop.beginScreenTake({ sourceId: options.sourceId, ext })

  let displayStream: MediaStream | undefined
  let micStream: MediaStream | undefined
  let audioCtx: AudioContext | undefined
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: options.systemAudio,
    })

    if (options.sourceId === 'portal') await waitForPortalFrame(displayStream)
    if (options.microphone) micStream = await microphoneStream()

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
    const recorder = mimeType ? new MediaRecorder(composed, { mimeType, videoBitsPerSecond: 4_500_000 }) : new MediaRecorder(composed)
    return record(take, options, streams, recorder, audioCtx)
  } catch (error) {
    displayStream?.getTracks().forEach(t => t.stop())
    micStream?.getTracks().forEach(t => t.stop())
    if (audioCtx) await audioCtx.close().catch(() => {})
    await desktop.finishTake({ id: take.id, markers: [], durationMs: 0, discard: true }).catch(() => {})
    throw error
  }
}

export async function startAndroidCapture(options: CaptureHooks): Promise<ActiveCapture> {
  const desktop = window.reproDesktop
  const micStream = options.microphone ? await microphoneStream() : undefined
  let take: OfflineTake | undefined
  try {
    take = await desktop.beginAndroidTake(Boolean(micStream))
    if (!micStream) return record(take, options, [])
    const mimeType = chooseAudioMimeType()
    const recorder = mimeType ? new MediaRecorder(micStream, { mimeType }) : new MediaRecorder(micStream)
    return record(take, options, [micStream], recorder)
  } catch (error) {
    micStream?.getTracks().forEach(t => t.stop())
    if (take) {
      await desktop.finishTake({ id: take.id, markers: [], durationMs: 0, discard: false, interrupted: true }).catch(() => {})
    }
    throw error
  }
}
