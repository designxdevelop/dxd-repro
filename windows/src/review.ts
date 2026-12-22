import type { Marker } from './types.ts'

export class ReviewTimer {
  private timer?: ReturnType<typeof setInterval>

  start(tick: (remaining: number) => void, send: () => void) {
    this.stop()
    let seconds = 5
    this.timer = setInterval(() => {
      if (--seconds > 0) return tick(seconds)
      this.stop()
      send()
    }, 1000)
    tick(seconds)
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
  }
}

function coordinate(value: unknown) {
  return typeof value === 'number' && value >= 0 && value <= 1
}

export function validMarkers(markers: Marker[]) {
  return Array.isArray(markers) && markers.length <= 100 && markers.every(m =>
    m && Number.isSafeInteger(m.atMs) && m.atMs >= 0 && typeof m.text === 'string' && m.text.length <= 500 &&
    ((m.x === undefined && m.y === undefined) || (coordinate(m.x) && coordinate(m.y))))
}
