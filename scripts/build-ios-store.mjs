// Local App Store Connect export. Never upload or ask Xcode to modify developer accounts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const id = 'com.designxdevelop.repro'
const group = 'group.' + id
const usage = `Usage: node scripts/build-ios-store.mjs --check | --archive-only [--build N] | --build N [--version X.Y.Z]
--check builds and verifies an unsigned device archive without a signing team.
--archive-only saves a signed Xcode archive for later distribution using the shared version and build.
Export requires REPRO_IOS_TEAM_ID and local Xcode signing assets. See ios/README.md.`
const { values } = parseArgs({ options: {
  check: { type: 'boolean' }, build: { type: 'string' }, version: { type: 'string' },
  'archive-only': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} })
if (values.help) { console.log(usage); process.exit(0) }
const team = process.env.REPRO_IOS_TEAM_ID
process.chdir(resolve(import.meta.dirname, '..'))
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const config = readFileSync('ios/Config/Repro.xcconfig', 'utf8')
const projectBuild = config.match(/^CURRENT_PROJECT_VERSION = (\d+)$/m)?.[1]
const archiveOnly = values['archive-only']
assert.ok(!(archiveOnly && values.check), usage)
const build = values.build ?? (values.check || archiveOnly ? projectBuild : '')
assert.equal(process.platform, 'darwin', 'Run on a Mac with Xcode 27 or later.')
assert.ok(/^[1-9]\d*$/.test(build), usage)
assert.equal(config.match(/^MARKETING_VERSION = (.+)$/m)?.[1], version, 'iOS and Repro versions must match.')
if (values.version !== undefined) assert.equal(values.version, version, 'Use the current Repro version.')
assert.ok(Number(build) >= Number(projectBuild), 'Choose an unused build number at least as high as the project build.')
if (!values.check) assert.ok(/^[A-Z0-9]{10}$/.test(team ?? ''), usage)

const env = {
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  DEVELOPER_DIR: process.env.DEVELOPER_DIR,
}
const xcode = args => execFileSync('xcodebuild', args, { env, stdio: 'inherit' })
const plist = path =>
  JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path], { env, encoding: 'utf8' }))

function verify(app, exported = false) {
  const extension = join(app, 'PlugIns/ReproBroadcast.appex')
  const main = plist(join(app, 'Info.plist'))
  assert.equal(main.ReproBroadcastID, id + '.broadcast')
  assert.deepEqual(new Set(main['UISupportedInterfaceOrientations~ipad']), new Set([
    'UIInterfaceOrientationPortrait', 'UIInterfaceOrientationPortraitUpsideDown',
    'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight',
  ]))
  for (const [bundle, expected] of [[app, id], [extension, id + '.broadcast']]) {
    const info = plist(join(bundle, 'Info.plist'))
    assert.deepEqual(info.CFBundleSupportedPlatforms, ['iPhoneOS'])
    assert.deepEqual(info.UIDeviceFamily, [1, 2], expected + ' must support iPhone and iPad')
    assert.equal(info.CFBundleIdentifier, expected)
    assert.equal(info.CFBundleVersion, build)
    assert.equal(info.CFBundleShortVersionString, version)
    assert.equal(info.ReproAppGroup, group)
    if (values.check) continue
    execFileSync('codesign', ['--verify', '--strict', bundle], { env })
    const entitlements = JSON.parse(execFileSync('xcrun', ['swift', 'scripts/read-ios-entitlements.swift', bundle],
      { env, encoding: 'utf8' }))
    assert.equal(entitlements['com.apple.developer.team-identifier'], team)
    assert.deepEqual(entitlements['com.apple.security.application-groups'], [group])
    if (exported) assert.ok(!entitlements['get-task-allow'], 'Refusing a development-signed export.')
  }
}

const destination = resolve('artifacts/store/ios')
mkdirSync(destination, { recursive: true })
const work = mkdtempSync(join(destination, '.build-'))
const archive = join(work, 'Repro.xcarchive')
const options = resolve('ios/Config/AppStoreExport.plist')
try {
  assert.equal(plist(options).destination, 'export')
  xcode(['-quiet', '-project', 'ios/Repro.xcodeproj', '-scheme', 'Repro', '-configuration', 'Release',
    '-destination', 'generic/platform=iOS', '-derivedDataPath', join(work, 'DerivedData'), '-archivePath', archive,
    `REPRO_BUNDLE_ID=${id}`, `REPRO_APP_GROUP=${group}`, `CURRENT_PROJECT_VERSION=${build}`,
    ...(values.check ? ['CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'DEVELOPMENT_TEAM=']
      : [`DEVELOPMENT_TEAM=${team}`]), 'archive'])
  verify(join(archive, 'Products/Applications/Repro.app'))
  if (values.check) {
    console.log('Verified unsigned iPhone and iPad archive, broadcast extension and shared App Group settings.')
  } else if (archiveOnly) {
    const folder = join(destination, `${version}-${build}`)
    mkdirSync(folder)
    renameSync(archive, join(folder, 'Repro.xcarchive'))
    console.log('Verified Xcode archive for later distribution in ' + folder)
  } else {
    const output = join(work, 'export')
    xcode(['-exportArchive', '-archivePath', archive, '-exportPath', output, '-exportOptionsPlist', options])
    const files = readdirSync(output).filter(name => name.endsWith('.ipa'))
    assert.equal(files.length, 1, 'Expected one exported IPA.')
    const extracted = join(work, 'extracted')
    execFileSync('ditto', ['-x', '-k', join(output, files[0]), extracted], { env })
    verify(join(extracted, 'Payload/Repro.app'), true)
    const folder = join(destination, 'build-' + build)
    mkdirSync(folder)
    renameSync(archive, join(folder, 'Repro.xcarchive'))
    renameSync(join(output, files[0]), join(folder, 'Repro.ipa'))
    console.log('Verified archive and App Store IPA in ' + folder)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
