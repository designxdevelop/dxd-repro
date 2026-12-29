import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Check, EyeOff, Lock, Pause, Play, RotateCcw, Scissors, VolumeX, X } from 'lucide-react'
import { MAX_MASKS, MAX_MUTES, redactionError, type Mask, type Redaction, type TimeRange } from '../shared/redaction.ts'
import type { Recording } from '../shared/types.ts'
import { api, message, reviewVersion, time } from './api.ts'
import { videoUrl } from './Library.tsx'
import { IconButton, Modal, Spinner } from './ui.tsx'
import './privacy.css'

type Box = Pick<Mask, 'x' | 'y' | 'width' | 'height'>
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))
const includes = (range: TimeRange, time: number) => range.startMs <= time && time < range.endMs
const precise = (ms: number) => time(ms) + '.' + String(ms % 1000).padStart(3, '0')

function Interval({ name, value, set, length, position }: {
  name: string; value: TimeRange; set: (range: TimeRange) => void; length: number; position: number
}) {
  return <div className="cut-times">
    {(['startMs', 'endMs'] as const).map(key => {
      const label = key === 'startMs' ? 'Start' : 'End'
      return <div key={key}>
        <label><span>{label} (s)</span>
        <input type="number" inputMode="decimal" min={0} max={length / 1000} step={0.001}
          aria-label={name + ' ' + label.toLowerCase() + ' in seconds'}
          value={value[key] / 1000}
          onChange={event => set({ ...value, [key]: clamp(Math.round(event.currentTarget.valueAsNumber * 1000) || 0, 0, length) })} /></label>
        <button type="button" className="text-button" aria-label={'Use playhead for ' + name.toLowerCase() + ' ' + label.toLowerCase()}
          onClick={() => set({ ...value, [key]: position })}>Use playhead</button>
      </div>
    })}
  </div>
}

const percent = (n: number) => n * 100 + '%'
const region = (box: Box) => ({ left: percent(box.x), top: percent(box.y), width: percent(box.width), height: percent(box.height) })
const blank = (length: number): Redaction => ({ startMs: 0, endMs: length, masks: [], mutes: [] })

// Use source coordinates for both pointer input and keyboard adjustments.
// The stage matches the actual picture, including when the clip is portrait.
export function PrivacyEditor({ item, workspaceId, close, created }: {
  item: Recording; workspaceId: string; close: () => void; created: (id: string) => Promise<void>
}) {
  const [original] = useState(item)
  const length = item.durationMs
  const player = useRef<HTMLVideoElement>(null)
  const origin = useRef<{ x: number; y: number; id: number } | null>(null)
  const [copyId] = useState(() => crypto.randomUUID())
  const [title, setTitle] = useState('Edited recording')
  const [recipe, setRecipe] = useState(() => blank(length))
  const [drawing, setDrawing] = useState(false)
  const [rect, setRect] = useState<Box>()
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const { startMs, endMs, mutes, masks } = recipe
  const keep = { startMs, endMs }
  const changed = startMs > 0 || endMs < length || masks.length > 0 || mutes.length > 0
  const problem = redactionError(recipe, item)
  const outdated = reviewVersion(original, item) !== item.updatedAt
  const valid = changed && !problem && !outdated && title.trim().length > 0 && !saving && !drawing
  const visible = (ms: number) => includes(keep, ms)
  const muted = (ms: number) => !visible(ms) || mutes.some(range => includes(range, ms))

  function seek(ms: number) {
    const video = player.current
    if (!video) return
    const next = clamp(ms, 0, length)
    video.currentTime = next / 1000
    video.muted = muted(next)
    setPosition(next)
  }
  // Playback is for positioning edits. The rendered copy is reviewed in the
  // standard player before handoff, independent of these visual overlays.
  useEffect(() => {
    const video = player.current!
    let raf = 0
    function update() {
      const ms = Math.round(video.currentTime * 1000)
      video.muted = ms < startMs || ms >= endMs || mutes.some(range => includes(range, ms))
      if (ms >= endMs && !video.paused) {
        video.pause()
        video.currentTime = endMs / 1000
      }
      setPosition(Math.min(length, ms))
      if (!video.paused) raf = requestAnimationFrame(update)
    }
    video.muted = muted(Math.round(video.currentTime * 1000))
    if (playing) update()
    return () => cancelAnimationFrame(raf)
  }, [playing, recipe, length])

  async function play() {
    const video = player.current!
    if (!video.paused) return video.pause()
    if (!visible(position) || video.ended) seek(startMs)
    try { await video.play() } catch { setError('Unable to play the original recording.') }
  }

  function edit(patch: Partial<Redaction>) {
    setRecipe(current => ({ ...current, ...patch }))
    setError('')
    setLeaving(false)
  }
  function maskAt(index: number, patch: Partial<Mask>) {
    edit({ masks: masks.map((m, i) => i === index ? { ...m, ...patch } : m) })
  }
  function addBox(box: Box) {
    edit({ masks: [...masks, { ...keep, ...box }] })
    setDrawing(false)
    setRect(undefined)
    origin.current = null
  }
  function point(event: PointerEvent<HTMLButtonElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width, 0, 1),
      y: clamp((event.clientY - bounds.top) / bounds.height, 0, 1),
    }
  }
  function drag(event: PointerEvent<HTMLButtonElement>) {
    const first = origin.current
    if (!first || first.id !== event.pointerId) return
    const end = point(event)
    return {
      x: Math.min(first.x, end.x), y: Math.min(first.y, end.y),
      width: Math.abs(end.x - first.x), height: Math.abs(end.y - first.y),
    }
  }
  async function render() {
    if (!valid) return
    player.current?.pause()
    setSaving(true)
    setError('')
    try {
      const copy = await api<Recording>('recordings/' + item.id + '/edits', 'POST', {
        copyId, expectedUpdatedAt: item.updatedAt, edits: recipe, title: title.trim(),
      }, undefined, workspaceId)
      await created(copy.id)
    } catch (err) { setError(message(err)); setSaving(false) }
  }
  const stamp = (range: TimeRange) => ({
    left: percent(range.startMs / length), width: percent(Math.max(0, range.endMs - range.startMs) / length),
  })
  const ratio = item.width && item.height ? item.width / item.height : 16 / 9
  const closeEditor = () => {
    if (saving) return
    if (!changed && !drawing) return close()
    player.current?.pause()
    setLeaving(true)
  }
  return <Modal title="Trim and redact" icon={<Scissors size={18} />} className="privacy-editor" close={closeEditor}>
    <div className="cut-grid">
      <section className="cut-preview" aria-label="Edit preview">
        <div className="cut-matte">
          <div className="cut-picture" style={{ aspectRatio: String(ratio), width: 'min(100%, ' + ratio * 46 + 'vh)' }}>
            <video ref={player} src={videoUrl(item)} poster={videoUrl(item, 'poster')} preload="auto" playsInline
              aria-label="Original recording" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)} onError={() => setError('Unable to open the original recording.')} />
            {masks.map((box, i) => includes(box, position) && <span key={i} className="cut-black" style={region(box)} />)}
            {rect && <span className="cut-black drawing" style={region(rect)} />}
            {drawing && <button type="button" className="cut-draw" aria-label="Draw a mask on the recording"
              onPointerDown={e => {
                if (e.button !== 0 || !e.isPrimary) return
                e.currentTarget.setPointerCapture(e.pointerId)
                origin.current = { ...point(e), id: e.pointerId }
              }}
              onPointerMove={e => setRect(drag(e))}
              onPointerCancel={() => { origin.current = null; setRect(undefined) }}
              onPointerUp={e => {
                const box = drag(e)
                origin.current = null
                setRect(undefined)
                if (!box) return
                if (box.width >= .003 && box.height >= .003) addBox(box)
                else {
                  const { x, y } = point(e)
                  addBox({ x: clamp(x - .15, 0, .7), y: clamp(y - .075, 0, .85), width: .3, height: .15 })
                }
              }}
              onClick={e => { if (!e.detail) addBox({ x: .3, y: .4, width: .4, height: .2 }) }} />}
          </div>
        </div>
        <div className="cut-controls">
          <IconButton label={playing ? 'Pause preview' : 'Play preview'} disabled={drawing || startMs >= endMs} onClick={() => void play()}>
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </IconButton>
          <span>{precise(position)} <span>/ {precise(length)}</span></span>
          {item.hasAudio && muted(position) && <VolumeX size={16} aria-label="Muted" />}
          <button type="button" className="text-button" disabled={!changed} onClick={() => {
            edit(blank(length)); setDrawing(false); setRect(undefined); seek(0)
          }}><RotateCcw size={14} />Reset edits</button>
        </div>
        <div className="cut-timeline">
          <span className="cut-keep" style={stamp(keep)} />
          {masks.map((box, i) => <span key={i} className="cut-mask-band" style={stamp(box)} />)}
          {mutes.map((mute, i) => <span key={i} className="cut-mute-band" style={stamp(mute)} />)}
          <input type="range" aria-label="Playhead" aria-valuetext={precise(position)} min={0} max={length} step={1}
            value={position} onChange={e => { player.current?.pause(); seek(e.currentTarget.valueAsNumber) }} />
        </div>
        <div className="cut-tools">
          <button type="button" className={drawing ? 'primary' : 'secondary'} aria-pressed={drawing}
            disabled={masks.length >= MAX_MASKS || startMs >= endMs} onClick={() => {
              player.current?.pause()
              setDrawing(!drawing); setRect(undefined)
              if (!visible(position)) seek(startMs)
            }}><EyeOff size={15} />{drawing ? 'Cancel mask' : 'Mask area'}</button>
          {item.hasAudio && <button type="button" className="secondary" disabled={mutes.length >= MAX_MUTES || startMs >= endMs}
            onClick={() => edit({ mutes: [...mutes, keep] })}><VolumeX size={15} />Mute audio</button>}
        </div>
        <p className="subtle" role="status">{drawing
          ? 'Drag over the area to hide, or click to place a mask. Adjust its size and timing in the edit list.'
          : 'Trim by setting a start and end. New masks and mutes cover the kept clip until you adjust their times.'}</p>
      </section>
      <div className="cut-list" aria-label="Edit list">
        <section>
          <h3>Keep <span>{precise(Math.max(0, endMs - startMs))}</span></h3>
          <Interval name="Trim" length={length} value={keep} position={position} set={edit} />
        </section>
        {masks.map((box, i) => <section key={i}>
          <h3><button type="button" onClick={() => seek(box.startMs)}><EyeOff size={15} />Mask {i + 1}</button>
            <IconButton label={'Remove mask ' + (i + 1)} onClick={() => edit({ masks: masks.filter((_, j) => i !== j) })}><X size={15} /></IconButton>
          </h3>
          <Interval name={'Mask ' + (i + 1)} length={length} value={box} position={position} set={range => maskAt(i, range)} />
          <details><summary>Position and size</summary>
            <div className="cut-times">{(['x', 'y', 'width', 'height'] as const).map(key => {
              const axis = key === 'x' || key === 'width' ? 'x' : 'y'
              const size = axis === 'x' ? 'width' : 'height'
              const max = 1 - box[key === axis ? size : axis]
              const min = key === axis ? 0 : Math.min(max, .001)
              return <label key={key}>{({ x: 'Left', y: 'Top', width: 'Width', height: 'Height' })[key]} (%)
                <input type="number" min={min * 100} max={max * 100} step="any"
                  value={Number((box[key] * 100).toFixed(3))}
                  onChange={e => maskAt(i, { [key]: clamp(e.currentTarget.valueAsNumber / 100 || 0, min, max) })} />
              </label>
            })}</div>
          </details>
        </section>)}
        {mutes.map((mute, i) => <section key={i}>
          <h3><button type="button" onClick={() => seek(mute.startMs)}><VolumeX size={15} />Mute {i + 1}</button>
            <IconButton label={'Remove mute ' + (i + 1)} onClick={() => edit({ mutes: mutes.filter((_, j) => i !== j) })}><X size={15} /></IconButton>
          </h3>
          <Interval name={'Mute ' + (i + 1)} length={length} value={mute} position={position}
            set={next => edit({ mutes: mutes.map((m, j) => i === j ? next : m) })} />
        </section>)}
      </div>
    </div>
    <div className="cut-footer">
      <label>New recording title<input maxLength={160} value={title} onChange={e => setTitle(e.target.value)} /></label>
      <p className="subtle"><Lock size={13} /> The original stays unchanged. Only marker positions carry over. Review the new draft before sending.</p>
      {outdated && <p role="alert" className="error-text">The original changed. Close and reopen this editor to review it.</p>}
      {(error || (changed && problem)) && <p role="alert" className="error-text">{error || problem}</p>}
      {leaving ? <div className="actions">
        <span>Discard these edits?</span>
        <button autoFocus className="secondary" onClick={() => setLeaving(false)}>Keep editing</button>
        <button className="destructive" onClick={close}>Discard edits</button>
      </div> : <div className="actions">
        <button className="quiet" disabled={saving} onClick={closeEditor}>Cancel</button>
        <button className="primary" disabled={!valid} onClick={() => void render()}>
          {saving ? <Spinner /> : <Check size={15} />}Create private copy</button>
      </div>}
    </div>
  </Modal>
}
