import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AppWindow, AudioLines, ChevronUp, CircleAlert, CircleStop, FileVideo, Flag, GitBranch, Laptop,
  Mic, MicOff, Monitor, PanelTop, Pause, PictureInPicture2, Play, Square, Trash2, Upload, Volume2,
} from 'lucide-react'
import type { Repository } from '../shared/types.ts'
import { readSetting, saveSetting, time } from './api.ts'
import { Capture, captureSupported, defaultPreferences, microphone, type CapturePreferences } from './capture.ts'
import { Meter, Signal } from './Signal.tsx'
import { Confirmation, IconButton, McpIcon, Menu, Option, Spinner, Toggle } from './ui.tsx'
import { AfterRecording } from './AfterRecording.tsx'
import type { Delivery, Fields, Upload as Transfer } from './uploads.ts'

interface RecorderProps {
  notice: string
  delivery: Delivery
  repository?: Repository
  setDelivery: (mode: 'draft' | 'mcp' | 'codex') => void
  createUpload: () => Transfer
  filePicker: () => void
  notify: (message: string) => void
  onActive: (active: boolean) => void
  onHide?: () => void
  media: boolean
}

type PiP = { requestWindow: (options: { width: number; height: number }) => Promise<Window> }
const pip = (window as Window & { documentPictureInPicture?: PiP }).documentPictureInPicture

const surfaces = {
  monitor: { label: 'Entire screen', short: 'Screen', icon: Monitor },
  window: { label: 'Window', short: 'Window', icon: AppWindow },
  browser: { label: 'Browser tab', short: 'Tab', icon: PanelTop },
} as const

function MicOptions({ prefs, change, close }: {
  prefs: CapturePreferences; change: (next: Partial<CapturePreferences>) => void; close: () => void
}) {
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [test, setTest] = useState<AnalyserNode>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)
  const stream = useRef<MediaStream | null>(null)
  const context = useRef<AudioContext | null>(null)
  async function devices() {
    const all = await navigator.mediaDevices?.enumerateDevices?.().catch(() => [])
    setInputs((all ?? []).filter(input => input.kind === 'audioinput' && input.deviceId && input.deviceId !== 'default' && input.label))
  }
  function stop() {
    stream.current?.getTracks().forEach(track => track.stop())
    void context.current?.close().catch(() => {})
    context.current = null
    stream.current = null
  }
  useEffect(() => {
    alive.current = true
    void devices()
    return () => { alive.current = false; stop() }
  }, [])
  const choose = (mic: boolean, device = '') => {
    change({ mic, device })
    close()
  }
  async function check() {
    if (test) { stop(); setTest(undefined); return }
    setBusy(true)
    setError('')
    try {
      stream.current = await microphone(prefs.device)
      if (!alive.current) return stop()
      context.current = new AudioContext()
      const analyser = context.current.createAnalyser()
      analyser.fftSize = 256
      context.current.createMediaStreamSource(stream.current).connect(analyser)
      setTest(analyser)
      await devices()
    } catch {
      stop()
      setError('Allow mic access or choose a different input.')
    } finally { setBusy(false) }
  }
  return <>
    <div className="menu-title">Microphone</div>
    <Option selected={!prefs.mic} icon={<MicOff />} onClick={() => choose(false)}>Off</Option>
    <Option selected={prefs.mic && !prefs.device} icon={<Mic />} onClick={() => choose(true)}>System default</Option>
    {inputs.map(input => <Option key={input.deviceId} selected={prefs.mic && prefs.device === input.deviceId}
      icon={<Mic />} onClick={() => choose(true, input.deviceId)}>{input.label}</Option>)}
    <hr />
    <Option disabled={busy} icon={test ? <Meter analyser={test} /> : <AudioLines />} onClick={() => void check()}>{test ? 'Stop test' : 'Test microphone'}</Option>
    {error && <p className="menu-help error-text">{error}</p>}
  </>
}

function Preview({ session }: { session: Capture }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.srcObject = session.stream ?? null
    return () => { node.srcObject = null }
  }, [session])
  return <video className="live-preview" aria-label="Shared screen preview" ref={ref} autoPlay muted playsInline />
}

function Timer({ session }: { session: Capture }) {
  const [duration, setDuration] = useState(session.duration())
  useEffect(() => {
    const tick = window.setInterval(() => setDuration(session.duration()), 180)
    return () => clearInterval(tick)
  }, [session])
  return <span className="elapsed"><i className={session.state === 'paused' ? 'dot paused' : 'dot live'} />{time(duration)}</span>
}

function LiveControls({ session, floating = false }: { session: Capture; floating?: boolean }) {
  const stopped = session.state === 'stopping'
  const paused = session.state === 'paused'
  return <div className={floating ? 'live-actions floating' : 'live-actions'}>
    {floating && <Timer session={session} />}
    {session.preferences.mic && <IconButton label={session.muted ? 'Unmute microphone' : 'Mute microphone'} disabled={stopped} onClick={() => session.toggleMic()}>
      {session.muted ? <MicOff size={18} /> : <Mic size={18} />}
    </IconButton>}
    {!floating && session.analyser && <Meter analyser={session.analyser} muted={session.muted} />}
    <button className="control marker" type="button" aria-label="Add marker" title="Add marker (M)" onClick={() => session.mark()} disabled={stopped}>
      <Flag size={16} /><span className="wide-label">Mark moment</span>
      {!!session.markers.length && <small>{session.markers.length}</small>}
    </button>
    <div className="live-spacer" />
    <IconButton label={paused ? 'Resume recording' : 'Pause recording'} disabled={stopped} className="pause" onClick={() => session.pause()}>
      {paused ? <Play size={17} fill="currentColor" /> : <Pause size={17} fill="currentColor" />}
    </IconButton>
    <button type="button" className="record-button stop" onClick={() => session.stop()} disabled={stopped} aria-label="Stop recording">
      {stopped ? <Spinner /> : <Square size={14} fill="currentColor" />}<span>Stop</span>
    </button>
  </div>
}

export function DeliveryMenu({ delivery, repository, setDelivery, disabled = false }:
  Pick<RecorderProps, 'delivery' | 'repository' | 'setDelivery'> & { disabled?: boolean }) {
  const mode = delivery.repositoryId ? 'codex' : delivery.share ? 'mcp' : 'draft'
  return <div className="destination">
    <span>On stop</span>
    <Menu title="On stop" value={mode === 'codex' ? 'Run Codex' : mode === 'mcp' ? 'Send to MCP' : 'Save draft'} disabled={disabled} className="destination-menu" label={
      mode === 'codex' ? <><GitBranch size={16} /><span>Run Codex</span></> :
      mode === 'mcp' ? <><McpIcon size={16} /><span>Send to MCP</span></> :
      <><FileVideo size={16} /><span>Save draft</span></>
    }>
      {close => <>
        <div className="menu-title">When recording stops</div>
        <Option icon={<Laptop />} selected={mode === 'codex'}
          detail={repository ? (repository.apply ? 'Allow edits in ' : 'Review only in ') + repository.project : 'Choose a local Git repository'}
          onClick={() => { close(); setDelivery('codex') }}>Run Codex</Option>
        <Option icon={<McpIcon />} selected={mode === 'mcp'} detail="Queue for a connected agent"
          onClick={() => { close(); setDelivery('mcp') }}>Send to MCP</Option>
        <Option icon={<FileVideo />} selected={mode === 'draft'} detail="Keep private until you send it"
          onClick={() => { close(); setDelivery('draft') }}>Save draft</Option>
      </>}
    </Menu>
  </div>
}

export function Recorder({ delivery, repository, setDelivery, createUpload, filePicker, notify, onActive, onHide, media, notice }: RecorderProps) {
  const [prefs, setPrefs] = useState<CapturePreferences>(() => ({ ...defaultPreferences, ...readSetting('capture', {}) }))
  const current = useRef<Capture | null>(null)
  const [session, setSession] = useState<Capture>()
  const [review, setReview] = useState<{ fields: Fields; source: Blob; job: Transfer; localOnly: boolean }>()
  const [waiting, setWaiting] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [problem, setProblem] = useState('')
  const [floating, setFloating] = useState<Window>()
  const [, redraw] = useState(0)
  const supported = captureSupported()
  const preference = surfaces[prefs.surface] ?? surfaces.monitor
  const ScreenIcon = preference.icon
  const change = (fields: Partial<CapturePreferences>) => {
    const next = { ...prefs, ...fields }
    setPrefs(next)
    saveSetting('capture', next)
    setProblem('')
  }
  const finish = () => {
    current.current = null
    setWaiting(false)
    setSession(undefined)
    setDiscard(false)
    onActive(false)
  }

  const start = async () => {
    if (review || current.current) return
    setProblem('')
    if (!supported) return media ? filePicker() : undefined
    setWaiting(true)
    onActive(true)
    const session = new Capture(prefs, delivery, createUpload(), {
      update: () => redraw(previous => previous + 1),
      done: fields => {
        if (!fields) return finish()
        setSession(undefined)
        setWaiting(false)
        setDiscard(false)
        setReview({ fields, source: session.upload.preview(), job: session.upload, localOnly: session.localOnly })
      }, warn: notify,
    }, !media)
    current.current = session
    try {
      await session.start()
      if (current.current === session) {
        setSession(session)
        setWaiting(false)
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Recording unavailable.')
      void session.upload.discard()
      finish()
    }
  }

  useEffect(() => {
    if (!session) return
    const title = document.title
    document.title = '● Recording · Repro'
    return () => { document.title = title }
  }, [session])

  useEffect(() => {
    if (!session && floating) { floating.close(); setFloating(undefined) }
  }, [session, floating])

  useLayoutEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (review || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.defaultPrevented) return
      if ((event.target as Element)?.closest?.('input,textarea,select,[contenteditable]') || document.querySelector('dialog[open], .menu-panel')) return
      const key = event.key.toLowerCase()
      if (key === 'r') {
        event.preventDefault()
        if (session) session.stop()
        else void start()
      } else if (session && key === 'm') {
        event.preventDefault()
        session.mark()
      } else if (session && key === ' ' && !(event.target as Element)?.closest?.('button, a')) {
        event.preventDefault()
        session.pause()
      }
    }
    window.addEventListener('keydown', keydown)
    floating?.addEventListener('keydown', keydown)
    return () => {
      window.removeEventListener('keydown', keydown)
      floating?.removeEventListener('keydown', keydown)
    }
  })

  const popOut = async () => {
    if (!pip) return
    if (floating) { floating.close(); setFloating(undefined); return }
    try {
      const win = await pip.requestWindow({ width: 370, height: 60 })
      if (!current.current) { win.close(); return }
      for (const sheet of document.querySelectorAll('link[rel="stylesheet"],style')) win.document.head.append(sheet.cloneNode(true))
      win.document.body.className = 'pip'
      win.document.title = 'Repro'
      win.addEventListener('pagehide', () => setFloating(undefined), { once: true })
      setFloating(win)
    } catch { notify('Floating controls are unavailable in this browser.') }
  }

  if (review) return <AfterRecording initial={review.fields} source={review.source} countdown={prefs.after !== 'review'}
    localOnly={review.localOnly} notice={notice}
    warning={current.current?.storageWarning} annotate={markers => review.job.annotate(markers)}
    finish={(fields, intent) => {
      review.job.finish(fields, review.localOnly || intent === 'download' ? 'review' : intent)
      if (intent === 'download') review.job.download()
      setReview(undefined)
      finish()
    }} />

  return <section className="recorder"  aria-label="Screen recorder">
    <div className="section-title capture-title">
      <h1>{session ? (session.state === 'paused' ? 'Recording paused' : 'Recording') : 'New recording'}</h1>
      {session
        ? <div className="inline">
            {pip && <button type="button" className="secondary pop-out" onClick={() => void popOut()}><PictureInPicture2 size={16} />{floating ? 'Dock controls' : 'Float controls'}</button>}
            <IconButton label="Discard recording" onClick={() => setDiscard(true)}><Trash2 size={17} /></IconButton>
          </div>
        : <div className="inline">
            {onHide && !waiting && <IconButton label="Hide browser recorder" onClick={onHide}><ChevronUp size={16} /></IconButton>}
            <button type="button" className="secondary upload-button" onClick={filePicker} disabled={waiting || !media}>
              <Upload size={15} /><span>Upload video</span>
            </button>
          </div>}
    </div>
    <div className={'studio' + (session ? ' recording' : '')}>
      <div className="stage">
        {session ? <>
          <Preview session={session} />
          <Timer session={session} />
          {session.state === 'paused' && <div className="paused-overlay"><Pause fill="currentColor" size={20} />Paused</div>}
          {session.markers.length > 0 && <div className="marker-count"><Flag size={14} />{session.markers.length} marked</div>}
        </> : <>
          <Signal />
          <i className="corner tl" /><i className="corner tr" /><i className="corner bl" /><i className="corner br" />
          <div className="standby">
            <div className="clock" aria-label="0 minutes 0 seconds">00<span>:</span>00</div>
            <div className="ready">{waiting ? <Spinner /> : <i className="dot" />}
              {waiting ? 'Waiting for access' : !media ? (supported ? 'Browser only' : 'Setup required') : supported ? 'Ready to record' : 'Ready to upload'}
            </div>
          </div>
        </>}
      </div>
      <div className="toolbar">
        {session ? <LiveControls session={session} /> : <>
          <div className="inputs">
            <Menu disabled={waiting || !supported} title="Screen source" value={preference.short} label={<><ScreenIcon size={17} /><span>{preference.short}</span></>}>
              {close => <>
                <div className="menu-title">Preferred source</div>
                {(Object.keys(surfaces) as (keyof typeof surfaces)[]).map(key => {
                  const Icon = surfaces[key].icon
                  return <Option key={key} selected={key === prefs.surface} icon={<Icon />} onClick={() => {
                    change({ surface: key }); close()
                  }}>{surfaces[key].label}</Option>
                })}
                <p className="menu-help">Confirm what to share in your browser when recording starts.</p>
                <hr />
                <div className="menu-switch"><Volume2 size={16} />Tab or system audio
                  <Toggle label="Include tab or system audio" checked={prefs.systemAudio} onChange={systemAudio => change({ systemAudio })} />
                </div>
              </>}
            </Menu>
            <Menu disabled={waiting || !supported} title="Microphone" className="mic-menu" value={prefs.mic ? 'Mic on' : 'Mic off'}
              label={<>{prefs.mic ? <Mic size={17} /> : <MicOff size={17} />}<span>Mic {prefs.mic ? 'on' : 'off'}</span></>}>
              {close => <MicOptions prefs={prefs} change={change} close={close} />}
            </Menu>
          </div>
          <div className="separator" />
          {media ? <DeliveryMenu delivery={delivery} repository={repository} setDelivery={setDelivery} disabled={waiting} />
            : supported && <div className="destination"><span>On stop</span>Keep in browser</div>}
          <button className="record-button" type="button" onClick={() => void start()} disabled={(!supported && !media) || waiting}>
            {waiting ? <Spinner /> : supported ? <span className="record-icon" /> : <Upload size={17} />}
            {waiting ? 'Connecting…' : supported ? 'Start recording' : 'Choose video'}
            {!waiting && supported && <kbd>R</kbd>}
          </button>
        </>}
      </div>
    </div>
    {!session && supported && media && <label className="after-mode">After recording
      <select disabled={waiting} value={prefs.after ?? 'countdown'}
        onChange={e => change({ after: e.target.value as CapturePreferences['after'] })}>
        <option value="countdown">5-second countdown</option>
        <option value="review">Always review</option>
        <option value="immediate">Send immediately</option>
      </select>
    </label>}
    {media && !session && notice && <p className="subtle delivery-notice">{notice}</p>}
    {session?.storageWarning && <p role="alert" className="capture-warning"><CircleAlert size={16} />{session.storageWarning}</p>}
    {(!media || problem || !supported) && <p role="alert" className="capture-warning"><CircleAlert size={16} />
      {problem || (!media
        ? supported
          ? 'You can record and download here. Install FFmpeg and FFprobe, then restart Repro to save drafts or send clips.'
          : 'Use a supported desktop browser over HTTPS or localhost to record, or install FFmpeg and FFprobe to upload.'
        : 'Screen capture needs a supported desktop browser over HTTPS or localhost. You can upload a video here.')}</p>}
    {waiting && <button type="button" className="cancel-prompt" onClick={() => current.current?.stop(true)}>Cancel recording</button>}
    {session && floating && createPortal(<LiveControls session={session} floating />, floating.document.body)}
    {discard && session && <Confirmation icon={<CircleStop />} title="Discard recording?" action="Discard" close={() => setDiscard(false)}
      confirm={() => { session.stop(true); setDiscard(false) }}>This take will be deleted. No agent will receive it.</Confirmation>}
  </section>
}
