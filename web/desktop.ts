import { useLayoutEffect } from 'react'
import { agentActive, type Workspace } from '../shared/types.ts'

// A presentation hint only. Desktop privileges and navigation stay in the native host.
export const desktop = location.hostname === '127.0.0.1' && /\bReproDesktop\/1\b/.test(navigator.userAgent)

declare global {
  interface Window {
    reproNavigate?: (url: string) => boolean
    reproHasPendingWork?: () => boolean
    reproChooseFolders?: (multiple: boolean) => Promise<string[]>
    webkit?: { messageHandlers?: {
      reproChooseFolders?: { postMessage: (multiple: boolean) => Promise<string[]> }
      reproSessionChanged?: { postMessage: (value: null) => Promise<void> }
    } }
  }
}

// The Mac menu has its own HTTP client. Signal the completed request,
// leaving the cookie itself in the platform's HttpOnly store.
export async function desktopSessionChanged() {
  if (desktop) await window.webkit?.messageHandlers?.reproSessionChanged?.postMessage(null).catch(() => {})
}

export function desktopFolderPicker() {
  if (!desktop) return
  const mac = window.webkit?.messageHandlers?.reproChooseFolders
  return mac ? (multiple: boolean) => mac.postMessage(multiple) : window.reproChooseFolders
}

export function useDesktopWindow(workspace: Workspace, hasEdits: () => boolean, open: (url: URL) => void) {
  useLayoutEffect(() => {
    if (!desktop) return
    window.reproNavigate = value => {
      const url = URL.parse(value)
      if (url?.origin === location.origin && !url.username && !url.password &&
          /^\/(?:setup\/(?:devices|repository|codex|settings)|recordings\/[\w-]+\/?)?$/.test(url.pathname)) open(url)
      // Always consume the host request, including rejected URLs and cancelled navigation.
      return true
    }
    window.reproHasPendingWork = () => hasEdits() || !!document.querySelector('dialog[open] form') ||
      workspace.recordings.some(item => agentActive(item) || item.status === 'processing' || item.transcriptState === 'pending')
    return () => {
      delete window.reproNavigate
      delete window.reproHasPendingWork
    }
  }, [workspace, hasEdits, open])
}
