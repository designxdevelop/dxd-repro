// Run with Node on macOS and Xcode 27+. This produces a Simulator app, never a device IPA.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') throw new Error('Build the iOS Simulator app on macOS with Xcode installed.')
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
assert.match(version, /^\d+\.\d+\.\d+$/)
if (process.env.REPRO_VERSION) assert.equal(process.env.REPRO_VERSION, version, 'Unexpected release version')
const archive = `Repro-${version}-iOS-Simulator.zip`
const checks = resolve('artifacts/.checks')
const releases = resolve('artifacts/releases')
const app = 'Repro.app'
const broadcast = join(app, 'PlugIns/ReproBroadcast.appex')
const targets = [
  [broadcast, 'ReproBroadcast', 'dev.repro.recorder.broadcast'],
  [app, 'Repro', 'dev.repro.recorder'],
]
const env = {
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  DEVELOPER_DIR: process.env.DEVELOPER_DIR,
}
const run = (tool, args, cwd) => execFileSync(tool, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()

// Verify the extracted download, including its executable permissions and both slices of each binary.
async function verify(root) {
  assert.deepEqual(await readFile(join(root, 'LICENSE')), await readFile('LICENSE'))
  for (const [bundle, name, id] of targets) {
    const path = join(root, bundle)
    const binary = join(path, name)
    const info = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', join(path, 'Info.plist')]))
    assert.equal(info.CFBundleShortVersionString, version)
    assert.equal(info.CFBundleIdentifier, id)
    assert.equal(info.CFBundleExecutable, name)
    assert.deepEqual(info.UIDeviceFamily, [1, 2])
    assert.equal(info.ReproAppGroup, 'group.dev.repro.recorder')
    assert.equal(info.MinimumOSVersion, '18.0')
    assert.equal((await stat(binary)).mode & 0o111, 0o111, `Missing execute permissions on ${name}`)
    assert.deepEqual(run('lipo', ['-archs', binary]).split(/\s+/).sort(), ['arm64', 'x86_64'])
    const commands = run('xcrun', ['vtool', '-show-build', binary])
    assert.equal(commands.match(/platform IOSSIMULATOR\s+minos 18\.0\b/g)?.length, 2, `Wrong platform for ${name}`)
    run('codesign', ['--verify', '--strict', '--all-architectures', path])
  }
}

await mkdir(checks, { recursive: true })
const work = await mkdtemp(join(checks, 'ios-release-'))
const stage = join(work, 'stage')
const derived = join(work, 'DerivedData')
const zip = join(work, archive)
try {
  // Isolate the build from local team IDs, provisioning overrides, user schemes and old build products.
  for (const file of ['ios/App', 'ios/Broadcast', 'ios/Shared', 'shared/Apple/Signal.swift',
    'ios/Config/Repro.xcconfig', 'ios/Config/Repro.entitlements', 'ios/Repro.xcodeproj/project.pbxproj',
    'ios/Repro.xcodeproj/xcshareddata/xcschemes/Repro.xcscheme']) {
    await cp(file, join(work, file), { recursive: true })
  }
  console.log(`Building Repro ${version} for iOS Simulator…`)
  execFileSync('xcodebuild', [
    '-quiet', '-project', 'ios/Repro.xcodeproj', '-scheme', 'Repro', '-configuration', 'Release',
    '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator', '-derivedDataPath', derived,
    'ARCHS=arm64 x86_64', 'ONLY_ACTIVE_ARCH=NO', 'IPHONEOS_DEPLOYMENT_TARGET=18.0',
    'CODE_SIGNING_ALLOWED=NO', 'DEVELOPMENT_TEAM=', 'GCC_GENERATE_DEBUGGING_SYMBOLS=NO', 'build',
  ], { cwd: work, env, stdio: 'inherit' })
  await cp(join(derived, 'Build/Products/Release-iphonesimulator', app), join(stage, app), { recursive: true })
  await cp('LICENSE', join(stage, 'LICENSE'))
  // Strip and sign inside out. The dash selects an ad hoc signature without a developer identity.
  for (const [bundle, name] of targets) {
    run('strip', ['-S', join(bundle, name)], stage)
    run('codesign', ['--force', '--sign', '-', '--timestamp=none', bundle], stage)
  }

  const files = []
  const expected = new Set(['LICENSE', join(app, 'Assets.car'), join(app, 'PkgInfo')])
  for (const [bundle, executable] of targets) {
    for (const file of [executable, 'Info.plist', '_CodeSignature/CodeResources']) expected.add(join(bundle, file))
  }
  const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|rp_|rc_|pc_)[\w-]{32,}\b/
  for (const entry of await readdir(stage, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    const file = relative(stage, path)
    const icon = /^Repro\.app\/AppIcon[\w@~]+\.png$/.test(file)
    assert.ok(entry.isFile() && (expected.delete(file) || icon), `Unexpected release file: ${file}`)
    const bytes = await readFile(path)
    assert.ok(!['/Users/', '/private/var/folders/', work, process.cwd()].some(prefix =>
      bytes.includes(prefix) || bytes.includes(prefix, 'utf16le')), `Local path in ${file}`)
    assert.ok(!credential.test(bytes.toString('latin1')), `Possible credential in ${file}`)
    files.push(file)
  }
  assert.equal(expected.size, 0, `Missing release files: ${[...expected].join(', ')}`)
  run('zip', ['-q', '-X', zip, ...files.sort()], stage)
  run('unzip', ['-tq', zip])
  const extracted = join(work, 'extracted')
  run('unzip', ['-q', zip, '-d', extracted])
  await verify(extracted)
  const sha = createHash('sha256').update(await readFile(zip)).digest('hex')
  await mkdir(releases, { recursive: true })
  await rename(zip, join(releases, archive))
  console.log(`Verified iOS 18+ Simulator (arm64 + x86_64)\n${sha}  artifacts/releases/${archive}`)
} finally {
  await rm(work, { force: true, recursive: true })
}
