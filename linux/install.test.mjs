import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function fixture(t, customData = false) {
  const root = mkdtempSync(join(tmpdir(), 'repro install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'Home directory')
  const src = join(root, 'Linux download')
  const data = customData ? join(root, 'XDG data') : join(home, '.local/share')
  const target = join(data, 'repro-desktop')
  const bin = join(home, '.local/bin/repro')
  const icon = join(src, 'resources/workspace/dist/icon-512.png')
  for (const name of ['app/dist', 'helpers', 'workspace/dist', 'workspace/server']) {
    mkdirSync(join(src, 'resources', name), { recursive: true })
  }
  copyFileSync(join(import.meta.dirname, 'install.sh'), join(src, 'install.sh'))
  writeFileSync(join(src, 'repro'), 'first', { mode: 0o755 })
  writeFileSync(join(src, 'resources/helpers/node'), '', { mode: 0o755 })
  writeFileSync(join(src, 'resources/app/package.json'), '{}')
  writeFileSync(join(src, 'resources/app/dist/main.cjs'), '')
  writeFileSync(join(src, 'resources/workspace/server/index.mjs'), '')
  writeFileSync(icon, 'icon')
  const install = () => spawnSync('sh', [join(src, 'install.sh')], {
    cwd: root, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: home, XDG_DATA_HOME: customData ? data : '' },
  })
  return { home, src, data, target, bin, icon, install }
}

test('install and update a per-user desktop entry under an XDG directory with spaces', t => {
  const { src, data, target, bin, icon, install } = fixture(t, true)
  const first = install()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(readlinkSync(bin), join(target, 'repro'))
  const desktop = readFileSync(join(data, 'applications/dev.repro.Repro.desktop'), 'utf8')
  assert.ok(desktop.includes(`Exec="${bin}" %u\n`))
  assert.ok(desktop.includes('MimeType=x-scheme-handler/repro;'))
  assert.equal(readFileSync(join(data, 'icons/hicolor/512x512/apps/dev.repro.Repro.png'), 'utf8'), 'icon')
  writeFileSync(join(src, 'repro'), 'second')
  writeFileSync(join(target, 'stale'), 'old package')
  const update = install()
  assert.equal(update.status, 0, update.stderr)
  assert.equal(readFileSync(bin, 'utf8'), 'second')
  assert.equal(existsSync(join(target, 'stale')), false)

  // A partial archive must leave the working installation intact.
  rmSync(icon)
  writeFileSync(join(src, 'repro'), 'broken')
  assert.notEqual(install().status, 0)
  assert.equal(readFileSync(bin, 'utf8'), 'second')
})

test('an unrelated command or directory under the default home is preserved', t => {
  const { home, bin, target, install } = fixture(t)
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  writeFileSync(bin, 'different tool')
  assert.notEqual(install().status, 0)
  assert.equal(readFileSync(bin, 'utf8'), 'different tool')
  assert.equal(existsSync(target), false)
  rmSync(bin)
  mkdirSync(target, { recursive: true })
  assert.notEqual(install().status, 0)
  assert.equal(existsSync(bin), false)
})
