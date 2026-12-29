import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CaptureSource, SendMode } from './types.ts'
import { linuxDataRoot } from '../../shared/linux.ts'

export function appDataRoot(env = process.env): string {
  if (process.platform === 'linux') return linuxDataRoot(env)
  return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Repro')
}

export interface DesktopPrefs {
  sendMode: SendMode
  source: CaptureSource
  microphone: boolean
  systemAudio: boolean
  workspaces: Record<string, { project?: string; delivery?: Record<string, string> }>
}

const defaults: DesktopPrefs = {
  sendMode: 'countdown',
  source: 'display',
  microphone: true,
  systemAudio: false,
  workspaces: {},
}

export class PrefsStore {
  private readonly file: string
  private data: DesktopPrefs

  constructor(root = appDataRoot()) {
    this.file = join(root, 'desktop-prefs.json')
    this.data = this.load()
  }

  private load(): DesktopPrefs {
    try {
      if (!existsSync(this.file)) return structuredClone(defaults)
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<DesktopPrefs>
      return {
        sendMode: raw.sendMode === 'review' || raw.sendMode === 'immediate' ? raw.sendMode : 'countdown',
        source: raw.source === 'android' ? 'android' : 'display',
        microphone: typeof raw.microphone === 'boolean' ? raw.microphone : true,
        systemAudio: Boolean(raw.systemAudio),
        workspaces: raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {},
      }
    } catch {
      return structuredClone(defaults)
    }
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  get(): DesktopPrefs {
    return this.data
  }

  setSendMode(mode: SendMode) {
    this.data.sendMode = mode
    this.save()
  }

  setAudioAndSource(patch: Partial<Pick<DesktopPrefs, 'source' | 'microphone' | 'systemAudio'>>) {
    Object.assign(this.data, patch)
    this.save()
  }

  project(workspaceId = 'offline'): string | undefined {
    return this.data.workspaces[workspaceId]?.project
  }

  delivery(workspaceId: string, project: string): string | undefined {
    return this.data.workspaces[workspaceId]?.delivery?.[project]
  }

  setWorkspace(workspaceId: string, patch: DesktopPrefs['workspaces'][string]) {
    const previous = this.data.workspaces[workspaceId] ?? {}
    const next = {
      ...previous,
      ...(patch.project ? { project: patch.project } : {}),
      ...(patch.delivery ? { delivery: { ...previous.delivery, ...patch.delivery } } : {}),
    }
    if (JSON.stringify(previous) === JSON.stringify(next)) return
    this.data.workspaces[workspaceId] = next
    this.save()
  }
}
