import type { DesktopSource } from './types.ts'

// Require a Wayland socket and respect explicit X11 sessions. Never infer a
// screen selection from the number of monitors or a particular desktop name.
export function usesPortal(env: NodeJS.ProcessEnv, ozone: string) {
  return !!env.WAYLAND_DISPLAY && env.XDG_SESSION_TYPE !== 'x11' && ozone !== 'x11'
}

// Opening desktopCapturer.getSources here would create a separate PipeWire
// session and prompt twice. Chromium delegates this request to the portal.
export const portalRequest = { id: 'screen:0:0', name: 'Choose screen or window' }

type Source = { id: string; name: string; thumbnail: { isEmpty(): boolean; toDataURL(): string } }

export function screenChoices(sources: Source[], previews: boolean): DesktopSource[] {
  return sources.filter(src => src.name !== 'Repro').map(src => ({
    id: src.id,
    name: src.name || 'Selected screen or window',
    kind: src.id.startsWith('screen:') ? 'screen' : 'window',
    thumbnail: previews && !src.thumbnail.isEmpty() ? src.thumbnail.toDataURL() : '',
  }))
}
