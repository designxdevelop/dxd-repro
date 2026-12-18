import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Repository, WorkspaceState } from './types.ts'
import { appDataRoot } from './prefs.ts'

export class WorkspaceAuthError extends Error {}

const ENV_ALLOWLIST = [
  'COMPUTERNAME', 'USERNAME', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
  'ProgramFiles', 'ProgramFiles(x86)', 'CODEX_HOME',
  'REPRO_PASSWORD', 'REPRO_DATA_DIR', 'REPRO_CODEX_BIN', 'REPRO_OPENAI_API_KEY',
  'REPRO_WHISPER_BIN', 'REPRO_WHISPER_MODEL', 'REPRO_DEVICE_HOST', 'REPRO_DEVICE_PORT',
]

export class WorkspaceRuntime {
  readonly origin: string
  readonly resourcesDir: string
  readonly supportDir: string
  private child: ChildProcess | null = null
  private sessionCookie: string | null = null

  constructor(options: { origin?: string; resourcesDir: string; supportDir?: string }) {
    this.origin = options.origin ?? 'http://127.0.0.1:4319'
    this.resourcesDir = resolve(options.resourcesDir)
    this.supportDir = resolve(options.supportDir ?? appDataRoot())
  }

  get managed(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  static searchPath(helpersDir: string, supportDir = appDataRoot(), currentPath = process.env.PATH ?? '', home = homedir()): string {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const places = [
      helpersDir,
      join(supportDir, 'Tools', 'scrcpy-win64-v5.1'),
      join(localAppData, 'Programs', 'nodejs'),
      join(appData, 'npm'),
      join(programFiles, 'nodejs'),
      join(programFiles, 'Git', 'cmd'),
      join(home, '.local', 'bin'),
      ...currentPath.split(delimiter),
    ]
    const seen = new Set<string>()
    const result: string[] = []
    for (const entry of places) {
      const clean = entry.trim()
      if (!clean || clean.includes('"')) continue
      const key = process.platform === 'win32' ? clean.toLowerCase() : clean
      if (seen.has(key)) continue
      seen.add(key)
      result.push(clean)
    }
    return result.join(delimiter)
  }

  browserURL(path = '', project?: string, extraQuery: Record<string, string> = {}): string {
    const url = new URL(path.startsWith('/') ? path : '/' + path, this.origin)
    if (project) url.searchParams.set('project', project)
    for (const [key, value] of Object.entries(extraQuery)) {
      url.searchParams.set(key, value)
    }
    return url.toString()
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...extra,
      ...(this.sessionCookie ? { Cookie: this.sessionCookie } : {}),
    }
  }

  async fetchWorkspace(): Promise<WorkspaceState> {
    const response = await fetch(this.origin + '/api/workspace', {
      headers: this.headers(),
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw new Error('Workspace returned HTTP ' + response.status)
    const data = await response.json() as WorkspaceState
    if (!data.authenticated) throw new WorkspaceAuthError('Sign in to your workspace.')
    return data
  }

  async login(password: string): Promise<void> {
    const response = await fetch(this.origin + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repro': '1' },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error || 'Could not unlock workspace.')
    }
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) this.sessionCookie = setCookie.split(';')[0]
  }

  async connect(): Promise<WorkspaceState> {
    try {
      return await this.fetchWorkspace()
    } catch (error) {
      if (error instanceof WorkspaceAuthError) throw error
      if (!this.managed) this.launch()
      for (let i = 0; i < 60; i++) {
        await delay(150)
        try {
          return await this.fetchWorkspace()
        } catch (pollError) {
          if (pollError instanceof WorkspaceAuthError) throw pollError
          if (!this.managed) break
        }
      }
      throw new Error('Could not start the local workspace. Check port 4319 and your Repro settings.')
    }
  }

  private launch() {
    const helpers = join(this.resourcesDir, 'helpers')
    const workspace = join(this.resourcesDir, 'workspace')
    const nodeExe = join(helpers, process.platform === 'win32' ? 'node.exe' : 'node')
    if (!existsSync(nodeExe)) {
      throw new Error('Open the packaged Repro app or start the local web server first.')
    }
    const envFile = join(this.supportDir, '.env')
    const env: NodeJS.ProcessEnv = {}
    for (const key of ENV_ALLOWLIST) {
      if (process.env[key]) env[key] = process.env[key]
    }
    const parsedOrigin = new URL(this.origin)
    env.PATH = WorkspaceRuntime.searchPath(helpers, this.supportDir)
    env.HOST = parsedOrigin.hostname
    env.PORT = parsedOrigin.port || '4319'

    const child = spawn(nodeExe, ['--env-file-if-exists=' + envFile, 'server/index.mjs', '--managed'], {
      cwd: workspace,
      env,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    child.once('exit', () => {
      if (this.child === child) this.child = null
    })
    this.child = child
  }

  async savePreferences(
    patch: { project?: string; delivery?: Record<string, string> },
    workspaceId: string,
  ): Promise<void> {
    await fetch(this.origin + '/api/preferences', {
      method: 'PATCH',
      headers: this.headers({
        'Content-Type': 'application/json',
        'X-Repro': '1',
        'X-Repro-Workspace': workspaceId,
      }),
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(5000),
    })
  }

  async connectRepository(input: {
    project: string
    repo: string
    apply: boolean
    allowDirty: boolean
    astra: boolean
    workspaceId: string
  }): Promise<Repository> {
    const response = await fetch(this.origin + '/api/repositories', {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/json',
        'X-Repro': '1',
        'X-Repro-Workspace': input.workspaceId,
      }),
      body: JSON.stringify({
        project: input.project,
        repo: input.repo,
        apply: input.apply,
        allowDirty: input.allowDirty,
        astra: input.astra,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    const payload = await response.json().catch(() => ({})) as Repository & { error?: string }
    if (!response.ok) throw new Error(payload.error || 'Could not connect repository.')
    return payload
  }

  async request(path: string, init: RequestInit = {}, workspaceId?: string): Promise<Response> {
    const headers = this.headers({
      ...(init.headers as Record<string, string> | undefined),
      ...(workspaceId ? { 'X-Repro-Workspace': workspaceId } : {}),
    })
    return fetch(this.origin + path, { ...init, headers })
  }

  async installAndroidTools(): Promise<void> {
    const helpers = join(this.resourcesDir, 'helpers')
    const workspace = join(this.resourcesDir, 'workspace')
    const nodeExe = join(helpers, process.platform === 'win32' ? 'node.exe' : 'node')
    if (!existsSync(nodeExe)) throw new Error('Bundled Node runtime was not found.')
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    await new Promise<void>((resolveInstall, rejectInstall) => {
      execFile(nodeExe, ['scripts/setup-android-usb.mjs'], {
        cwd: workspace,
        env,
        timeout: 15 * 60_000,
        windowsHide: true,
      }, error => {
        if (error) rejectInstall(new Error('Could not install Android USB tools. Check your internet connection.'))
        else resolveInstall()
      })
    })
  }

  close() {
    if (this.child) {
      try { this.child.stdin?.end() } catch { /* ignore */ }
      this.child = null
    }
  }
}
