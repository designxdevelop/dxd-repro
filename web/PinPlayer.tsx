import { useEffect, useState, type RefObject } from 'react'
import type { Marker } from '../shared/types.ts'

export function PinPlayer({ video, src, poster, title, markers, position, setPosition, place, onError }: {
  video: RefObject<HTMLVideoElement | null>; src: string; poster?: string; title: string
  markers: Marker[]; position: number; setPosition: (ms: number) => void
  place?: (x: number, y: number) => void
  onError?: () => void
}) {
  const [frame, setFrame] = useState<{ left: number; top: number; width: number; height: number }>()
  useEffect(() => {
    const player = video.current!
    function measure() {
      const { clientWidth: w, clientHeight: h, videoWidth, videoHeight } = player
      if (!videoWidth || !videoHeight) return
      const scale = Math.min(w / videoWidth, h / videoHeight)
      const width = videoWidth * scale, height = videoHeight * scale
      setFrame({ left: (w - width) / 2, top: (h - height) / 2, width, height })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(player)
    player.addEventListener('resize', measure)
    measure()
    return () => { observer.disconnect(); player.removeEventListener('resize', measure) }
  }, [video, src])
  return <div className="pin-player">
    <video ref={video} className="player" controls={!place} playsInline preload="metadata" aria-label={title}
      poster={poster} src={src} onError={onError} onTimeUpdate={event => setPosition(Math.round(event.currentTarget.currentTime * 1000))} />
    {frame && <div className="pin-layer" style={frame}>
      {place && <button type="button" aria-label="Place pin on video" onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect()
        place(event.detail ? (event.clientX - rect.left) / rect.width : .5,
          event.detail ? (event.clientY - rect.top) / rect.height : .5)
      }} />}
      {markers.map((m, i) => m.x != null && m.y != null && Math.abs(position - m.atMs) < 600 &&
        <span key={i} style={{ left: m.x * 100 + '%', top: m.y * 100 + '%' }}>{i + 1}</span>)}
    </div>}
  </div>
}
