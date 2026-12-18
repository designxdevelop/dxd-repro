import { execFile, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join } from 'node:path'

const winExts = ['.exe', '.cmd', '.bat', '.com']

function isWinBatch(file: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)
}

function cmdQuote(arg: string): string {
  if (/[\r\n\0]/.test(arg)) throw new Error('Invalid argument for child process.')
  if (!arg.length || /[\s"&|<>^()%!;=,]/.test(arg)) {
    return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
  }
  return arg
}

/** Resolve an executable on PATH (preferring runnable Windows extensions over POSIX shims). */
export function findExecutable(name: string): string | undefined {
  if (!name || /[\r\n\0]/.test(name)) return undefined
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const bases = isAbsolute(name)
    ? [name]
    : pathEnv.split(delimiter).filter(isAbsolute).map(dir => join(dir, name))

  let candidates = bases
  if (process.platform === 'win32') {
    const ext = extname(name).toLowerCase()
    const pathext = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map(item => item.trim().toLowerCase())
      .filter(Boolean)
    const allowed = new Set([...winExts, ...pathext])
    if (ext && allowed.has(ext)) {
      candidates = bases
    } else {
      const order = [...winExts, ...pathext.filter(item => !winExts.includes(item))]
      candidates = bases.flatMap(base => order.map(suffix => base + suffix))
    }
  }

  return candidates.find(candidate => {
    try {
      if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

/** Prepare a child command so .cmd/.bat shims run cleanly without Node shell: true pitfalls. */
export function resolveCommand(
  binary: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (/[\r\n\0]/.test(binary) || args.some(arg => /[\r\n\0]/.test(arg))) {
    throw new Error('Invalid argument for child process.')
  }
  if (!isWinBatch(binary)) return { file: binary, args }
  const command = [binary, ...args].map(cmdQuote).join(' ')
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', '"' + command + '"'],
    windowsVerbatimArguments: true,
  }
}

export function execCommand(
  binary: string,
  args: string[],
  options: ExecFileOptions & { encoding?: BufferEncoding | 'buffer' } = {},
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const resolved = resolveCommand(binary, args)
  return new Promise((resolve, reject) => {
    let onAbort: (() => void) | undefined
    const child = execFile(resolved.file, resolved.args, {
      windowsHide: true,
      ...options,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }, (error, stdout, stderr) => {
      if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort)
      if (error) {
        Object.assign(error, { stdout, stderr })
        reject(error)
      } else {
        resolve({ stdout, stderr })
      }
    })
    if (options.signal && process.platform === 'win32') {
      onAbort = () => killProcessTree(child, 'SIGKILL')
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export function spawnCommand(binary: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  const resolved = resolveCommand(binary, args)
  return spawn(resolved.file, resolved.args, {
    windowsHide: true,
    ...options,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  })
}

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM', detached = false) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
      }
      child.kill(signal)
    } else if (detached) {
      process.kill(-child.pid, signal)
    } else {
      child.kill(signal)
    }
  } catch { /* already exited */ }
}
