import { useEffect, useRef, useState } from 'react'
import { CircleAlert, Flag, MapPin, X } from 'lucide-react'
import { MAX_MARKERS, MAX_DURATION_MS, type Marker } from '../shared/types.ts'
import { time } from './api.ts'
import type { Fields } from './uploads.ts'
import { PinPlayer } from './PinPlayer.tsx'

type ReviewProps = {
  source: Blob
  initial: Fields
  annotate: (markers: Marker[]) => void
}

export function AfterRecording({ source, initial, countdown, localOnly, finish, annotate, warning, notice }: ReviewProps & {
  notice: string
  countdown: boolean; localOnly: boolean; finish: (fields: Fields, action: 'save' | 'keep' | 'download') => void; warning?: string
}) {
  const [seconds, setSeconds] = useState(countdown && !localOnly ? 5 : null)
  const markers = useRef(initial.markers)
  const finished = useRef(false)
  const action = initial.repositoryId ? 'Run Codex' : initial.share ? 'Send to MCP' : 'Save draft'
  function complete(intent: 'save' | 'keep' | 'download' | 'draft' = 'save') {
    if (finished.current) return
    finished.current = true
    const fields = { ...initial, markers: markers.current }
    if (intent === 'draft') finish({ ...fields, share: false, repositoryId: undefined }, 'save')
    else finish(fields, intent)
  }
  useEffect(() => {
    if (seconds === null) return
    if (seconds === 0) { complete(); return }
    const timer = setTimeout(() => setSeconds(s => s === null ? null : s - 1), 1000)
    return () => clearTimeout(timer)
  }, [seconds])
  return <section className="recorder after-recording">
    <div className="section-title">
      <h1>{seconds === null ? 'Review recording' : action + ' in ' + seconds + 's'}</h1>
      <div className="inline">
        <button className="secondary" onClick={() => complete('keep')}>{localOnly ? 'Keep in browser' : 'Cancel'}</button>
        {localOnly ? <button className="primary" onClick={() => complete('download')}>Download original</button> : <>
          {seconds !== null && <button className="secondary" onClick={() => setSeconds(null)}>Review</button>}
          {(initial.share || initial.repositoryId) && <button className="secondary" onClick={() => complete('draft')}>Save draft</button>}
          <button className="primary" onClick={() => complete()}>{seconds === null ? action : initial.share || initial.repositoryId ? 'Send now' : 'Save now'}</button>
        </>}
      </div>
    </div>
    <p className="subtle">{initial.project} · {localOnly
      ? 'This take stays in your browser. Download the video to keep a separate copy. Markers stay here.'
      : initial.share || initial.repositoryId ? 'Save a draft to trim, mask or mute before sending. Cancel keeps it in this browser.'
      : 'Cancel keeps this recording in this browser.'}</p>
    {!localOnly && notice && <p className="subtle delivery-notice">{notice}</p>}
    {warning && <p role="alert" className="capture-warning"><CircleAlert size={16} />{warning}</p>}
    {seconds === null && <ReviewEditor source={source} initial={initial} annotate={next => {
      markers.current = next
      annotate(next)
    }} />}
  </section>
}

export function ReviewEditor({ source, initial, annotate }: ReviewProps) {
  const [markers, update] = useState(initial.markers)
  const [position, setPosition] = useState(0)
  const [placing, setPlacing] = useState(false)
  const [src, setSrc] = useState('')
  const [unplayable, setUnplayable] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const url = URL.createObjectURL(source)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [source])
  function setMarkers(next: Marker[]) {
    update(next)
    annotate(next)
  }
  function add(point?: Pick<Marker, 'x' | 'y'>) {
    const player = video.current!
    player.pause()
    const atMs = Math.min(MAX_DURATION_MS - 1, Math.round(player.currentTime * 1000))
    setPosition(atMs)
    setMarkers([...markers, { atMs, text: '', ...point }])
    setPlacing(false)
  }
  return <div className="review-grid">
    <div>
      {src && <PinPlayer video={video} src={src} title={initial.title} markers={markers} position={position}
        onError={() => setUnplayable(true)} setPosition={setPosition} place={placing ? (x, y) => add({ x, y }) : undefined} />}
      {unplayable ? <p role="alert" className="capture-warning">This browser can’t preview the clip. The video may be incomplete.</p>
        : <div className="agent-buttons">
          {placing ? <><span>Click a spot on the video</span><button className="secondary" onClick={() => setPlacing(false)}>Cancel pin</button></> : <>
            <button className="secondary" disabled={!src || markers.length >= MAX_MARKERS} onClick={() => add()}><Flag size={15} />Add marker at {time(position)}</button>
            <button className="secondary" disabled={!src || markers.length >= MAX_MARKERS} onClick={() => { video.current?.pause(); setPlacing(true) }}><MapPin size={15} />Pin a spot</button>
          </>}
        </div>}
    </div>
    <div className="moments">
      <h2>Markers</h2>
      {markers.map((mark, i) => <div key={i} className="moment">
        <button className="timestamp" disabled={!src || unplayable} onClick={() => {
          video.current!.pause()
          video.current!.currentTime = mark.atMs / 1000
          setPosition(mark.atMs)
        }}>{i + 1} · {time(mark.atMs)}</button>
        <input aria-label={'Marker ' + (i + 1)} maxLength={500} placeholder="Describe this moment" value={mark.text}
          onChange={e => setMarkers(markers.map((m, j) => i === j ? { ...m, text: e.target.value } : m))} />
        <button aria-label={'Remove marker ' + (i + 1)} onClick={() => setMarkers(markers.filter((_, j) => i !== j))}><X size={16} /></button>
      </div>)}
    </div>
  </div>
}
