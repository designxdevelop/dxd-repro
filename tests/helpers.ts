import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'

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
