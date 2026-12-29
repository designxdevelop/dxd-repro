import { MAX_BYTES, MAX_DURATION_MS, MAX_MARKERS, type TimedText } from '../shared/types.ts'
import { titleFor } from './api.ts'
import type { Delivery, Upload, Fields } from './uploads.ts'

export type CapturePreferences = {
  after?: 'review' | 'countdown' | 'immediate'
  mic: boolean
  device: string
  surface: 'browser' | 'monitor' | 'window'
  systemAudio: boolean
}
export const defaultPreferences: CapturePreferences = { mic: true, device: '', surface: 'monitor', systemAudio: false }
export type CaptureState = 'recording' | 'paused' | 'stopping'

type Hooks = {
  update: () => void
  done: (fields?: Fields) => void
  warn: (message: string) => void
}

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop())
}

export function captureSupported() {
  return window.isSecureContext && typeof navigator.mediaDevices?.getDisplayMedia === 'function' && typeof window.MediaRecorder === 'function'
}

export function microphone(device: string) {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, deviceId: device ? { exact: device } : undefined },
  })
}

function codec(withAudio: boolean) {
  const formats = withAudio
    ? ['video/mp4;codecs=avc1.4D002A,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
    : ['video/mp4;codecs=avc1.4D002A', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8']
  return [...formats, 'video/webm', 'video/mp4'].find(format => MediaRecorder.isTypeSupported(format))
}

export class Capture {
  private display?: MediaStream
  private voice?: MediaStream
  private context?: AudioContext
  private recorder?: MediaRecorder
  private startedAt = 0
  private elapsed = 0
  private limitTimer?: number
  private cancelled = false
  private failed = false
  private ended = false
  private readonly title = titleFor()
  storageWarning = ''
  readonly markers: TimedText[] = []
  stream?: MediaStream
  analyser?: AnalyserNode
  state: CaptureState = 'recording'
  muted = false

  constructor(
    readonly preferences: CapturePreferences,
    readonly delivery: Delivery,
    readonly upload: Upload,
    private hooks: Hooks,
    readonly localOnly = false,
  ) {
    // Pin the fallback at capture start. If FFmpeg comes online mid-take,
    // neither the saved destination nor its countdown can take over.
    upload.defer = localOnly || preferences.after !== 'immediate'
    upload.beginCapture(delivery.project, this.title, text => {
      this.storageWarning = text
      this.hooks.update()
    })
  }

  async start() {
    if (!captureSupported()) throw new Error('Use a desktop browser with screen sharing, or upload an existing video.')
    let requesting: 'display' | 'mic' | 'record' = 'display'
    try {
      const options: DisplayMediaStreamOptions & Record<string, unknown> = {
        video: {
          displaySurface: this.preferences.surface,
          frameRate: { ideal: 30, max: 30 },
          width: { ideal: 1920, max: 2560 }, height: { ideal: 1080, max: 1440 },
        },
        audio: this.preferences.systemAudio,
        systemAudio: this.preferences.systemAudio ? 'include' : 'exclude',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
      }
      this.display = await navigator.mediaDevices.getDisplayMedia(options)
      const screen = this.display.getVideoTracks()[0]
      if (this.cancelled || !screen || screen.readyState === 'ended') throw new Error('Capture was cancelled.')
      screen.addEventListener('ended', () => this.stop(), { once: true })
      if (this.preferences.mic) {
        requesting = 'mic'
        this.voice = await microphone(this.preferences.device)
        this.voice.getAudioTracks()[0]?.addEventListener('ended', () => {
          this.muted = true
          this.hooks.warn('Microphone disconnected. Screen capture is still running.')
          this.hooks.update()
        })
      }
      requesting = 'record'
      if (this.cancelled || !this.display.active) throw new Error('Screen sharing stopped.')
      const audio = [...(this.voice?.getAudioTracks() || []), ...this.display.getAudioTracks()]
      if (this.preferences.systemAudio && !this.display.getAudioTracks().length) {
        this.hooks.warn('No system audio was shared. Only the selected microphone can be recorded.')
      }
      this.stream = new MediaStream([screen])
      if (audio.length) {
        this.context = new AudioContext()
        await this.context.resume()
        const mix = this.context.createMediaStreamDestination()
        this.analyser = this.context.createAnalyser()
        this.analyser.fftSize = 256
        for (const track of audio) {
          const source = this.context.createMediaStreamSource(new MediaStream([track]))
          source.connect(mix)
          if (this.voice?.getAudioTracks().includes(track) || !this.voice) source.connect(this.analyser)
        }
        this.stream.addTrack(audio.length === 1 ? audio[0] : mix.stream.getAudioTracks()[0])
      }
      if (this.cancelled || screen.readyState !== 'live') throw new Error('Screen sharing stopped.')
      const mimeType = codec(audio.length > 0)
      const recorder = new MediaRecorder(this.stream, {
        ...(mimeType && { mimeType }), videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000,
      })
      this.recorder = recorder
      recorder.ondataavailable = event => {
        if (this.cancelled || !event.data.size) return
        try {
          this.upload.append(event.data)
          if (this.upload.bytes > MAX_BYTES - 20 * 1024 * 1024) this.stopAtLimit()
        } catch {
          this.failed = true
          this.hooks.warn('Recording hit the size limit. Review the available video before saving.')
          this.stop()
        }
      }
      recorder.onstop = () => this.finalize()
      recorder.onerror = () => {
        this.failed = true
        this.hooks.warn('Recording interrupted. Review the available video before saving.')
        this.stop()
      }
      recorder.start(1800)
      this.startedAt = performance.now()
      this.limitTimer = window.setInterval(() => {
        if (this.duration() >= MAX_DURATION_MS - 1500) this.stopAtLimit()
      }, 500)
      document.addEventListener('visibilitychange', this.checkTime)
    } catch (error) {
      this.cleanup()
      if (this.cancelled) return
      if (requesting === 'mic') throw new Error('Microphone unavailable. Allow access, choose another input, or turn the mic off.')
      if (requesting === 'display') {
        if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name)) {
          throw new Error('No screen shared. Choose a screen, window or tab to start recording.')
        }
        throw new Error('Could not share your screen. Check your browser and system screen recording permissions.')
      }
      throw new Error('Could not start recording. Try a different screen or a current desktop browser.')
    }
  }

  private checkTime = () => {
    if (!document.hidden && this.duration() >= MAX_DURATION_MS - 1500) this.stopAtLimit()
  }

  private stopAtLimit() {
    if (this.state === 'stopping') return
    this.hooks.warn('Recording limit reached. Your clip is being saved.')
    this.stop()
  }

  duration() {
    return Math.max(0, Math.floor(this.elapsed + (this.state === 'recording' && this.startedAt ? performance.now() - this.startedAt : 0)))
  }

  pause() {
    if (!this.recorder || this.state === 'stopping') return
    if (this.state === 'recording') {
      this.elapsed = this.duration()
      this.recorder.pause()
      this.state = 'paused'
    } else {
      this.startedAt = performance.now()
      this.recorder.resume()
      this.state = 'recording'
    }
    this.hooks.update()
  }

  toggleMic() {
    const track = this.voice?.getAudioTracks()[0]
    if (track?.readyState !== 'live') return
    track.enabled = !track.enabled
    this.muted = !track.enabled
    this.hooks.update()
  }

  mark(text = '') {
    if (this.state === 'stopping') return
    if (this.markers.length >= MAX_MARKERS) return this.hooks.warn('This recording already has 100 markers.')
    this.markers.push({ atMs: Math.min(this.duration(), MAX_DURATION_MS), text })
    this.upload.annotate(this.markers)
    this.hooks.update()
  }

  stop(discard = false) {
    if (this.ended || this.state === 'stopping') return
    this.cancelled = discard || !this.recorder
    this.elapsed = this.duration()
    this.state = 'stopping'
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop()
    this.cleanup()
    this.hooks.update()
    if (!this.recorder) this.finalize()
  }

  private cleanup() {
    clearInterval(this.limitTimer)
    document.removeEventListener('visibilitychange', this.checkTime)
    stopTracks(this.display)
    stopTracks(this.voice)
    stopTracks(this.stream)
    void this.context?.close().catch(() => {})
  }

  private finalize() {
    if (this.ended) return
    this.ended = true
    this.cleanup()
    if (this.cancelled || !this.upload.bytes) {
      if (!this.cancelled) this.hooks.warn('No video was captured. Try recording again.')
      void this.upload.discard()
    } else {
      const delivery = this.failed || this.localOnly ? { project: this.delivery.project, share: false } : this.delivery
      const fields = { ...delivery, source: 'screen' as const, title: this.title, notes: '', markers: this.markers }
      if (this.upload.defer && !this.failed) {
        this.upload.annotate(this.markers, true)
        return this.hooks.done(fields)
      }
      this.upload.finish(fields, this.failed ? 'incomplete' : 'save')
    }
    this.hooks.done()
  }
}
