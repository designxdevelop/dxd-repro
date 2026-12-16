import { useEffect, useRef } from 'react'

// An idle trace, not a microphone reading. Each side is a bundle of irregular,
// phase-shifted curves, drawn at display resolution when the panel resizes.
function drawSignal(canvas: HTMLCanvasElement) {
  const { width, height } = canvas.getBoundingClientRect()
  if (!width || !height) return
  const scale = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.floor(width * scale)
  canvas.height = Math.floor(height * scale)
  const ctx = canvas.getContext('2d')!
  ctx.scale(scale, scale)
  const middle = height * 0.49
  const extent = (width - Math.min(286, width * 0.42)) / 2
  const size = Math.min(extent * 0.31, height * 0.39)
  const tau = 2 * Math.PI
  let seed = 37
  const noise = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  function wave(t: number, u: number, side: number) {
    const envelope = Math.sin(Math.PI * (0.085 + t * 0.915)) ** 1.35
    const x = t * 1.36 + u * 0.37 + side * 0.12
    const strand = Math.sin(x * tau + Math.sin(6 * t + u) * 0.83) * (0.62 + Math.cos(u * 4.2) * 0.2)
    const edge = Math.sin(tau * (2.32 * t - u * 0.52 + 0.08 * side)) * 0.32
    const ripple = Math.cos((3.48 * t + u * 0.23) * tau) * 0.09
    return envelope * size * (strand + edge + ripple + (0.48 - u) * 0.75)
  }

  for (const side of [0, 1]) {
    ctx.save()
    ctx.translate(side * width, middle)
    ctx.scale(side ? -1 : 1, side ? -1 : 1)
    const glow = ctx.createRadialGradient(extent * 0.37, 0, 0, extent * 0.37, 0, extent * 0.63)
    glow.addColorStop(0, 'rgba(221,70,37,.095)')
    glow.addColorStop(1, 'rgba(194,42,14,0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, -height, extent, height * 2)
    ctx.globalCompositeOperation = 'lighter'
    const tint = ctx.createLinearGradient(0, 0, extent, 0)
    tint.addColorStop(0, '#69261d')
    tint.addColorStop(0.19, '#e8462f')
    tint.addColorStop(0.45, '#ff774a')
    tint.addColorStop(0.71, '#e34e39')
    tint.addColorStop(0.94, '#612820')
    tint.addColorStop(1, '#0a0504')
    ctx.strokeStyle = tint
    ctx.fillStyle = tint
    const rows = 75
    for (let row = 0; row < rows; row++) {
      const u = row / (rows - 1)
      ctx.beginPath()
      for (let x = 0; x <= extent; x += 1.5) {
        const t = x / extent
        const y = wave(t, u, side)
        if (x === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      const brightness = 0.55 + Math.sin(u * 12 + 2.1) * 0.35
      ctx.globalAlpha = 0.078 + brightness * 0.21
      ctx.lineWidth = row % 7 === 0 ? 0.86 : 0.46
      ctx.stroke()
      for (let x = noise() * 4; x < extent; x += 2.3 + noise() * 3) {
        const t = x / extent
        const intensity = noise()
        const jitter = (noise() - 0.5) * (intensity > 0.75 ? 1.5 : 13)
        const y = wave(t, u, side) + jitter
        ctx.globalAlpha = (0.11 + intensity * 0.74) * (1 - Math.max(0, t - 0.68) / 0.32)
        const dot = 0.45 + noise() * 0.98
        ctx.fillRect(x, y, dot, dot)
      }
    }
    ctx.restore()
  }

  // The scale holds the scene in place when the capture changes to live video.
  ctx.lineWidth = 1
  for (let i = -Math.floor(width / 13); i <= width / 13; i++) {
    const x = Math.floor(width / 2 + i * 6) + 0.5
    const h = i === 0 ? 14 : i % 10 === 0 ? 10 : i % 5 === 0 ? 6 : 3
    ctx.strokeStyle = i === 0 ? '#fe7050' : 'rgba(229,210,201,' + (0.32 - 0.25 * Math.abs(i) * 12 / width) + ')'
    ctx.beginPath()
    ctx.moveTo(x, height - 18)
    ctx.lineTo(x, height - 18 - h)
    ctx.stroke()
  }
}

export function Signal() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const observer = new ResizeObserver(() => drawSignal(canvas))
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])
  return <canvas className="signal" ref={ref} aria-hidden="true" />
}

export function Meter({ analyser, muted = false }: { analyser?: AnalyserNode; muted?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!analyser || muted) return
    const bars = Array.from(ref.current!.children) as HTMLElement[]
    const data = new Uint8Array(analyser.frequencyBinCount)
    let id = 0
    let last = 0
    const update = (now: number) => {
      if (now - last > 48) {
        analyser.getByteFrequencyData(data)
        last = now
        bars.forEach((el, i) => {
          const level = Math.min(1, data[i * 2 + 1] / 160)
          el.style.transform = 'scaleY(' + (0.16 + level * 0.84) + ')'
        })
      }
      id = requestAnimationFrame(update)
    }
    id = requestAnimationFrame(update)
    return () => {
      cancelAnimationFrame(id)
      bars.forEach(el => { el.style.transform = '' })
    }
  }, [analyser, muted])
  return <span ref={ref} className="meter" aria-hidden="true">{Array.from({ length: 7 }, (_, i) => <i key={i} />)}</span>
}
