// Installs Genymobile's pinned scrcpy release only inside this user's Repro folder.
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
const macBuilds = {
  arm64: ['aarch64', '7b7a3323ab4936bcfee60b4312c58406a8367339f528f5d3a0b871798a8eaa26'],
  x64: ['x86_64', '54a6b3184c72d6fb1a0dda7cb1f38cc6c83ea76f1d8d5ff221fe1a6870a2af93'],
}
const winBuild = ['win64', 'c605b06a5875f54dcceecc499dcee0eca0e3102ecfacf738660c12dbcbdc78d4']

async function install(archive) {
  const isWin = process.platform === 'win32'
  const isMac = process.platform === 'darwin'
  if ((!isMac || !(process.arch in macBuilds)) && (!isWin || process.arch !== 'x64')) {
    throw new Error('This setup is for macOS or 64-bit Windows only.')
  }
  if (!isWin) process.umask(0o077)
  const [platformTag, expected] = isWin ? winBuild : ['macos-' + macBuilds[process.arch][0], macBuilds[process.arch][1]]
  const ext = isWin ? '.zip' : '.tar.gz'
  const name = `scrcpy-${platformTag}-v${version}`
  const url = `https://github.com/Genymobile/scrcpy/releases/download/v${version}/${name}${ext}`
  const root = isWin
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Repro', 'Tools')
    : join(homedir(), 'Library', 'Application Support', 'Repro', 'Tools')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || (!isWin && (info.uid !== process.getuid() || (info.mode & 0o022)))) {
    throw new Error('Use a private Repro Tools folder.')
  }
  const target = join(root, name)
  const installed = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const bins = isWin ? ['scrcpy.exe', 'adb.exe'] : ['scrcpy', 'adb']
  if (installed) {
    if (!installed.isDirectory() || (!isWin && installed.uid !== process.getuid())) {
      throw new Error('Unexpected Repro Tools entry.')
    }
    for (const tool of bins) await access(join(target, tool), isWin ? constants.F_OK : constants.X_OK)
    await access(join(target, 'scrcpy-server'), constants.R_OK)
    return target
  }
  const temp = await mkdtemp(join(root, '.install-'))
  try {
    const payload = join(temp, 'release' + ext)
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
        if (size > 96 * 1024 * 1024) throw new Error('Unexpected scrcpy release size.')
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(payload, { flags: 'wx', mode: 0o600 }))
    if (hash.digest('hex') !== expected) throw new Error('The scrcpy archive failed its SHA-256 check.')
    if (isWin) {
      execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', payload, '-C', temp], {
        windowsHide: true, timeout: 30_000,
      })
    } else {
      execFileSync('/usr/bin/tar', ['-xzf', payload, '-C', temp], { env: { PATH: '/usr/bin:/bin' }, timeout: 30_000 })
    }
    const extracted = join(temp, name)
    for (const tool of bins) await access(join(extracted, tool), isWin ? constants.F_OK : constants.X_OK)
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
