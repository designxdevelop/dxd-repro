import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).trim()
const read = (path) => readFileSync(path, 'utf8')

function buildNumber(version) {
  if (!/^(0|[1-9]\d*)(?:\.(0|[1-9]\d{0,2})){2}$/.test(version)) {
    throw new Error('Expected a stable MAJOR.MINOR.PATCH version with minor and patch at most 999.')
  }
  const [major, minor, patch] = version.split('.').map(Number)
  const number = major * 1_000_000 + minor * 1_000 + patch
  if (!Number.isSafeInteger(number)) {
    throw new Error('Version exceeds the macOS build number range.')
  }
  return number
}

export function releaseFiles(version) {
  const files = new Map()
  const current = JSON.parse(read('package.json')).version
  if (buildNumber(version) <= buildNumber(current)) throw new Error(`Version must be higher than ${current}.`)

  for (const path of ['package.json', 'package-lock.json', 'windows/package.json', 'windows/package-lock.json',
    'plugins/repro/plugin.json']) {
    const pkg = JSON.parse(read(path))
    const isLock = path.endsWith('-lock.json')
    if (pkg.version !== current || (isLock && pkg.packages?.['']?.version !== current)) {
      throw new Error(`Expected version ${current} in ${path}.`)
    }
    pkg.version = version
    if (isLock) pkg.packages[''].version = version
    files.set(path, JSON.stringify(pkg, null, 2) + '\n')
  }

  const config = 'ios/Config/Repro.xcconfig'
  const ios = read(config)
  const marketing = /^MARKETING_VERSION = (\d+\.\d+(?:\.\d+)?)$/m
  const build = /^CURRENT_PROJECT_VERSION = ([1-9]\d*)$/m
  const previous = ios.match(marketing)?.[1]
  const nextBuild = Number(ios.match(build)?.[1]) + 1
  if (!previous || !Number.isSafeInteger(nextBuild) || buildNumber(version) <= buildNumber(
    previous.split('.').length === 2 ? previous + '.0' : previous)) {
    throw new Error(`Cannot advance the iPhone version in ${config}.`)
  }
  files.set(config, ios.replace(marketing, 'MARKETING_VERSION = ' + version)
    .replace(build, 'CURRENT_PROJECT_VERSION = ' + nextBuild))
  const gradle = 'android/app/build.gradle.kts'
  const source = read(gradle)
  const code = /^(\s*versionCode = )(\d+)$/m
  const name = /^(\s*versionName = )"(\d+\.\d+\.\d+)"$/m
  const nextCode = Number(source.match(code)?.[2]) + 1
  const previousAndroid = source.match(name)?.[2]
  if (!previousAndroid || buildNumber(version) <= buildNumber(previousAndroid) ||
      !Number.isInteger(nextCode) || nextCode > 2100000000) {
    throw new Error(`Cannot bump Android version in ${gradle}.`)
  }
  files.set(gradle, source.replace(code, (_, prefix) => prefix + nextCode).replace(name, `$1"${version}"`))
  return files
}

function main() {
  const { values, positionals } = parseArgs({
    options: { 'dry-run': { type: 'boolean' } }, allowPositionals: true,
  })
  if (positionals.length !== 1) throw new Error('Usage: npm run release -- MAJOR.MINOR.PATCH [--dry-run]')
  const [version] = positionals
  const tags = [`v${version}`, `v${version}-desktop`]
  const tag = tags[0]
  const files = releaseFiles(version)
  if (git('branch', '--show-current') !== 'main') throw new Error('Switch to main before releasing.')
  if (git('status', '--porcelain', '--untracked-files=normal')) throw new Error('Release requires a clean working tree.')
  const remote = git('ls-remote', '--refs', 'origin', 'refs/heads/main', ...tags.map(name => 'refs/tags/' + name)).split('\n')
  if (!remote.includes(`${git('rev-parse', 'HEAD')}\trefs/heads/main`)) throw new Error('HEAD must match origin/main.')
  for (const name of tags) {
    if (git('tag', '--list', name) || remote.some(ref => ref.endsWith(`\trefs/tags/${name}`))) {
      throw new Error(`Tag ${name} already exists.`)
    }
  }

  const push = ['push', '--atomic', '--no-follow-tags', 'origin', 'refs/heads/main', `refs/tags/${tag}`]
  if (values['dry-run']) {
    console.log(`Dry run. Would update ${[...files.keys()].join(', ')}, commit, tag ${tag} and push main and ${tag} to origin.`)
    return
  }

  for (const [path, content] of files) writeFileSync(path, content)
  git('commit', '-m', `Release ${tag}`, '--', ...files.keys())
  git('tag', '-a', tag, '-m', `Release ${tag}`)
  try {
    git(...push)
  } catch {
    throw new Error(`Local release commit and tag retained. Check origin before retrying with git ${push.join(' ')}`)
  }
  console.log(`Pushed main and ${tag}. Check GitHub Actions for release progress.`)
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
