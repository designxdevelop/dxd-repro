import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

const gradle = 'android/app/build.gradle.kts'
const ios = 'ios/Config/Repro.xcconfig'
const packages = ['package.json', 'package-lock.json', 'windows/package.json', 'windows/package-lock.json', 'plugins/repro/plugin.json']

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'repro-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  const origin = join(root, 'origin.git')
  mkdirSync(join(cwd, 'windows'), { recursive: true })
  mkdirSync(join(cwd, 'android/app'), { recursive: true })
  mkdirSync(join(cwd, 'ios/Config'), { recursive: true })
  mkdirSync(join(cwd, 'plugins/repro'), { recursive: true })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_CONFIG_GLOBAL = join(root, 'no-global-config')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/release.mjs'), ...args], {
    cwd, env, encoding: 'utf8',
  })
  const read = (path: string) => readFileSync(join(cwd, path), 'utf8')
  const version = '0.1.4'
  for (const path of packages) {
    const pkg = path.includes('lock') ? { version, packages: { '': { version }, dep: { version } } } : { version }
    writeFileSync(join(cwd, path), JSON.stringify(pkg))
  }
  writeFileSync(join(cwd, gradle), '    versionCode = 2\n    versionName = "0.1.1"\n')
  writeFileSync(join(cwd, ios), 'MARKETING_VERSION = 0.1.4\nCURRENT_PROJECT_VERSION = 7\n')
  git('init', '--bare', '-b', 'main', origin)
  git('init', '-b', 'main')
  git('config', 'user.name', 'Release Test')
  git('config', 'user.email', 'release@example.test')
  git('remote', 'add', 'origin', origin)
  git('add', '.')
  git('commit', '-m', 'Initial')
  git('push', 'origin', 'main')
  return { cwd, origin, git, run, read, initial: git('rev-parse', 'HEAD') }
}

test('dry run leaves files and refs unchanged, release pushes a matching commit and tag', (t) => {
  const { git, run, read, initial, origin } = fixture(t)
  const preview = run('0.1.10', '--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /Dry run/)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('rev-parse', 'HEAD'), initial)
  assert.equal(git('tag'), '')
  assert.equal(git('ls-remote', '--refs', 'origin'), `${initial}\trefs/heads/main`)

  const release = run('0.1.10')
  assert.equal(release.status, 0, release.stderr)
  assert.equal(git('rev-parse', 'HEAD^'), initial)
  for (const ref of ['main', 'v0.1.10^{commit}']) {
    assert.equal(git('-C', origin, 'rev-parse', ref), git('rev-parse', 'HEAD'))
  }
  for (const path of packages) {
    const pkg = JSON.parse(read(path))
    assert.equal(pkg.version, '0.1.10')
    if (path.includes('lock')) {
      assert.equal(pkg.packages[''].version, '0.1.10')
      assert.equal(pkg.packages.dep.version, '0.1.4')
    }
  }
  assert.equal(read(gradle), '    versionCode = 3\n    versionName = "0.1.10"\n')
  assert.equal(read(ios), 'MARKETING_VERSION = 0.1.10\nCURRENT_PROJECT_VERSION = 8\n')
  assert.equal(git('status', '--porcelain'), '')
})

test('one release catches up with iPhone 1.0 without reusing any previous desktop tag', (t) => {
  const { cwd, git, run, read } = fixture(t)
  assert.equal(run('0.1.6', '--desktop').status, 1)
  git('tag', 'v0.1.8-desktop')
  assert.match(run('0.1.8').stderr, /already exists/)
  writeFileSync(join(cwd, ios), 'MARKETING_VERSION = 1.0\nCURRENT_PROJECT_VERSION = 1\n')
  git('commit', '-am', 'Prior iPhone submission')
  git('push', 'origin', 'main')
  assert.match(run('1.0.0').stderr, /iPhone version/)
  const release = run('1.1.0')
  assert.equal(release.status, 0, release.stderr)
  assert.equal(read(ios), 'MARKETING_VERSION = 1.1.0\nCURRENT_PROJECT_VERSION = 2\n')
  assert.equal(read(gradle), '    versionCode = 3\n    versionName = "1.1.0"\n')
  for (const path of packages) assert.equal(JSON.parse(read(path)).version, '1.1.0')
})

test('preflight rejects unsafe releases before writing', (t) => {
  const { cwd, git, run, initial, origin } = fixture(t)
  for (const version of ['0.1.4', '0.1.3', '0.01.5', '0.1.5-beta', '0.1000.0', '0.1.1000']) {
    assert.equal(run(version).status, 1, version)
  }
  git('switch', '-c', 'feature')
  assert.match(run('0.1.5').stderr, /Switch to main/)
  git('switch', 'main')
  git('tag', 'v0.1.5')
  assert.match(run('0.1.5').stderr, /already exists/)
  git('-C', origin, 'tag', 'v0.1.6')
  assert.match(run('0.1.6').stderr, /already exists/)
  assert.equal(git('rev-parse', 'HEAD'), initial)
  writeFileSync(join(cwd, 'untracked'), 'work')
  assert.match(run('0.1.7').stderr, /clean working tree/)
  git('add', 'untracked')
  git('commit', '-m', 'Unpushed work')
  assert.match(run('0.1.7').stderr, /must match origin/)
  assert.equal(git('status', '--porcelain'), '')
})

test('a remote without atomic push support receives neither ref update', (t) => {
  const { git, run, initial, origin } = fixture(t)
  git('-C', origin, 'config', 'receive.advertiseAtomic', 'false')
  const result = run('0.1.5')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Local release commit and tag retained/)
  assert.equal(git('ls-remote', '--refs', 'origin'), `${initial}\trefs/heads/main`)
  assert.equal(git('rev-parse', 'v0.1.5^{commit}'), git('rev-parse', 'HEAD'))
})
