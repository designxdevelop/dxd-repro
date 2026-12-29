import type { WebContents } from 'electron'
import type { DeliveryMode, WorkspaceFolder, WorkspaceState } from './types.ts'

const pages = /^\/(?:setup\/(?:codex|devices|repository|settings)|recordings\/(?:example|[\da-f-]{36}))?$/

/** A document must be a Repro route on the local server. Media is never a document. */
export function isWorkspacePage(origin: string, target: string): boolean {
  const url = URL.parse(target)
  return !!url && url.protocol === 'http:' && url.origin === origin && !url.username && !url.password &&
    pages.test(url.pathname)
}

export function isVideoDownload(origin: string, target: string, filename: string): boolean {
  const url = URL.parse(target)
  if (!url || url.origin !== origin || url.username || url.password) return false
  // A failed transfer can be recovered by downloading the original browser blob.
  if (url.protocol === 'blob:') return /\.(mp4|mov|webm)$/i.test(filename)
  if (url.protocol === 'http:' && !url.search && /^\/api\/recordings\/[\da-f-]{36}\/original$/.test(url.pathname)) {
    return /^original\.(mp4|mov|webm|bin)$/.test(filename)
  }
  return url.protocol === 'http:' && /\.mp4$/i.test(filename) && url.search === '?download=1' &&
    (url.pathname === '/example.mp4' || /^\/api\/recordings\/[\da-f-]{36}\/video$/.test(url.pathname))
}

type Page = Pick<WebContents, 'getURL' | 'executeJavaScript' | 'loadURL'>

export async function navigateWorkspace(page: Page, origin: string, target: string) {
  if (!isWorkspacePage(origin, target)) throw new Error('Invalid workspace destination.')
  if (isWorkspacePage(origin, page.getURL())) {
    // A handled request includes declining to leave an unsaved edit. Never force
    // a reload after a declined request or an exception in the navigation hook.
    const handled = await page.executeJavaScript('window.reproNavigate?.(' + JSON.stringify(target) + ')')
    if (handled === true) return
  }
  await page.loadURL(target)
}

// A project name can be reused. Only restore a Codex destination if the original
// connection is still present and ready, including its optional review feature.
export function savedDelivery(ws: WorkspaceState, project: string, saved?: string): DeliveryMode {
  if (!ws.media) return 'draft'
  if (saved === 'mcp') return 'mcp'
  const repo = ws.repositories?.find(r => r.project === project && r.id === saved)
  return ws.localAgent === 'ready' && repo && (!repo.astra || ws.astra) ? 'codex' : 'draft'
}

export function suggestWorkspaces(paths: string[], existing: string[]): WorkspaceFolder[] {
  const names = new Set(existing.map(name => name.toLowerCase()))
  return paths.map(repo => {
    const base = repo.split(/[\\/]/).filter(Boolean).at(-1)?.trim() || 'Project'
    let project = base.slice(0, 100)
    for (let suffix = 2; names.has(project.toLowerCase()); suffix++) {
      const number = ' ' + suffix
      project = base.slice(0, 100 - number.length) + number
    }
    names.add(project.toLowerCase())
    return { repo, project }
  })
}
