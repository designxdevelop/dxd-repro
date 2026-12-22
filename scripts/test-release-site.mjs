import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { filenames, prepareSite } from './release-site.mjs'
import { hasCurrentDownloads } from './publish-release.mjs'

test('deployment checks each current app link and does not require a source link', () => {
  const version = '1.1.0'
  const { mac, windows, android } = filenames(version)
  const links = [mac, windows, android].map(name => `<a class="download" href="/repro/downloads/${name}" download>${name}</a>`).join('')
  assert.ok(hasCurrentDownloads(links, version))
  assert.ok(hasCurrentDownloads(links.replaceAll('href="/', 'href="https://designxdevelop.com/'), version))
  for (const name of [mac, windows, android]) {
    assert.ok(!hasCurrentDownloads(links.replace(name, name.replace(version, '0.1.5')), version))
  }
  assert.ok(!hasCurrentDownloads(links.replaceAll('href=', 'src='), version))
})

test('one version refreshes every app on both the legacy and app-only download page', t => {
  const root = mkdtempSync(join(tmpdir(), 'repro-downloads-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'dist')
  for (const path of ['src/data', 'src/pages', 'public/repro', 'dist']) mkdirSync(join(root, path), { recursive: true })
  const write = (path, text) => writeFileSync(join(root, path), text)
  const read = path => readFileSync(join(root, path), 'utf8')
  const data = 'src/data/repro.ts'
  const page = 'src/pages/repro.astro'
  const releases = 'src/data/repro-releases.ts'
  write(data, `version: '0.1.5', source: '/repro/repro-0.1.5-source.zip', digest: '${'a'.repeat(64)}', prebuilt 0.1.5 Web bundle`)
  write(page, `const macApp = reproDownloadPath + 'Repro-0.1.5-macOS-arm64.zip';
const windowsApp = reproDownloadPath + 'Repro-Setup-0.1.5-x64.exe';
const webBundle = reproDownloadPath + 'Repro-0.1.5-Web.zip';
const androidApk = reproDownloadPath + 'Repro-0.1.5-Android.apk';
Mac app <span>v{repro.version} · ZIP · 50.0 MB</span>
Web bundle <span>v{repro.version} · ZIP · 1.7 MB</span>
Android app <span>v0.1.5 · APK · 6.3 MB</span>
Source code <span>v{repro.version} · ZIP · 1.6 MB</span>`)
  write(releases, "export const reproReleases = ['Repro-0.1.5-Android.apk', 'appcast.xml']")
  for (const path of ['worker.ts', 'worker.test.ts', 'public/_headers']) write(path, "'appcast.xml'")
  for (const version of ['0.1.8', '1.1.0', '1.1.0', '1.1.1']) {
    const appsOnly = version !== '0.1.8'
    if (appsOnly) {
      write(page, read(page).split('\n').filter(line => !/webBundle|Web bundle|Source code/.test(line)).join('\n'))
    }
    const names = Object.values(filenames(version))
    assert.equal(names.length, 6)
    const source = 'repro-' + version + '-source.zip'
    for (const name of [...names, source]) writeFileSync(join(dir, name), name)
    prepareSite(root, dir, version)
    assert.ok(read(data).includes('prebuilt ' + version + ' Web bundle'))
    assert.ok(read(page).includes('Repro-' + version + '-Android.apk'))
    assert.equal(read(page).includes('Repro-' + version + '-Web.zip'), !appsOnly)
    assert.equal(read(page).includes('Web bundle <span>v{repro.version}'), !appsOnly)
    assert.ok(read(page).includes('Android app <span>v{repro.version}'))
    for (const name of names) assert.equal(read(releases).split(name).length, 2)
    assert.ok(read(page).includes('Repro-Setup-' + version + '-x64.exe'))
    assert.ok(read(page).includes('Repro-' + version + '-macOS-arm64.zip'))
    assert.equal(read('public/repro/' + source), source)
  }
})
