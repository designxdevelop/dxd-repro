import { build } from 'esbuild'
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const source = name => join(root, name)
const read = name => readFile(source(name), 'utf8')

async function notices(licenses, inputs, mac, nodeLicense) {
  const modules = new Set(['react', 'react-dom', 'scheduler', 'lucide-react', '@fontsource-variable/geist',
    '@fontsource-variable/geist-mono', 'qrcode.react', 'idb'])
  for (const filename of inputs) {
    const path = filename.replaceAll('\\', '/').match(/^node_modules\/((?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+)/)
    if (path) modules.add(path[1])
  }
  await mkdir(licenses, { recursive: true })
  const mit = (await read('LICENSE')).replaceAll('\r\n', '\n')
  await writeFile(join(licenses, 'Repro.txt'), mit)
  if (mac) await cp(resolve(dirname(process.execPath), '../LICENSE'), join(licenses, 'Node.txt'))
  else if (nodeLicense) await cp(nodeLicense, join(licenses, 'Node.txt'))
  const credits = []
  for (const dependency of [...modules].sort()) {
    const dir = join('node_modules', dependency)
    const manifest = JSON.parse(await read(join(dir, 'package.json')))
    credits.push(`${manifest.name} ${manifest.version} (${manifest.license})`)
    const files = (await readdir(source(dir))).filter(name => /^(license|licence|copyright|notice|copying)(\.|$)/i.test(name))
    for (const file of files.sort()) credits.push((await read(join(dir, file))).replaceAll('\r\n', '\n'))
    if (!files.length) {
      const readme = (await read(join(dir, 'README.md')).catch(() => '')).replaceAll('\r\n', '\n')
      const license = readme.match(/^#+ (?:license|copyright)\s*\n[\s\S]+/im)
      if (license) credits.push(license[0])
      else throw new Error(`Missing packaged license for ${dependency}.`)
    }
  }
  // qrcode.react's ISC license refers to an embedded MIT generator whose license file is omitted from npm.
  const qr = (await read('node_modules/qrcode.react/lib/esm/index.js')).replaceAll('\r\n', '\n')
  const notice = qr.match(/@license (QR Code generator library[^\n]+)\n\s*\* (Copyright \(c\) Project Nayuki\.)\n\s*\* SPDX-License-Identifier: MIT/)
  if (!notice || !mit.startsWith('MIT License\n') || !mit.includes('Permission is hereby granted')) {
    throw new Error('Check the embedded QR Code generator license before distributing.')
  }
  credits.push(notice[1], mit.replace(/^Copyright .+$/m, notice[2]))
  await writeFile(join(licenses, 'Packages.txt'), credits.join('\n\n'))
}

async function copyRuntime(workspace, mac, win, linux) {
  // Only package named files and assets referenced by the built client. Ignore local state and stale builds.
  const files = [
    'dist/index.html', 'dist/example.jpg', 'dist/example.mp4', 'dist/icon-192.png', 'dist/icon-512.png',
    'dist/repro.svg', 'dist/repro.webmanifest', '.agents/plugins/marketplace.json',
    'plugins/repro/plugin.json', 'plugins/repro/assets/repro.svg', 'plugins/repro/assets/catalog.json',
    'plugins/repro/assets/inbox.html', 'plugins/repro/scripts/discovery.mjs', 'plugins/repro/scripts/server.mjs',
    'plugins/repro/scripts/recorder.mjs',
    'plugins/repro/skills/review-feedback/SKILL.md', 'plugins/repro/skills/setup/SKILL.md',
  ]
  if (mac) files.push('scripts/setup-android-usb.mjs', 'plugins/repro/scripts/start-macos.sh')
  if (win) files.push('scripts/setup-android-usb.mjs', 'plugins/repro/scripts/start-windows.cmd')
  if (linux) files.push('plugins/repro/scripts/start-linux.sh')
  const html = await read('dist/index.html')
  for (const [, file] of html.matchAll(/(?:src|href)="\/assets\/([\w-]+\.(?:js|css))"/g)) {
    files.push('dist/assets/' + file)
    if (file.endsWith('.css')) {
      const css = await read('dist/assets/' + file)
      for (const [, font] of css.matchAll(/\/assets\/([\w-]+\.woff2)/g)) files.push('dist/assets/' + font)
    }
  }
  if (!files.some(file => file.endsWith('.js'))) throw new Error('Build the web client with npm run build first.')
  // A host launching an installed desktop plugin may lack Node in its login PATH.
  files.push('plugins/repro/mcp.json')
  for (const file of new Set(files)) {
    const platform = mac ? 'macos' : win ? 'windows' : linux ? 'linux' : null
    const manifest = platform && file === 'plugins/repro/mcp.json' ? 'plugins/repro/mcp.' + platform + '.json' : file
    const path = source(manifest)
    if (!(await lstat(path)).isFile() || await realpath(path) !== path) throw new Error(`Invalid package file: ${file}`)
    await cp(path, join(workspace, file))
  }
}

export async function bundleWorkspace(workspace, licenses, { mac = false, win = false, linux = false, nodeLicense = undefined } = {}) {
  await copyRuntime(workspace, mac, win, linux)
  const bundled = await build({
    absWorkingDir: root,
    entryPoints: { 'server/index': 'server/index.ts', 'scripts/install-plugin': 'scripts/install-plugin.mjs' },
    outdir: resolve(workspace), bundle: true, platform: 'node', target: 'node24', format: 'esm',
    outExtension: { '.js': '.mjs' }, metafile: true, external: ['vite'],
    // The imported agent CLI remains a library when embedded in the workspace.
    define: { 'import.meta.main': 'false' },
    banner: { js: "import { createRequire as __reproRequire } from 'node:module'; const require = __reproRequire(import.meta.url);" },
  })
  await notices(licenses, Object.keys(bundled.metafile.inputs), mac, nodeLicense)
}
