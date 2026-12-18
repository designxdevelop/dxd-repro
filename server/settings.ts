import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { WorkspacePreferences, WorkspaceSettingsView } from '../shared/types.ts'
import { nameSchema, RequestError } from './store.ts'

export type StoredSettings = {
  openaiApiKey?: string
  openAiTranscription?: boolean
  codexBin?: string
  activeProject?: string
  delivery?: Record<string, string>
}

const storedSchema = z.object({
  openaiApiKey: z.string().min(1).max(512).optional(),
  openAiTranscription: z.boolean().optional(),
  codexBin: z.string().min(1).max(1024).optional(),
  activeProject: nameSchema.optional(),
  delivery: z.record(z.string().min(1).max(128), z.string().min(1).max(128)).optional(),
})

export const settingsPatchSchema = z.strictObject({
  openaiApiKey: z.string().max(512).nullable().optional(),
  openAiTranscription: z.boolean().optional(),
  codexBin: z.string().max(1024).nullable().optional(),
})

export const preferencesPatchSchema = z.strictObject({
  project: nameSchema.optional(),
  delivery: z.record(z.string().min(1).max(128), z.string().min(1).max(128)).optional(),
})

const maxSettingsBytes = 16_384

/** Private workspace configuration stored at mode 0600 inside the workspace root. */
export class SettingsStore {
  private readonly file: string
  private data: StoredSettings

  constructor(private readonly root: string) {
    this.file = join(root, 'settings.json')
    this.data = this.read()
  }

  private read(): StoredSettings {
    try {
      const info = lstatSync(this.file)
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxSettingsBytes) {
        throw new RequestError(503, 'Check the workspace settings file and its permissions.')
      }
      const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.size > maxSettingsBytes || (process.getuid && (stat.mode & 0o077) !== 0)) {
          throw new RequestError(503, 'Check the workspace settings file and its permissions.')
        }
        return storedSchema.parse(JSON.parse(readFileSync(fd, 'utf8')))
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      if (error instanceof RequestError) throw error
      throw new RequestError(503, 'Could not read workspace settings.')
    }
  }

  private write(next: StoredSettings) {
    const existing = lstatSync(this.file, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new RequestError(503, 'Refusing to overwrite an unsafe workspace settings file.')
    }
    const temporary = join(this.root, `.settings-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temporary, this.file)
      this.data = next
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* ignore cleanup error */ }
      if (error instanceof RequestError) throw error
      throw new RequestError(500, 'Could not save workspace settings.')
    }
  }

  get(): Readonly<StoredSettings> {
    return this.data
  }

  view(envAstraKey?: string): WorkspaceSettingsView {
    return {
      openaiKeySource: this.data.openaiApiKey ? 'settings' : envAstraKey?.trim() ? 'env' : null,
      openAiTranscription: Boolean(this.data.openAiTranscription),
      codexBin: this.data.codexBin ?? '',
    }
  }

  preferences(workspaceId: string): WorkspacePreferences {
    return {
      workspaceId,
      ...(this.data.activeProject ? { project: this.data.activeProject } : {}),
      ...(this.data.delivery ? { delivery: { ...this.data.delivery } } : {}),
    }
  }

  updateSettings(raw: unknown) {
    const patch = settingsPatchSchema.parse(raw)
    const next: StoredSettings = { ...this.data }

    if (patch.openaiApiKey !== undefined) {
      if (patch.openaiApiKey === null || !patch.openaiApiKey.trim()) {
        delete next.openaiApiKey
      } else {
        const key = patch.openaiApiKey.trim()
        if (/[\s\p{C}]/u.test(key)) {
          throw new RequestError(400, 'Enter a valid OpenAI API key without spaces.')
        }
        next.openaiApiKey = key
        if (patch.openAiTranscription === undefined && this.data.openAiTranscription === undefined) {
          next.openAiTranscription = true
        }
      }
    }

    if (patch.openAiTranscription !== undefined) {
      next.openAiTranscription = patch.openAiTranscription
    }

    if (patch.codexBin !== undefined) {
      if (patch.codexBin === null || !patch.codexBin.trim()) {
        delete next.codexBin
      } else {
        const bin = patch.codexBin.trim()
        if (/[\p{C}]/u.test(bin)) {
          throw new RequestError(400, 'Enter a valid path or command name for Codex.')
        }
        next.codexBin = bin
      }
    }

    this.write(next)
  }

  updatePreferences(raw: unknown) {
    const patch = preferencesPatchSchema.parse(raw)
    const next: StoredSettings = { ...this.data }
    if (patch.project !== undefined) {
      next.activeProject = patch.project
    }
    if (patch.delivery !== undefined) {
      const merged = { ...this.data.delivery, ...patch.delivery }
      const entries = Object.entries(merged).slice(-100)
      next.delivery = Object.fromEntries(entries)
    }
    this.write(next)
  }
}
