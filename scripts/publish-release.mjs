import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { appcast, downloads } from './appcast.mjs'
import { filenames, prepareSite, sha256 } from './release-site.mjs'

const dir = 'artifacts/distribution'
const site = 'https://designxdevelop.com/repro/'
const feeds = ['latest.yml', 'appcast.xml']
const file = name => dir + '/' + name
const git = (...args) => execFileSync('git', ['-C', 'site', ...args], { encoding: 'utf8' }).trim()

export function validateFeeds(version, read, key) {
  const { mac, windows } = filenames(version)
  const installer = read(windows)
  const hash = createHash('sha512').update(installer).digest('base64')
  const latest = JSON.parse(read('latest.yml'))
  const [entry] = latest.files
  if (latest.version !== version || latest.sha512 !== hash || latest.path !== windows ||
      latest.files.length !== 1 || entry.url !== windows || entry.size !== installer.length || entry.sha512 !== hash) {
    throw new Error('Windows feed does not match the installer')
  }
  const xml = read('appcast.xml').toString()
  const signature = xml.match(/sparkle:edSignature="([a-zA-Z0-9+/=]+)"/)?.[1]
  const [major, minor, patch] = version.split('.').map(Number)
  if (!signature || xml !== appcast(version, major * 1e6 + minor * 1000 + patch, read(mac), signature, key)) {
    throw new Error('Unexpected appcast')
  }
}

function upload(name) {
  const args = ['--endpoint-url', 'https://443d20e37c03fd9af4ee799444a4569e.r2.cloudflarestorage.com',
    's3api', 'put-object', '--bucket', 'dxd-repro-releases', '--key', name, '--body', file(name)]
  if (!feeds.includes(name)) args.push('--if-none-match', '*')
  try {
    execFileSync('aws', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    if (feeds.includes(name) || !/PreconditionFailed|412/.test(error.stderr)) throw error
    // A retry may reuse identical artifacts, never replace immutable bytes.
    const existing = file(name) + '.existing'
    execFileSync('aws', [...args.slice(0, 3), 'get-object', ...args.slice(4, 8), existing])
    if (sha256(existing) !== sha256(file(name))) throw new Error('Already published different bytes for ' + name)
  }
}

async function check(url, digest, feed = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) })
  if (!response.ok || (feed && !response.headers.get('cache-control')?.includes('no-store'))) {
    throw new Error('Invalid download response for ' + url)
  }
  const hash = createHash('sha256')
  for await (const chunk of response.body) hash.update(chunk)
  if (hash.digest('hex') !== digest) throw new Error('Public checksum mismatch for ' + url)
}

async function publish(version, source, names) {
  const checksums = new Map([...names, source, ...feeds].map(name => [name, sha256(file(name))]))
  for (const name of names) upload(name)
  git('add', '--', 'src/data/repro.ts', 'src/data/repro-releases.ts', 'src/pages/repro.astro',
    'worker.ts', 'worker.test.ts', 'public/_headers', 'public/repro/' + source)
  if (git('diff', '--cached', '--name-only')) {
    git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit', '-m', 'Publish Repro ' + version)
    git('push', 'origin', 'HEAD:main')
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    const page = await fetch(site, { signal: AbortSignal.timeout(20000) })
    if (page.ok && hasCurrentDownloads(await page.text(), version)) break
    if (attempt === 59) throw new Error('Site deployment timed out. Check dxd-2026 CI before retrying.')
    await delay(15000)
  }
  await check(site + source, checksums.get(source))
  for (const name of names) await check(downloads + name, checksums.get(name))
  for (const name of feeds) {
    upload(name)
    await check(downloads + name, checksums.get(name), true)
  }
}

// The public page links to GitHub for source. Poll the actual installer links
// before checking all six files and the source archive by their direct URLs.
export function hasCurrentDownloads(html, version) {
  const { mac, windows, android } = filenames(version)
  const links = new Set(Array.from(html.matchAll(/<a\s[^>]*?\bhref=["']([^"']+)["']/gi), match => match[1]))
  return [mac, windows, android].every(name => links.has(downloads + name) ||
    links.has(new URL(downloads + name).pathname))
}

if (import.meta.main) {
  const { version } = JSON.parse(readFileSync('package.json'))
  const tag = process.env.REPRO_RELEASE_TAG
  if (tag !== 'v' + version) throw new Error('Expected a matching version tag')
  const source = `repro-${version}-source.zip`
  const names = Object.values(filenames(version))
  for (const name of names) if (!statSync(file(name)).size) throw new Error('Empty artifact ' + name)
  validateFeeds(version, name => readFileSync(file(name)), process.env.SPARKLE_PUBLIC_KEY)
  if (process.argv[2] === 'prepare') {
    execFileSync('git', ['archive', '--format=zip', '--prefix=Repro/', '--output=' + file(source), 'refs/tags/' + tag])
    prepareSite('site', dir, version)
  } else if (process.argv[2] === 'publish') {
    await publish(version, source, names)
  } else throw new Error('Expected prepare or publish')
}
