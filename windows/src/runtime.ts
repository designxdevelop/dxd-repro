import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Cookies } from 'electron'
import type { ConnectInput, Repository, WorkspaceState } from './types.ts'
import { appDataRoot } from './prefs.ts'

export class WorkspaceAuthError extends Error {}

type WorkspaceCookies = () => Pick<Cookies, 'get' | 'set'>

const ENV_ALLOWLIST = [
  'COMPUTERNAME', 'USERNAME', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
  'ProgramFiles', 'ProgramFiles(x86)', 'CODEX_HOME',
  'USER', 'LANG', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'REPRO_PASSWORD', 'REPRO_DATA_DIR', 'REPRO_CODEX_BIN', 'REPRO_OPENAI_API_KEY',
  'REPRO_WHISPER_BIN', 'REPRO_WHISPER_MODEL', 'REPRO_DEVICE_HOST', 'REPRO_DEVICE_PORT',
]

export class WorkspaceRuntime {
  readonly origin: string
  readonly resourcesDir: string
  readonly supportDir: string
  private child: ChildProcess | null = null
  private sessionCookie: string | null = null
  private readonly cookies?: WorkspaceCookies
  private saving = Promise.resolve()

  constructor(options: { origin?: string; resourcesDir: string; supportDir?: string; cookies?: WorkspaceCookies }) {
    this.origin = options.origin ?? 'http://127.0.0.1:4319'
    this.resourcesDir = resolve(options.resourcesDir)
    this.supportDir = resolve(options.supportDir ?? appDataRoot())
    this.cookies = options.cookies
  }

  get managed(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  static searchPath(helpersDir: string, supportDir = appDataRoot(), currentPath = process.env.PATH ?? '', home = homedir()): string {
    if (process.platform === 'linux') {
      return [...new Set([helpersDir, join(home, '.local', 'bin'), ...currentPath.split(delimiter),
        '/usr/local/bin', '/usr/bin', '/bin'].filter(isAbsolute))].join(delimiter)
    }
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

  async fetchWorkspace(): Promise<WorkspaceState> {
    await this.saving
    const response = await this.request('/api/workspace', {
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw new Error('Workspace returned HTTP ' + response.status)
    const data = await response.json() as WorkspaceState
    if (!data.authenticated) throw new WorkspaceAuthError('Sign in to your workspace.')
    return data
  }

  async login(password: string): Promise<void> {
    const response = await this.request('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repro': '1' },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error || 'Could not unlock workspace.')
    }
    const value = response.headers.get('set-cookie')?.match(/^repro=([\w-]+);/)?.[1]
    if (!value) return
    if (this.cookies) {
      await this.cookies().set({ url: this.origin, name: 'repro', value, httpOnly: true, path: '/', sameSite: 'strict' })
    } else {
      this.sessionCookie = 'repro=' + value
    }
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
    child.once('error', () => {
      if (this.child === child) this.child = null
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
    // A fast sequence of project changes must not land out of order.
    const write = this.saving.then(async () => {
      const response = await this.request('/api/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Repro': '1' },
        body: JSON.stringify(patch),
        signal: AbortSignal.timeout(5000),
      }, workspaceId)
      if (!response.ok) throw new Error('Could not sync workspace preferences.')
    })
    this.saving = write.catch(() => {})
    await write
  }

  async connectRepositories(input: ConnectInput, workspaceId: string): Promise<Repository[]> {
    const batch = 'workspaces' in input
    const response = await this.request(batch ? '/api/repositories/batch' : '/api/repositories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repro': '1' },
      body: JSON.stringify(batch ? input.workspaces : input),
      signal: AbortSignal.timeout(30_000),
    }, workspaceId)
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error || 'Could not connect to Repro.')
    }
    const data = await response.json() as Repository | Repository[]
    return Array.isArray(data) ? data : [data]
  }

  async request(path: string, init: RequestInit = {}, workspaceId?: string): Promise<Response> {
    // Keep sign-in and sign-out in sync without exposing credentials to either
    // renderer. Only the private workspace partition owns this session cookie.
    const headers = new Headers(init.headers)
    if (this.cookies) {
      const [cookie] = await this.cookies().get({ url: this.origin, name: 'repro' })
      if (cookie?.httpOnly) headers.set('Cookie', 'repro=' + cookie.value)
    } else if (this.sessionCookie) {
      headers.set('Cookie', this.sessionCookie)
    }
    if (workspaceId) headers.set('X-Repro-Workspace', workspaceId)
    return fetch(this.origin + path, { ...init, headers, redirect: 'error' })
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
