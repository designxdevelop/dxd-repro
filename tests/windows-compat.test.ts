import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { execCommand, findExecutable, resolveCommand } from '../server/exec.ts'
import { parseVideoEncoders } from '../server/media.ts'
import { workspaceDir } from '../server/paths.ts'
import { cleanup, writeNodeStub } from './helpers.ts'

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
  cleanup(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const prevPath = process.env.PATH
  process.env.PATH = dir
  cleanup(t, () => { process.env.PATH = prevPath })

  const stub = writeNodeStub(dir, 'repro-probe', "console.log(JSON.stringify(process.argv.slice(2)))")
  // Also place a non-runnable extensionless POSIX shim alongside on Windows to ensure .cmd wins.
  if (process.platform === 'win32') writeFileSync(join(dir, 'repro-probe'), '#!/bin/sh\necho nope\n')

  const found = findExecutable('repro-probe')
  assert.ok(found)
  assert.equal(found.toLowerCase(), stub.toLowerCase())

  const { stdout } = await execCommand(found, ['one two', 'mcp_servers={}', '--flag=val'], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(String(stdout)), ['one two', 'mcp_servers={}', '--flag=val'])
})

test('parseVideoEncoders detects H.264 encoders across all FFmpeg capability flag columns', () => {
  const sample = [
    'Encoders:',
    ' V..... = Video',
    ' A..... = Audio',
    ' S..... = Subtitle',
    ' ------',
    ' V....D libx264              libx264 H.264',
    ' V....D libopenh264          OpenH264 H.264',
    ' VFS..D h264_mf              H264 via MediaFoundation',
    ' V..... h264_qsv             Intel Quick Sync',
    ' A....D aac                  AAC',
    ' S..... srt                  SubRip subtitle',
  ].join('\n')
  const encoders = parseVideoEncoders(sample)
  assert.equal(encoders.has('libx264'), true)
  assert.equal(encoders.has('libopenh264'), true)
  assert.equal(encoders.has('h264_mf'), true)
  assert.equal(encoders.has('h264_qsv'), true)
  assert.equal(encoders.has('aac'), false)
  assert.equal(encoders.has('srt'), false)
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
