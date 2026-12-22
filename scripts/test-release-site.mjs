import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { filenames, prepareSite } from './release-site.mjs'

test('desktop releases keep standalone Web and Android downloads until the next full release', t => {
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
Android app <span>v{repro.version} · APK · 6.3 MB</span>
Source code <span>v{repro.version} · ZIP · 1.6 MB</span>`)
  write(releases, "export const reproReleases = ['Repro-0.1.5-Android.apk', 'appcast.xml']")
  for (const path of ['worker.ts', 'worker.test.ts', 'public/_headers']) write(path, "'appcast.xml'")
  for (const version of ['0.1.6', '0.1.6', '0.1.7', '0.1.8', '0.1.9', '0.1.10']) {
    if (version === '0.1.9') {
      write(page, read(page).split('\n').filter(line => !/webBundle|Web bundle|Source code/.test(line)).join('\n'))
    }
    const appsOnly = ['0.1.9', '0.1.10'].includes(version)
    const desktop = !['0.1.8', '0.1.10'].includes(version)
    const names = Object.values(filenames(version, desktop))
    assert.equal(names.length, desktop ? 3 : 6)
    const source = 'repro-' + version + '-source.zip'
    for (const name of [...names, source]) writeFileSync(join(dir, name), name)
    prepareSite(root, dir, version, desktop)
    const standalone = desktop ? (appsOnly ? '0.1.8' : '0.1.5') : version
    assert.ok(read(data).includes('prebuilt ' + standalone + ' Web bundle'))
    assert.ok(read(page).includes('Repro-' + standalone + '-Android.apk'))
    assert.equal(read(page).includes('Repro-' + standalone + '-Web.zip'), !appsOnly)
    assert.equal(read(page).includes('Web bundle <span>v' + (desktop ? standalone : '{repro.version}')), !appsOnly)
    assert.ok(read(page).includes('Android app <span>v' + (desktop ? standalone : '{repro.version}')))
    for (const name of names) assert.equal(read(releases).split(name).length, 2)
    assert.ok(read(page).includes('Repro-Setup-' + version + '-x64.exe'))
    assert.ok(read(page).includes('Repro-' + version + '-macOS-arm64.zip'))
    assert.equal(read('public/repro/' + source), source)
  }
})
