// All edits use the original recording's timeline. Coordinates are fractions
// of the decoded picture and exclude any letterboxing in the preview.
export type TimeRange = { startMs: number; endMs: number }
export type Mask = TimeRange & { x: number; y: number; width: number; height: number }
export type Redaction = TimeRange & { masks: Mask[]; mutes: TimeRange[] }

export const MAX_MASKS = 12
export const MAX_MUTES = 16

const timeKeys = ['startMs', 'endMs']
const maskKeys = [...timeKeys, 'x', 'y', 'width', 'height']

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function validRange(value: Record<string, unknown>, durationMs: number): value is Record<string, unknown> & TimeRange {
  const { startMs, endMs } = value
  return typeof startMs === 'number' && Number.isSafeInteger(startMs) && startMs >= 0 &&
    typeof endMs === 'number' && Number.isSafeInteger(endMs) && endMs > startMs && endMs <= durationMs
}

function fits(start: unknown, size: unknown) {
  return typeof start === 'number' && typeof size === 'number' && start >= 0 &&
    start + size > start && start + size <= 1
}

export function redactionError(value: unknown, media: { durationMs: number; hasAudio: boolean }): string | null {
  if (!fields(value, [...timeKeys, 'masks', 'mutes']) || !validRange(value, media.durationMs)) {
    return 'Choose a start and end within the recording.'
  }
  const { masks, mutes, startMs, endMs } = value
  if (!Array.isArray(masks) || masks.length > MAX_MASKS) return `Use up to ${MAX_MASKS} masks.`
  if (!Array.isArray(mutes) || mutes.length > MAX_MUTES) return `Use up to ${MAX_MUTES} muted sections.`
  if (!media.hasAudio && mutes.length) return 'This recording has no audio to mute.'
  for (const mask of masks) {
    if (!fields(mask, maskKeys) || !validRange(mask, media.durationMs) ||
      !fits(mask.x, mask.width) || !fits(mask.y, mask.height)) {
      return 'Keep each mask inside the picture and its time range within the recording.'
    }
  }
  for (const mute of mutes) {
    if (!fields(mute, timeKeys) || !validRange(mute, media.durationMs)) {
      return 'Choose a muted section within the recording.'
    }
  }
  if (!startMs && endMs === media.durationMs && !masks.length && !mutes.length) {
    return 'Trim the clip, add a mask or mute audio first.'
  }
  return null
}
