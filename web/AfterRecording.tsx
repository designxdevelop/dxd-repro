import { useEffect, useRef, useState } from 'react'
import { Flag, MapPin, X } from 'lucide-react'
import { MAX_MARKERS, MAX_DURATION_MS, type Marker } from '../shared/types.ts'
import { time } from './api.ts'
import type { Fields } from './uploads.ts'
import { PinPlayer } from './PinPlayer.tsx'

export function AfterRecording({ source, initial, countdown, finish }: {
  source: Blob; initial: Fields; countdown: boolean; finish: (fields: Fields, local: boolean) => void
}) {
  const [seconds, setSeconds] = useState(countdown ? 5 : null)
  const [markers, setMarkers] = useState(initial.markers)
  const [position, setPosition] = useState(0)
  const [placing, setPlacing] = useState(false)
  const [src, setSrc] = useState('')
  const video = useRef<HTMLVideoElement>(null)
  const finished = useRef(false)
  const action = initial.repositoryId ? 'Run Codex' : initial.share ? 'Send to MCP' : 'Save draft'
  useEffect(() => {
    const url = URL.createObjectURL(source)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [source])
  function complete(local = false) {
    if (finished.current) return
    finished.current = true
    finish({ ...initial, markers }, local)
  }
  useEffect(() => {
    if (seconds === null) return
    if (seconds === 0) { complete(); return }
    const timer = setTimeout(() => setSeconds(s => s === null ? null : s - 1), 1000)
    return () => clearTimeout(timer)
  }, [seconds])
  function add(point?: Pick<Marker, 'x' | 'y'>) {
    const player = video.current!
    player.pause()
    const atMs = Math.min(MAX_DURATION_MS - 1, Math.round(player.currentTime * 1000))
    setPosition(atMs)
    setMarkers([...markers, { atMs, text: '', ...point }])
    setPlacing(false)
  }
  return <section className="recorder after-recording">
    <div className="section-title">
      <h1>{seconds === null ? 'Review recording' : action + ' in ' + seconds + 's'}</h1>
      <div className="inline">
        <button className="secondary" onClick={() => complete(true)}>Cancel</button>
        {seconds !== null && <button className="secondary" onClick={() => setSeconds(null)}>Review</button>}
        <button className="primary" onClick={() => complete()}>{seconds === null ? action : initial.share || initial.repositoryId ? 'Send now' : 'Save now'}</button>
      </div>
    </div>
    <p className="subtle">{initial.project} · Cancel keeps this recording in this browser.</p>
    {seconds === null && <div className="review-grid">
      <div>
        {src && <PinPlayer video={video} src={src} title={initial.title} markers={markers} position={position}
          setPosition={setPosition} place={placing ? (x, y) => add({ x, y }) : undefined} />}
        <div className="agent-buttons">
          {placing ? <><span>Click a spot on the video</span><button className="secondary" onClick={() => setPlacing(false)}>Cancel pin</button></> : <>
            <button className="secondary" disabled={markers.length >= MAX_MARKERS} onClick={() => add()}><Flag size={15} />Add marker at {time(position)}</button>
            <button className="secondary" disabled={markers.length >= MAX_MARKERS} onClick={() => { video.current?.pause(); setPlacing(true) }}><MapPin size={15} />Pin a spot</button>
          </>}
        </div>
      </div>
      <div className="moments">
        <h2>Markers</h2>
        {markers.map((mark, i) => <div key={i} className="moment">
          <button className="timestamp" onClick={() => {
            video.current!.pause()
            video.current!.currentTime = mark.atMs / 1000
            setPosition(mark.atMs)
          }}>{i + 1} · {time(mark.atMs)}</button>
          <input aria-label={'Marker ' + (i + 1)} maxLength={500} placeholder="Describe this moment" value={mark.text}
            onChange={e => setMarkers(markers.map((m, j) => i === j ? { ...m, text: e.target.value } : m))} />
          <button aria-label={'Remove marker ' + (i + 1)} onClick={() => setMarkers(markers.filter((_, j) => i !== j))}><X size={16} /></button>
        </div>)}
      </div>
    </div>}
  </section>
}
