import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Connection } from '../shared/types.ts'
import { isLoopback } from './access.ts'
import { execCommand } from './exec.ts'
import { RequestError, type Store } from './store.ts'

const root = resolve(import.meta.dirname, '..')
const script = join(root, 'scripts', 'install-plugin.mjs')
const bundledDesktop = (process.platform === 'darwin' && process.execPath === resolve(root, '../../Helpers/node'))
  || (process.platform === 'linux' && process.execPath === resolve(root, '../helpers/node'))
  || (process.platform === 'win32' && process.execPath.toLowerCase() === resolve(root, '../helpers/node.exe').toLowerCase())
const fallback = bundledDesktop
  ? 'Check the Codex CLI and retry from the desktop app you originally used to install Repro.'
  : 'Run npm run plugin:install in your original Repro checkout to set up Codex manually.'

// One local Codex profile is shared across projects and workspace instances.
let installing = false

export function pluginSetup(hosted: boolean, canRunCodex: boolean): 'available' | 'configured' | 'manual' {
  if (hosted || !canRunCodex) return 'manual'
  try {
    const file = join(homedir(), '.config', 'repro', 'connection.json')
    // Only the installer handles credentials. Never follow a dangling link here.
    if (lstatSync(file, { throwIfNoEntry: false })) return 'configured'
    return 'available'
  } catch {
    return 'manual'
  }
}

function installerEnv(key: string, origin: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: homedir(),
    PATH: (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter),
    REPRO_TOKEN: key,
    REPRO_URL: origin + '/mcp',
    REPRO_LOCAL_INSTALL: '1',
  }
  const names = [
    'USER', 'LANG', 'CODEX_HOME', 'TMPDIR', 'TEMP', 'TMP',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR',
  ]
  for (const name of names) {
    if (process.env[name]) env[name] = process.env[name]
  }
  if (process.platform === 'win32' && !env.USERPROFILE) env.USERPROFILE = homedir()
  return env
}

export class PluginInstaller {
  constructor(private store: Store, private hosted: boolean, private canRunCodex: boolean | (() => boolean)) {}

  get state() {
    const ready = typeof this.canRunCodex === 'function' ? this.canRunCodex() : this.canRunCodex
    return pluginSetup(this.hosted, ready)
  }

  async install(project: string | null, origin: string, confirmReplace = false): Promise<Connection> {
    const url = URL.parse(origin)
    if (this.hosted || !url || url.origin !== origin || !isLoopback(url.hostname)
      || !['http:', 'https:'].includes(url.protocol)) {
      throw new RequestError(403, 'Install the plugin from a local Repro workspace.')
    }
    if (project !== null && (!project || !this.store.projects().includes(project))) {
      throw new RequestError(400, 'Choose an existing project.')
    }
    if (installing) throw new RequestError(409, 'A Codex plugin installation is already running.')
    const state = this.state
    if (state === 'manual') throw new RequestError(503, 'Check your Codex CLI installation. ' + fallback)
    if ((state === 'configured') !== confirmReplace) {
      throw new RequestError(409, 'The saved Codex connection changed. Refresh Repro before continuing.')
    }

    const { connection, key } = this.store.connect('Codex plugin', project)
    installing = true
    try {
      // The installer verifies the new key through this server, then writes it privately.
      // Allow its MCP handshake and three bounded Codex commands to finish before our hard stop.
      await execCommand(process.execPath, confirmReplace ? [script, '--replace'] : [script], {
        cwd: root, env: installerEnv(key, origin),
        timeout: 200_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024,
      })
      const current = this.store.connections().find(item => item.id === connection.id)
      if (!current || this.state !== 'configured') throw new Error('Incomplete setup')
      return current
    } catch (error) {
      // Child diagnostics, including Node startup errors, must never reach the browser or logs.
      this.store.revoke(connection.id)
      if (error instanceof Error && 'code' in error && error.code === 3) {
        throw new RequestError(409, 'The saved connection uses another workspace URL. Use the original installer with --replace to switch workspaces.')
      }
      throw new RequestError(502, 'Codex plugin setup failed. ' + fallback)
    } finally {
      installing = false
    }
  }
}
