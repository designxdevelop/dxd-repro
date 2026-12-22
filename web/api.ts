import { useCallback, useEffect, useRef, useState } from 'react'
import { agentActive, type Workspace } from '../shared/types.ts'

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(
  path: string, method = 'GET', body?: unknown, signal?: AbortSignal, workspaceId?: string,
): Promise<T> {
  if (path.startsWith('uploads/') && !workspaceId?.trim()) {
    throw new ApiError(409, 'Could not verify the original workspace.')
  }
  const binary = body instanceof Blob
  const response = await fetch('/api/' + path, {
    method, signal: signal ?? AbortSignal.timeout(30_000), cache: 'no-store',
    // WebKit can send a null Origin for mutations under the document's no-referrer policy.
    mode: 'same-origin', referrerPolicy: 'same-origin', redirect: 'error',
    headers: {
      'X-Repro': '1', ...(workspaceId ? { 'X-Repro-Workspace': workspaceId } : {}),
      ...(!body ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
    },
    body: binary ? body : body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (response.status === 204) return undefined as T
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new ApiError(response.status, data?.error ?? 'Repro could not complete this request.')
  return data as T
}

export function message(error: unknown) {
  if (error instanceof ApiError) return error.message
  return 'Could not reach Repro. Check your connection and try again.'
}

export function useWorkspace() {
  const [workspace, set] = useState<Workspace>()
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++sequence.current
    try {
      const data = await api<Workspace>('workspace')
      if (current === sequence.current) {
        set(data)
        setError('')
      }
      return data
    } catch (error) {
      if (current === sequence.current) setError(message(error))
    }
  }, [])
  const busy = workspace?.recordings?.some(r => agentActive(r) || r.status === 'processing' || r.transcriptState === 'pending')
  useEffect(() => {
    void refresh()
    const check = () => { if (!document.hidden) void refresh() }
    const timer = window.setInterval(check, busy ? 1300 : 8000)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    window.addEventListener('focus', check)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      window.removeEventListener('focus', check)
    }
  }, [refresh, busy])
  return { workspace, refresh, error }
}

export function time(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
}

export function titleFor(date = new Date()) {
  return 'Recording · ' + date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

export function readSetting<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem('repro:' + key) ?? 'null') ?? fallback } catch { return fallback }
}

export function saveSetting(key: string, value: unknown) {
  try { localStorage.setItem('repro:' + key, JSON.stringify(value)) } catch { /* private browsing */ }
}
