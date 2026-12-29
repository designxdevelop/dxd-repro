import type { Recording } from './types.ts'

// Prefer user-marked evidence in each third, with a representative frame as fallback.
export function previewTimes(item: Pick<Recording, 'durationMs' | 'markers'>) {
  const { durationMs, markers } = item
  const count = Math.min(3, Math.ceil(durationMs / 1000))
  return Array.from({ length: count }, (_, index) => {
    const marker = markers.find(({ atMs }) => Math.floor(atMs * count / durationMs) === index)
    return marker?.atMs ?? Math.floor((index + 0.5) * durationMs / count)
  })
}
