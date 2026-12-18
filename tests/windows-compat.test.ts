import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { execCommand, findExecutable, resolveCommand } from '../server/exec.ts'
import { workspaceDir } from '../server/paths.ts'
import { writeNodeStub } from './helpers.ts'

test('resolveCommand quotes Windows batch arguments safely and rejects control characters', () => {
  assert.throws(() => resolveCommand('tool', ['bad\narg']), /Invalid argument/)
  assert.throws(() => resolveCommand('tool\0bad', []), /Invalid argument/)
  const plain = resolveCommand('/usr/bin/git', ['status', '--porcelain'])
  assert.equal(plain.file, '/usr/bin/git')
  assert.deepEqual(plain.args, ['status', '--porcelain'])
  if (process.platform === 'win32') {
    const wrapped = resolveCommand('C:\\Tools\\codex.cmd', ['-c', 'mcp_servers={}', 'two words'])
    assert.match(wrapped.file, /cmd\.exe$/i)
    assert.equal(wrapped.windowsVerbatimArguments, true)
    assert.deepEqual(wrapped.args.slice(0, 3), ['/d', '/s', '/c'])
    assert.match(wrapped.args[3], /"mcp_servers=\{\}"/)
    assert.match(wrapped.args[3], /"two words"/)
  }
})

test('writeNodeStub and findExecutable execute cleanly via PATH and direct paths', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-exec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prevPath = process.env.PATH
  process.env.PATH = dir
  t.after(() => { process.env.PATH = prevPath })

  const stub = writeNodeStub(dir, 'repro-probe', "console.log(JSON.stringify(process.argv.slice(2)))")
  // Also place a non-runnable extensionless POSIX shim alongside on Windows to ensure .cmd wins.
  if (process.platform === 'win32') writeFileSync(join(dir, 'repro-probe'), '#!/bin/sh\necho nope\n')

  const found = findExecutable('repro-probe')
  assert.ok(found)
  assert.equal(found.toLowerCase(), stub.toLowerCase())

  const { stdout } = await execCommand(found, ['one two', 'mcp_servers={}', '--flag=val'], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(String(stdout)), ['one two', 'mcp_servers={}', '--flag=val'])
})

test('workspaceDir honors REPRO_DATA_DIR override and returns an absolute path', () => {
  const prev = process.env.REPRO_DATA_DIR
  const custom = join(tmpdir(), 'repro-custom-dir')
  process.env.REPRO_DATA_DIR = custom
  try {
    assert.equal(workspaceDir(), resolve(custom))
  } finally {
    if (prev === undefined) delete process.env.REPRO_DATA_DIR
    else process.env.REPRO_DATA_DIR = prev
  }
})
