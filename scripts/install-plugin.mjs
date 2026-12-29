import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, accessSync, realpath as fsRealpath, statSync } from 'node:fs'
import { link, lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import manifest from '../plugins/repro/plugin.json' with { type: 'json' }

const realpath = promisify(fsRealpath.native)

const root = resolve(import.meta.dirname, '..')
const directory = join(homedir(), '.config', 'repro')
const file = join(directory, 'connection.json')
const marketplace = 'repro-local'
const plugin = 'repro@repro-local'
const defaultUrl = 'http://127.0.0.1:4319/mcp'
const keyPattern = /^rp_[a-zA-Z0-9_-]{43}$/
const macNode = resolve(root, '../../Helpers/node')
const winNode = resolve(root, '../helpers/node.exe')
const bundledMac = process.platform === 'darwin' && process.execPath === macNode && isMacNode(macNode)
const bundledWin = process.platform === 'win32' && process.execPath.toLowerCase() === winNode.toLowerCase() && isWinNode(winNode)
const bundledLinux = process.platform === 'linux' && process.execPath === resolve(root, '../helpers/node')
const help = `Usage: npm run plugin:install [-- --replace]

Start Repro, then run this command in a terminal. Paste a connection key
at the hidden prompt or set REPRO_TOKEN in the environment. Never pass
the key as an argument. REPRO_URL defaults to ${defaultUrl}.

Rerun to refresh the Codex plugin using ~/.config/repro/connection.json.
Set REPRO_URL explicitly when replacing a custom connection.
  --replace  Supply a new key to change this connection.
  --help     Show this help and exit.`

// Never surface SDK responses, child process logs, or exceptions containing credentials.
class SetupError extends Error {}
class DifferentEndpoint extends SetupError {}

function isMacNode(value) {
  return typeof value === 'string' && /^\/[^\r\n\0]+\.app\/Contents\/Helpers\/node$/.test(value)
    && resolve(value) === value
}

function isWinNode(value) {
  return typeof value === 'string' && /^[A-Za-z]:\\[^\r\n\0"]+[\\/]resources[\\/]helpers[\\/]node\.exe$/i.test(value)
    && resolve(value).toLowerCase() === value.toLowerCase()
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function endpoint(value) {
  const url = URL.parse(value)
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp') {
    throw new SetupError('REPRO_URL must be an HTTPS or loopback HTTP endpoint at /mcp without credentials, query or fragment.')
  }
  return url.origin + '/mcp'
}

async function promptKey(url) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new SetupError('Run in an interactive terminal or supply REPRO_TOKEN in the environment.')
  }
  const muted = new Writable({ write(_text, _encoding, done) { done() } })
  const input = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 })
  const abort = new AbortController()
  input.on('SIGINT', () => abort.abort())
  input.on('close', () => abort.abort())
  try {
    process.stderr.write(`Repro key for ${new URL(url).origin} (hidden): `)
    return (await input.question('', { signal: abort.signal })).trim()
  } catch {
    throw new SetupError('Installation canceled.')
  } finally {
    input.close()
    process.stderr.write('\n')
  }
}

async function savedConnection() {
  const privateToUser = (stat, mode) => !process.getuid || ((stat.mode & 0o777) === mode && stat.uid === process.getuid())
  try {
    const folder = await lstat(directory)
    if (!folder.isDirectory() || !privateToUser(folder, 0o700)) {
      throw new SetupError('Use a private ~/.config/repro directory owned by your user (mode 0700).')
    }
    const entry = await lstat(file)
    if (entry.isSymbolicLink()) throw new Error()
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || !privateToUser(stat, 0o600) || stat.nlink !== 1 || stat.size > 8192) throw new Error()
      const saved = JSON.parse(await handle.readFile('utf8'))
      const extraKeys = Number(isMacNode(saved.macNode)) + Number(isWinNode(saved.winNode))
      if (Object.keys(saved).length !== 2 + extraKeys || typeof saved.url !== 'string'
        || typeof saved.token !== 'string' || !keyPattern.test(saved.token)) throw new Error()
      return { url: endpoint(saved.url), token: saved.token, macNode: saved.macNode, winNode: saved.winNode }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    if (error instanceof SetupError) throw error
    throw new SetupError('Refusing to overwrite an unsafe or unrecognized ~/.config/repro/connection.json.')
  }
}

async function save(connection, previous) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const current = await savedConnection()
  if (current?.url !== previous?.url || current?.token !== previous?.token || current?.macNode !== previous?.macNode || current?.winNode !== previous?.winNode) {
    throw new SetupError('The connection changed during setup. Run the installer again.')
  }
  if (previous?.url === connection.url && previous.token === connection.token && previous.macNode === connection.macNode && previous.winNode === connection.winNode) return
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(connection) + '\n', { flag: 'wx', mode: 0o600 })
    // A first install must never replace an existing file, even on concurrent installs.
    if (previous) await rename(temporary, file)
    else await link(temporary, file)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

async function verify({ url, token }) {
  const client = new Client({ name: 'repro-installer', version: manifest.version })
  const signal = AbortSignal.timeout(10_000)
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([signal, init.signal]) }),
  })
  try {
    await client.connect(transport, { signal })
    const { tools } = await client.listTools(undefined, { signal })
    const required = ['open_repro', 'list_feedback', 'get_feedback', 'update_feedback']
    if (client.getServerVersion()?.name !== 'repro' || !required.every(name => tools.some(tool => tool.name === name))) {
      throw new SetupError('The endpoint does not provide the Repro inbox and feedback tools. Check REPRO_URL and update Repro.')
    }
  } catch (error) {
    if (error instanceof SetupError) throw error
    throw new SetupError('Could not verify Repro. Start the server and check the URL and key. Use --replace to change a saved key.')
  } finally {
    await client.close().catch(() => {})
  }
}

function findCodex(pathValue) {
  const winExts = ['.exe', '.cmd', '.bat', '.com']
  const dirs = (pathValue ?? '').split(delimiter).filter(isAbsolute)
  const candidates = process.platform === 'win32'
    ? dirs.flatMap(dir => winExts.map(ext => join(dir, 'codex' + ext)))
    : dirs.map(dir => join(dir, 'codex'))
  return candidates.find(candidate => {
    try {
      if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

async function codex(...args) {
  const env = {}
  const names = [
    'PATH', 'HOME', 'USER', 'LANG', 'CODEX_HOME', 'TMPDIR', 'TEMP', 'TMP',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR',
  ]
  for (const name of names) {
    if (process.env[name]) env[name] = process.env[name]
  }
  if (process.platform === 'win32' && !env.USERPROFILE) env.USERPROFILE = homedir()
  const binary = findCodex(env.PATH ?? process.env.Path)
  if (!binary) throw new SetupError('Install the Codex CLI and make sure codex is on PATH.')
  try {
    let result
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary)) {
      const quote = value => {
        if (/[\r\n\0]/.test(value)) throw new Error('Invalid argument')
        return !value.length || /[\s"&|<>^()%!;=,]/.test(value)
          ? '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
          : value
      }
      const line = [binary, 'plugin', ...args, '--json'].map(quote).join(' ')
      result = await promisify(execFile)(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + line + '"'], {
        cwd: root, env, timeout: 60_000, windowsHide: true, windowsVerbatimArguments: true,
      })
    } else {
      result = await promisify(execFile)(binary, ['plugin', ...args, '--json'], {
        cwd: root, env, timeout: 60_000, windowsHide: true,
      })
    }
    return JSON.parse(result.stdout)
  } catch (error) {
    if (error.code === 'ENOENT') throw new SetupError('Install the Codex CLI and make sure codex is on PATH.')
    throw new SetupError(`Codex plugin ${args[0]} failed. Check your Codex CLI version and marketplace configuration.`)
  }
}

async function install() {
  const { marketplaces } = await codex('marketplace', 'list')
  if (!Array.isArray(marketplaces)) throw new SetupError('Unexpected Codex marketplace list. Update the Codex CLI.')
  const sameRoot = async path => {
    if (typeof path !== 'string') return false
    const real = await realpath(path).catch(() => null)
    return typeof real === 'string' && samePath(real, root)
  }
  // Permit a previously packaged desktop installation as a local source.
  // Any other source stays untouched.
  const otherApp = path => typeof path === 'string' && (
    (bundledMac && /^\/.+\.app\/Contents\/Resources\/Workspace$/.test(path))
    || (bundledLinux && /^\/.+\/repro-desktop\/resources\/workspace$/.test(path))
    || (bundledWin && /[\\/]resources[\\/]workspace$/i.test(path))
  )
  for (const entry of marketplaces.filter(entry => entry.name === marketplace)) {
    const source = entry.marketplaceSource
    if (!await sameRoot(entry.root) || (source && (source.sourceType !== 'local' || !await sameRoot(source.source)))) {
      if (!otherApp(entry.root) || (source && (source.sourceType !== 'local' || !otherApp(source.source)))) {
        throw new SetupError('Codex already uses repro-local from another source. Check your marketplaces before installing.')
      }
      await codex('marketplace', 'remove', marketplace)
    }
  }
  // The list can include auto-discovered checkouts. Register explicitly even on refresh.
  const added = await codex('marketplace', 'add', root)
  if (added.marketplaceName !== marketplace || !await sameRoot(added.installedRoot)) {
    throw new SetupError('Codex returned a different marketplace. Stopped before plugin installation.')
  }
  const installed = await codex('add', plugin)
  if (installed.pluginId !== plugin) throw new SetupError('Codex did not confirm the Repro plugin installation.')
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(help)
  const replace = args.length === 1 && args[0] === '--replace'
  if (args.length && !replace) throw new SetupError(help)
  const saved = await savedConnection()
  const supplied = process.env.REPRO_TOKEN?.trim()
  if (saved && saved.url !== defaultUrl && (supplied || replace) && !process.env.REPRO_URL) {
    throw new SetupError('Set REPRO_URL explicitly before supplying a key for a saved custom connection.')
  }
  const url = endpoint(process.env.REPRO_URL ?? saved?.url ?? defaultUrl)
  // Only a person running the original installer in a terminal can move a saved
  // credential to a different workspace. The local UI cannot replace a remote pair.
  if (replace && process.env.REPRO_LOCAL_INSTALL === '1' && saved?.url !== url) {
    throw new DifferentEndpoint('The saved connection belongs to a different endpoint. Use the original installer to change workspaces.')
  }
  if (saved && !replace && (url !== saved.url || (supplied && supplied !== saved.token))) {
    throw new SetupError('A different Repro connection is saved. Use --replace with a fresh key to change it.')
  }
  const token = supplied || (!replace && saved?.token) || await promptKey(url)
  if (!keyPattern.test(token)) throw new SetupError('Paste a valid Repro connection key.')
  const connection = { url, token, ...(bundledMac && { macNode }), ...(bundledWin && { winNode }) }
  await verify(connection)
  await install()
  await save(connection, saved)
  console.log('Installed Repro for Codex. Start a new Codex session and ask “Open my Repro inbox.”')
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof SetupError ? error.message : 'Plugin setup failed. Check access to ~/.config/repro and try again.')
  process.exitCode = error instanceof DifferentEndpoint ? 3 : 1
}
