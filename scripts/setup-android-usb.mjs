// Installs Genymobile's pinned macOS release only inside this user's Repro folder.
// No package manager, shell, device access or system-wide changes.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, constants, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

const version = '5.1'
// https://github.com/Genymobile/scrcpy/blob/v5.1/doc/macos.md
const builds = {
  arm64: ['aarch64', '7b7a3323ab4936bcfee60b4312c58406a8367339f528f5d3a0b871798a8eaa26'],
  x64: ['x86_64', '54a6b3184c72d6fb1a0dda7cb1f38cc6c83ea76f1d8d5ff221fe1a6870a2af93'],
}

async function install(archive) {
  if (process.platform !== 'darwin' || !(process.arch in builds)) throw new Error('This setup is for macOS only.')
  process.umask(0o077)
  const [architecture, expected] = builds[process.arch]
  const name = `scrcpy-macos-${architecture}-v${version}`
  const url = `https://github.com/Genymobile/scrcpy/releases/download/v${version}/${name}.tar.gz`
  const root = join(homedir(), 'Library', 'Application Support', 'Repro', 'Tools')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw new Error('Use a private Repro Tools folder.')
  const target = join(root, name)
  const installed = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (installed) {
    if (!installed.isDirectory() || installed.uid !== process.getuid()) throw new Error('Unexpected Repro Tools entry.')
    for (const tool of ['scrcpy', 'adb']) await access(join(target, tool), constants.X_OK)
    await access(join(target, 'scrcpy-server'), constants.R_OK)
    return target
  }
  const temp = await mkdtemp(join(root, '.install-'))
  try {
    const payload = join(temp, 'release.tar.gz')
    let stream
    if (archive) stream = createReadStream(resolve(archive))
    else {
      console.log('Downloading ' + name + ' from Genymobile…')
      const result = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) })
      if (!result.ok || !result.body) throw new Error('Could not download scrcpy.')
      stream = result.body
    }
    const hash = createHash('sha256')
    await pipeline(stream, async function* (source) {
      let size = 0
      for await (const chunk of source) {
        size += chunk.length
        if (size > 64 * 1024 * 1024) throw new Error('Unexpected scrcpy release size.')
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(payload, { flags: 'wx', mode: 0o600 }))
    if (hash.digest('hex') !== expected) throw new Error('The scrcpy archive failed its SHA-256 check.')
    execFileSync('/usr/bin/tar', ['-xzf', payload, '-C', temp], { env: { PATH: '/usr/bin:/bin' }, timeout: 30_000 })
    const extracted = join(temp, name)
    for (const tool of ['scrcpy', 'adb']) await access(join(extracted, tool), constants.X_OK)
    await access(join(extracted, 'scrcpy-server'), constants.R_OK)
    await rename(extracted, target)
    return target
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

try {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== '--archive')) {
    throw new Error('Usage: npm run setup:android-usb [-- --archive /path/to/release.tar.gz]')
  }
  const target = await install(args[1])
  console.log('Repro Android USB tools available in ' + target)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
