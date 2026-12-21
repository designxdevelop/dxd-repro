import { bundleWorkspace } from './bundle-workspace.mjs'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') throw new Error('Build the macOS app on a Mac with Xcode installed.')
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const run = (program, args) => execFileSync(program, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }).trim()
const linked = run('otool', ['-L', process.execPath]).split('\n').slice(1)
if (linked.some(line => !/^\/(usr\/lib|System\/Library)\//.test(line.trim()))) {
  throw new Error('Build with a standalone macOS Node binary from nodejs.org. Your copy links to local libraries.')
}

const release = process.argv.includes('--release')
const withMedia = release || process.argv.includes('--with-media')
if (withMedia && process.arch !== 'arm64') throw new Error('The bundled media tools require Apple silicon.')
const identity = process.env.REPRO_SIGN_IDENTITY || '-'
if (release && !identity.startsWith('Developer ID Application:') && !identity.startsWith('Apple Development:')) {
  throw new Error('Set REPRO_SIGN_IDENTITY to an Apple Development identity for cloud export, or Developer ID Application for local signing.')
}
const distributed = identity.startsWith('Developer ID Application:')
const publicKey = process.env.SPARKLE_PUBLIC_KEY?.trim()
if (release || publicKey) {
  const bytes = Buffer.from(publicKey || '', 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== publicKey) {
    throw new Error('Set SPARKLE_PUBLIC_KEY to the base64 Ed25519 public key from Sparkle generate_keys.')
  }
}
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
if (!/^\d+\.\d{1,3}\.\d{1,3}$/.test(version)) throw new Error('Invalid macOS release version')
const [major, minor, patch] = version.split('.').map(Number)
const buildNumber = major * 1_000_000 + minor * 1_000 + patch
const root = resolve('artifacts', release ? 'mac-export' : process.argv.includes('--stage') ? 'mac-staging' : '.')
await mkdir(root, { recursive: true })
const staging = await mkdtemp(join(root, '.build-'))
const app = join(staging, 'Repro.app')
const contents = join(app, 'Contents')
const resources = join(contents, 'Resources')
const workspace = join(resources, 'Workspace')
const helper = join(contents, 'Helpers/node')
const iconset = join(staging, 'AppIcon.iconset')
const output = join(root, 'Repro.app')
const archive = `Repro-macOS-${process.arch}.zip`
const swift = ['build', '--package-path', 'macos', '-c', 'release']

function sign(file, entitlements) {
  const args = ['--force', '--sign', identity, '--options', 'runtime', distributed ? '--timestamp' : '--timestamp=none']
  if (entitlements) args.push('--entitlements', 'macos/' + entitlements + '.entitlements')
  run('/usr/bin/codesign', [...args, file])
}

try {
  console.log('Compiling the menu bar app…')
  run('swift', swift)
  const bin = run('swift', [...swift, '--show-bin-path'])
  await mkdir(iconset)
  await Promise.all(['MacOS', 'Helpers', 'Frameworks', 'Resources/Workspace'].map(p => mkdir(join(contents, p), { recursive: true })))
  const plist = join(contents, 'Info.plist')
  await cp('macos/Info.plist', plist)
  run('plutil', ['-insert', 'CFBundleShortVersionString', '-string', version, plist])
  run('plutil', ['-insert', 'CFBundleVersion', '-string', String(buildNumber), plist])
  if (publicKey) run('plutil', ['-insert', 'SUPublicEDKey', '-string', publicKey, plist])
  const framework = join(contents, 'Frameworks/Sparkle.framework')
  run('ditto', [join(bin, 'Sparkle.framework'), framework])
  for (const component of ['XPCServices/Downloader.xpc', 'XPCServices/Installer.xpc', 'Autoupdate', 'Updater.app']) {
    sign(join(framework, 'Versions/B', component))
  }
  sign(framework)
  const executable = join(contents, 'MacOS/Repro')
  run('/usr/bin/strip', ['-S', '-o', executable, join(bin, 'Repro')])
  await cp(process.execPath, helper)
  await bundleWorkspace(workspace, join(resources, 'Licenses'), { mac: true })
  await cp('macos/.build/artifacts/sparkle/Sparkle/LICENSE', join(resources, 'Licenses/Sparkle.txt'))
  if (withMedia) {
    for (const tool of ['ffmpeg', 'ffprobe']) {
      const file = join(contents, 'Helpers', tool)
      await cp(join('artifacts/mac-media', tool), file)
      if (run('lipo', ['-archs', file]) !== 'arm64' ||
          run('otool', ['-L', file]).split('\n').slice(1).some(line => !/^\/(usr\/lib|System\/Library)\//.test(line.trim()))) {
        throw new Error('Unexpected media tool. Run npm run mac:media.')
      }
      sign(file)
      run(file, ['-version'])
    }
    for (const file of ['FFmpeg.txt', 'FFmpeg-components.md']) {
      await cp(join('artifacts/mac-media', file), join(resources, 'Licenses', file))
    }
    await cp('scripts/build-mac-media.sh', join(resources, 'Licenses', 'FFmpeg-build.txt'))
    await writeFile(join(resources, 'Licenses', 'FFmpeg-source.txt'),
      'FFmpeg and FFprobe 9.1. Copyright the FFmpeg developers. LGPL version 2.1 or later.\n' +
      'https://ffmpeg.org/\nUnmodified source and complete build instructions\n' +
      'https://designxdevelop.com/repro/downloads/ffmpeg-9.1.tar.xz\nSee FFmpeg-build.txt and FFmpeg.txt in this directory.\n')
  }
  for (const file of [executable, helper, ...(withMedia ? ['ffmpeg', 'ffprobe'].map(name => join(contents, 'Helpers', name)) : [])]) {
    if ((await readFile(file)).includes(homedir() + '/')) throw new Error('Local home directory in ' + file)
  }
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale)
      const filename = `icon_${size}x${size}${scale === 1 ? '' : '@2x'}.png`
      run('sips', ['-z', pixels, pixels, 'public/icon-512.png', '--out', join(iconset, filename)])
    }
  }
  run('iconutil', ['-c', 'icns', '-o', join(resources, 'AppIcon.icns'), iconset])
  sign(helper, 'Node')
  sign(app, 'Repro')
  run('codesign', ['--verify', '--deep', '--strict', app])
  run(helper, [join(workspace, 'scripts/install-plugin.mjs'), '--help'])
  run('ditto', ['-c', '-k', '--keepParent', '--norsrc', app, join(staging, archive)])
  // Publish only a complete, signed build, and leave existing non-build directories alone.
  const previous = join(staging, 'previous.app')
  const previousInfo = await readFile(join(output, 'Contents/Info.plist'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (previousInfo) {
    if (!previousInfo.includes('<string>dev.repro.menubar</string>')) throw new Error('Unexpected app at ' + output)
    await rename(output, previous)
  }
  try { await rename(app, output) }
  catch (error) { if (previousInfo) await rename(previous, output); throw error }
  await rename(join(staging, archive), join(root, archive))
  console.log(`Built ${output} and ${archive} (${distributed ? 'Developer ID, awaiting notarization' : 'for local use only'}).`)
} finally {
  await rm(staging, { force: true, recursive: true })
}
