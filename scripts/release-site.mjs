import { readFileSync, writeFileSync, statSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

export function filenames(version, desktop = false) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version')
  const apps = {
    mac: `Repro-${version}-macOS-arm64.zip`,
    windows: `Repro-Setup-${version}-x64.exe`,
    portable: `Repro-${version}-Windows-x64.zip`,
  }
  return desktop ? apps : {
    ...apps,
    android: `Repro-${version}-Android.apk`,
    ios: `Repro-${version}-iOS-Simulator.zip`,
    web: `Repro-${version}-Web.zip`,
  }
}

// Keep earlier immutable downloads available. Fail if the site layout has changed.
export function prepareSite(site, dir, version, desktop = false) {
  const files = filenames(version, desktop)
  const source = `repro-${version}-source.zip`
  const read = path => readFileSync(join(site, path), 'utf8')
  const write = (path, data) => writeFileSync(join(site, path), data)
  function replace(text, pattern, value) {
    if (!text.match(pattern)) throw new Error('Missing website field ' + pattern)
    return text.replace(pattern, value)
  }
  let data = read('src/data/repro.ts')
  const previous = data.match(/version: '([\d.]+)'/)?.[1]
  if (!previous || version.localeCompare(previous, 'en', { numeric: true }) < 0) throw new Error('Refusing website downgrade')
  data = replace(data, /version: '[\d.]+'/, `version: '${version}'`)
  data = replace(data, /source: '\/repro\/repro-[\d.]+-source.zip'/, `source: '/repro/${source}'`)
  data = replace(data, /digest: '[a-f0-9]{64}'/, `digest: '${sha256(join(dir, source))}'`)
  if (!desktop) data = data.replace(/prebuilt [\d.]+ Web bundle/, `prebuilt ${version} Web bundle`)
  data = data
    .replace(/Install v[\d.]+ once/, 'Install the Windows app once')
    .replace('move it to Applications. To build', 'move it to Applications. Repro checks for updates automatically. To build')
    .replace('Run Repro from the system tray to open the local recorder in your browser, connect a Git repo for Codex, or copy MCP config.',
      'Choose Open Repro from the tray to browse recordings and sessions. Add your Git folders once and choose a workspace before recording.')
  write('src/data/repro.ts', data)
  let page = read('src/pages/repro.astro')
  for (const [key, variable, label] of [
    ['mac', 'macApp', 'Mac app'], ['windows', 'windowsApp', 'Windows app'],
    ['web', 'webBundle', 'Web bundle'], ['android', 'androidApk', 'Android app'], ['source', null, 'Source code'],
  ]) {
    // The app-only download page still publishes the archives for existing URLs.
    if (key === 'web' && !page.includes('const webBundle =')) continue
    if (key === 'source' && !page.includes('Source code <span>')) continue
    if (desktop && (key === 'android' || key === 'web')) {
      // Preserve each earlier build's own label when the page version changes.
      page = page.replace(label + ' <span>v{repro.version}', label + ' <span>v' + previous)
      continue
    }
    const name = files[key] ?? source
    if (variable) {
      const prefix = 'const ' + variable + ' = reproDownloadPath + '
      page = replace(page, new RegExp('const ' + variable + " = reproDownloadPath [ +]+'[^']+';"), prefix + "'" + name + "';")
    }
    if (key === 'windows') continue
    const size = (statSync(join(dir, name)).size / 1e6).toFixed(1)
    page = replace(page, new RegExp(label + ' <span>v[^·]+· (ZIP|APK) · [0-9.]+ MB'),
      label + ' <span>v{repro.version} · $1 · ' + size + ' MB')
  }
  write('src/pages/repro.astro', page)
  let list = read('src/data/repro-releases.ts')
  const additions = [...Object.values(files), 'appcast.xml'].filter(name => !list.includes(`'${name}'`))
  if (additions.length) list = replace(list, /export const reproReleases = \[/,
    '$&' + additions.map(name => `\n  '${name}',`).join(''))
  write('src/data/repro-releases.ts', list)
  for (const path of ['worker.ts', 'worker.test.ts']) {
    let code = read(path)
    if (!code.includes("'appcast.xml'")) {
      code = path === 'worker.ts'
        ? replace(code, /name === 'latest.yml' \? 'application\/yaml'/, "$&\n        : name === 'appcast.xml' ? 'application/rss+xml'")
        : replace(code, /\['latest.yml', 'application\/yaml'\],/, "$&\n    ['appcast.xml', 'application/rss+xml'],")
      code = replace(code, /(name|file) === 'latest.yml' \? 'no-store'/, "($1 === 'latest.yml' || $1 === 'appcast.xml') ? 'no-store'")
      write(path, code)
    }
  }
  const headers = read('public/_headers')
  if (!headers.includes('/repro/' + source)) write('public/_headers',
    headers.trimEnd() + `\n\n/repro/${source}\n  Content-Disposition: attachment; filename="${source}"\n  X-Robots-Tag: noindex\n`)
  copyFileSync(join(dir, source), join(site, 'public/repro', source))
}
