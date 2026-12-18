import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { bundleWorkspace } from './bundle-workspace.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
process.chdir(root)

const NODE_ASSET = {
  version: 'v24.13.0',
  file: 'node-v24.13.0-win-x64.zip',
  url: 'https://nodejs.org/dist/v24.13.0/node-v24.13.0-win-x64.zip',
  sha256: 'ca2742695be8de44027d71b3f53a4bdb36009b95575fe1ae6f7f0b5ce091cb88',
}

const FFMPEG_ASSET = {
  file: 'ffmpeg-n9.1-54-gc04ebf51dc-win64-lgpl-9.1.zip',
  url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-17-12-44/ffmpeg-n9.1-54-gc04ebf51dc-win64-lgpl-9.1.zip',
  sha256: 'db6c8dfb9bf65eb162e11645492031ac3554dbaac10c38ada1af25ab74ae7182',
}

function run(program, args, cwd = root) {
  execFileSync(program, args, { cwd, stdio: 'inherit', windowsHide: true })
}

async function sha256File(file) {
  const hash = createHash('sha256')
  const data = await readFile(file)
  hash.update(data)
  return hash.digest('hex')
}

async function ensureCachedZip(cacheDir, asset) {
  const target = join(cacheDir, asset.file)
  if (existsSync(target)) {
    if ((await sha256File(target)) === asset.sha256) return target
    await rm(target, { force: true })
  }
  console.log(`Downloading ${asset.file}…`)
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(15 * 60_000) })
  if (!response.ok || !response.body) {
    throw new Error(`Failed downloading ${asset.file} (HTTP ${response.status}).`)
  }
  const temp = target + '.part'
  await rm(temp, { force: true })
  const hash = createHash('sha256')
  try {
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(temp))
    if (hash.digest('hex') !== asset.sha256) {
      throw new Error(`SHA-256 verification failed for ${asset.file}.`)
    }
    await cp(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
  return target
}

function extractZip(archive, destination) {
  if (process.platform === 'win32') {
    run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', destination])
  } else {
    run('unzip', ['-q', archive, '-d', destination])
  }
}

async function findExtractedFile(rootDir, filename) {
  for (const entry of await readdir(rootDir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name === filename) {
      return join(entry.parentPath, entry.name)
    }
  }
  throw new Error(`Could not find ${filename} inside ${rootDir}.`)
}

const dirOnly = process.argv.includes('--dir')
const prepackaged = process.argv.includes('--prepackaged')
const winDir = join(root, 'windows')

const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const winPkg = JSON.parse(await readFile(join(winDir, 'package.json'), 'utf8'))
if (rootPkg.version !== winPkg.version) {
  throw new Error(`Version mismatch: root ${rootPkg.version} vs windows ${winPkg.version}.`)
}

if (!prepackaged) {
  if (!existsSync(join(root, 'dist/index.html'))) {
    throw new Error('Build the web client first with npm run build.')
  }
  const cacheDir = join(root, 'artifacts', 'win-cache')
  const staging = join(root, 'artifacts', 'win-staging')
  const helpersDir = join(staging, 'helpers')
  const workspaceDir = join(staging, 'workspace')
  const licensesDir = join(staging, 'Licenses')
  await mkdir(cacheDir, { recursive: true })
  await rm(staging, { recursive: true, force: true })
  await Promise.all([
    mkdir(helpersDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
    mkdir(licensesDir, { recursive: true }),
  ])

  const [nodeZip, ffmpegZip] = await Promise.all([
    ensureCachedZip(cacheDir, NODE_ASSET),
    ensureCachedZip(cacheDir, FFMPEG_ASSET),
  ])

  const tempExtract = await mkdtemp(join(cacheDir, 'extract-'))
  try {
    const nodeTemp = join(tempExtract, 'node')
    const ffmpegTemp = join(tempExtract, 'ffmpeg')
    await Promise.all([mkdir(nodeTemp), mkdir(ffmpegTemp)])
    extractZip(nodeZip, nodeTemp)
    extractZip(ffmpegZip, ffmpegTemp)

    const [nodeExe, nodeLicense, ffmpegExe, ffprobeExe, ffmpegLicense] = await Promise.all([
      findExtractedFile(nodeTemp, 'node.exe'),
      findExtractedFile(nodeTemp, 'LICENSE'),
      findExtractedFile(ffmpegTemp, 'ffmpeg.exe'),
      findExtractedFile(ffmpegTemp, 'ffprobe.exe'),
      findExtractedFile(ffmpegTemp, 'LICENSE.txt'),
    ])

    await Promise.all([
      cp(nodeExe, join(helpersDir, 'node.exe')),
      cp(ffmpegExe, join(helpersDir, 'ffmpeg.exe')),
      cp(ffprobeExe, join(helpersDir, 'ffprobe.exe')),
      cp(ffmpegLicense, join(licensesDir, 'FFmpeg.txt')),
    ])

    await writeFile(join(licensesDir, 'FFmpeg-source.txt'), [
      'FFmpeg and FFprobe 9.1 (LGPL 2.1 or later build from BtbN/FFmpeg-Builds).',
      'https://ffmpeg.org/',
      'Unmodified FFmpeg 9.1 source tarball:',
      'https://designxdevelop.com/repro/downloads/ffmpeg-9.1.tar.xz',
      'See FFmpeg.txt in this directory.',
    ].join('\n') + '\n')

    await bundleWorkspace(workspaceDir, licensesDir, { win: true, nodeLicense })
  } finally {
    await rm(tempExtract, { recursive: true, force: true })
  }

  await mkdir(join(winDir, 'build'), { recursive: true })
  await cp(join(root, 'public', 'icon-512.png'), join(winDir, 'build', 'icon.png'))

  run(process.execPath, [join(winDir, 'build.mjs')], winDir)
}

if (process.platform !== 'win32') {
  console.log('Staged Windows resources in artifacts/win-staging. Run electron-builder on windows-latest to package the EXE/ZIP.')
} else {
  const args = prepackaged
    ? ['--win', 'nsis', 'zip', '--x64', '--prepackaged', '../artifacts/windows/win-unpacked', '--config', 'electron-builder.yml', '--publish', 'never']
    : dirOnly
      ? ['--win', '--x64', '--dir', '--config', 'electron-builder.yml', '--publish', 'never']
      : ['--win', 'nsis', 'zip', '--x64', '--config', 'electron-builder.yml', '--publish', 'never']

  run(process.execPath, [join(winDir, 'node_modules', 'electron-builder', 'cli.js'), ...args], winDir)
}
