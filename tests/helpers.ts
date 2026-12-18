import assert from 'node:assert/strict'
import { realpath as fsRealpath, realpathSync, writeFileSync } from 'node:fs'
import { stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { promisify } from 'node:util'

const realpathNative = promisify(fsRealpath.native)
const cleanups = new WeakMap<TestContext, Array<() => unknown | Promise<unknown>>>()

/** Canonicalize a path natively (expanding Windows 8.3 short names and junctions). */
export function canonicalPath(path: string): Promise<string> {
  return realpathNative(path)
}

/** Synchronous variant of canonicalPath for synchronous test fixtures. */
export function canonicalPathSync(path: string): string {
  return realpathSync.native(path)
}

/** Register a per-test cleanup callback guaranteed to run in LIFO order even if an earlier hook throws. */
export function cleanup(t: TestContext, fn: () => unknown | Promise<unknown>) {
  let stack = cleanups.get(t)
  if (!stack) {
    stack = []
    cleanups.set(t, stack)
    t.after(async () => {
      let firstError: unknown
      while (stack!.length) {
        const next = stack!.pop()!
        try {
          await next()
        } catch (error) {
          firstError ??= error
        }
      }
      if (firstError !== undefined) throw firstError
    })
  }
  stack.push(fn)
}

/** Write a Node executable stub that runs cleanly on both POSIX and Windows. */
export function writeNodeStub(dir: string, name: string, jsBody: string): string {
  if (process.platform === 'win32') {
    const script = join(dir, name + '.cjs')
    const cmd = join(dir, name + '.cmd')
    writeFileSync(script, jsBody, 'utf8')
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
    return cmd
  }
  const target = join(dir, name)
  writeFileSync(target, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o700 })
  return target
}

/** Check POSIX permissions where supported (Windows ACLs do not map to Unix modes). */
export async function assertPrivateMode(path: string, expected = 0o600) {
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, expected)
  }
}

/** Create a file symlink; returns false on Windows when unprivileged symlink creation returns EPERM. */
export async function trySymlinkFile(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath)
    return true
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false
    throw error
  }
}

/** Preserve Windows OS variables needed for child processes when tests replace process.env. */
export function winBaseEnv(): Record<string, string> {
  if (process.platform !== 'win32') return {}
  const out: Record<string, string> = {}
  for (const name of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[name]) out[name] = process.env[name]!
  }
  return out
}
