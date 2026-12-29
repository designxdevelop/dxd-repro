import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { bundleWorkspace } from './bundle-workspace.mjs'

const root = resolve(import.meta.dirname, '..')
const defaultArch = process.platform === 'linux' ? process.arch : 'x64'
const { values: { arch } } = parseArgs({ options: { arch: { type: 'string', default: defaultArch } } })
if (!['x64', 'arm64'].includes(arch)) throw new Error('Use --arch=x64 or --arch=arm64.')

// Pin the same standalone Node release as Windows. Electron's lockfile-pinned
// npm package ships the checksums for every upstream architecture.
const nodeName = 'node-v24.13.0-linux-' + arch
const nodeHashes = {
  x64: 'e798599612f4bb71333a3397ab0d095fd62214e115aea45aa858a145fc72d67e',
  arm64: 'aa881151bd0f9f154a0424dd60a72e9ce10672619121658c278a24327ef46831',
}
const json = async path => JSON.parse(await readFile(join(root, path), 'utf8'))
const { version } = await json('package.json')
const desktop = await json('windows/package.json')
if (!/^\d+\.\d+\.\d+$/.test(version) || desktop.version !== version) throw new Error('Check root and desktop versions.')
const electron = await json('windows/node_modules/electron/package.json')
const locked = await json('windows/package-lock.json')
const checksums = await json('windows/node_modules/electron/checksums.json')
const zip = `electron-v${electron.version}-linux-${arch}.zip`
if (electron.version !== locked.packages['node_modules/electron'].version || !/^[a-f0-9]{64}$/.test(checksums[zip])) {
  throw new Error('Reinstall the locked desktop dependencies with npm --prefix windows ci --ignore-scripts.')
}

const name = `Repro-${version}-Linux-${arch}`
const releases = join(root, 'artifacts/releases')
const cache = join(root, 'artifacts/linux-cache')
await Promise.all([mkdir(releases, { recursive: true }), mkdir(cache, { recursive: true })])
const staging = await mkdtemp(join(releases, '.linux-'))
const app = join(staging, name)
const resources = join(app, 'resources')

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function download(base, file, digest) {
  const target = join(cache, file)
  if (await sha256(target).catch(() => null) === digest) return target
  console.log('Downloading ' + file)
  const res = await fetch(base + file, { signal: AbortSignal.timeout(15 * 60_000) })
  if (!res.ok || !res.body) throw new Error(`Could not download ${file} (HTTP ${res.status}).`)
  const temp = join(staging, file)
  await pipeline(res.body, createWriteStream(temp))
  if (await sha256(temp) !== digest) throw new Error('SHA-256 verification failed for ' + file)
  await rename(temp, target)
  return target
}

async function copy(path, output) {
  const source = join(root, path)
  if (!(await lstat(source)).isFile() || await realpath(source) !== source) throw new Error('Invalid package file: ' + path)
  await copyFile(source, output)
}

function run(program, args) {
  execFileSync(program, args, { cwd: staging, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } })
}

try {
  const runtime = await download(`https://github.com/electron/electron/releases/download/v${electron.version}/`, zip, checksums[zip])
  const node = await download('https://nodejs.org/dist/v24.13.0/', nodeName + '.tar.xz', nodeHashes[arch])
  run('unzip', ['-q', runtime, '-d', app])
  await rename(join(app, 'electron'), join(app, 'repro'))
  await rm(join(resources, 'default_app.asar'))
  run('tar', ['-xJf', node, nodeName + '/bin/node', nodeName + '/LICENSE'])
  await mkdir(join(resources, 'helpers'))
  await rename(join(staging, nodeName, 'bin/node'), join(resources, 'helpers/node'))
  await bundleWorkspace(join(resources, 'workspace'), join(resources, 'Licenses'), {
    linux: true, nodeLicense: join(staging, nodeName, 'LICENSE'),
  })

  // Electron loads resources/app on launch. Exclude stale outputs, dev dependencies
  // and the Windows installer/updater from the Linux distribution.
  const dest = join(resources, 'app/dist')
  await mkdir(dest, { recursive: true })
  for (const file of [
    'main.cjs', 'preload.cjs', 'workspace-preload.cjs', 'popover.html', 'popover.css', 'popover.js',
    'tray-idle-16.png', 'tray-idle-32.png', 'tray-active-16.png', 'tray-active-32.png',
  ]) await copy('windows/dist/' + file, join(dest, file))
  const manifest = {
    name: 'repro', productName: 'Repro', desktopName: 'dev.repro.Repro.desktop',
    version, main: 'dist/main.cjs', license: desktop.license,
  }
  await writeFile(join(resources, 'app/package.json'), JSON.stringify(manifest, null, 2) + '\n')
  await copy('linux/install.sh', join(app, 'install.sh'))
  for (const path of ['repro', 'resources/helpers/node', 'install.sh']) await chmod(join(app, path), 0o755)

  const archive = name + '.tar.gz'
  // Keep the build machine's account and extended attributes out of releases.
  const bsd = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('bsdtar')
  const options = bsd ? ['--uid', '0', '--gid', '0', '--no-xattrs', '--no-acls', '--no-fflags']
    : ['--owner=0', '--group=0', '--sort=name', '--mtime=@946684800']
  run('tar', [...options, '--numeric-owner', '-czf', archive, name])
  const output = join(releases, archive)
  await rename(join(staging, archive), output)
  const checksum = `${await sha256(output)}  ${archive}\n`
  await writeFile(output + '.sha256', checksum)
  console.log(checksum.trimEnd())
} finally {
  await rm(staging, { recursive: true, force: true })
}
