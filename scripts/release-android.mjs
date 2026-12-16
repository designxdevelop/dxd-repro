// Build with :app:assembleRelease separately so the Gradle process never needs the signing credentials.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const appId = 'com.designxdevelop.repro'
const usage = `Usage: node scripts/release-android.mjs [--verify signed.apk] [--previous earlier.apk] [--out-dir directory]

Set ANDROID_HOME and REPRO_ANDROID_CERT_SHA256 (the certificate fingerprint).
For signing, also set REPRO_ANDROID_KEYSTORE (absolute path outside the project),
REPRO_ANDROID_KEY_ALIAS and REPRO_ANDROID_STORE_PASSWORD. Set REPRO_ANDROID_KEY_PASSWORD
if it differs. Build the release APK before supplying signing credentials. See android/README.md.`

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function required(key) {
  check(process.env[key], `Missing ${key}.`)
  return process.env[key]
}

// Keep signer values out of subprocess arguments and diagnostics, including tool failures.
function run(binary, args, input) {
  const { PATH, JAVA_HOME, HOME, TMPDIR } = process.env
  const result = spawnSync(binary, args, {
    env: { PATH, JAVA_HOME, HOME, TMPDIR, LC_ALL: 'C' },
    maxBuffer: 64 * 1024 * 1024,
    input,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  check(!result.error && result.status === 0, `${basename(binary)} ${args[0]} failed. Check the build tools, file and signing configuration.`)
  return result.stdout
}

function inspect(apk, tools) {
  const badging = run(join(tools, 'aapt'), ['dump', 'badging', apk]).toString()
  const pkg = badging.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'/m)
  check(pkg?.[1] === appId, 'Expected the Repro Android release package.')
  const manifest = run(join(tools, 'aapt'), ['dump', 'xmltree', apk, 'AndroidManifest.xml']).toString()
  check(!/^application-debuggable/m.test(badging) && !/android:(?:debuggable|testOnly)\(/.test(manifest),
    'A debug or test APK cannot be distributed.')
  check(manifest.includes(`"${appId}.clips"`) && badging.includes("launchable-activity: name='dev.repro.recorder.MainActivity'"),
    'Unexpected launch activity or file provider.')
  check(/android:allowBackup\([^)]+\)=\(type 0x12\)0x0\b/.test(manifest) &&
    /android:usesCleartextTraffic\([^)]+\)=\(type 0x12\)0x0\b/.test(manifest), 'Unexpected backup or network policy.')
  return { version: pkg[3], code: Number(pkg[2]) }
}

function checkContents(apk, tools) {
  run(join(tools, 'zipalign'), ['-c', '-P', '16', '4', apk])
  const entries = run('unzip', ['-Z1', apk]).toString()
  check(!/(?:^|\/)(?:\.env(?:\.[^/\n]*)?|[^/\n]+\.(?:p12|p8|pem|jks|keystore|key|pair|sqlite|mp4|wav))$/im.test(entries),
    'Found a private or unexpected file in the APK.')
  const data = run('unzip', ['-p', apk]).toString('latin1')
  check(!/\/(?:Users|home)\/[^/\s]+\/|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:rp_|sk-)[A-Za-z0-9_-]{35,}/.test(data),
    'Found a local path or potential credential in the APK.')
  check(run('unzip', ['-p', apk, 'assets/LICENSE']).equals(readFileSync(join(root, 'LICENSE'))) &&
    entries.includes('assets/THIRD_PARTY_NOTICES.txt') && entries.includes('META-INF/androidx/annotation/annotation/LICENSE.txt'),
    'Missing Repro license or third-party notices.')
}

function checkSignature(apk, tools, fingerprint) {
  const report = run(join(tools, 'apksigner'), ['verify', '--verbose', '--print-certs', apk]).toString()
  const actual = report.match(/^Signer #1 certificate SHA-256 digest: ([0-9a-f]+)$/im)?.[1]
  check(/^Number of signers: 1$/m.test(report) && actual?.toLowerCase() === fingerprint, 'Signing certificate mismatch.')
  check(!/^Signer #1 certificate DN: .*CN=Android Debug\b/im.test(report), 'Refusing an Android debug certificate.')
  check(/^Verified using v[23] scheme .*: true$/m.test(report), 'Missing a verified APK v2 or v3 signature.')
}

function sign(unsigned, apk, tools) {
  const keystore = required('REPRO_ANDROID_KEYSTORE')
  check(isAbsolute(keystore) && !realpathSync(keystore).startsWith(realpathSync(root) + sep) && statSync(keystore).isFile(),
    'Use an absolute keystore file path outside the project.')
  const alias = required('REPRO_ANDROID_KEY_ALIAS')
  const password = required('REPRO_ANDROID_STORE_PASSWORD')
  const keyPassword = process.env.REPRO_ANDROID_KEY_PASSWORD || password
  check(!/[\r\n]/.test(password + keyPassword), 'Passwords must be single lines.')
  run(join(tools, 'apksigner'), [
    'sign', '--ks', keystore, '--ks-key-alias', alias,
    '--ks-pass', 'stdin', '--key-pass', 'stdin', '--v4-signing-enabled', 'false',
    '--out', apk, unsigned,
  ], `${password}\n${keyPassword}\n`)
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    verify: { type: 'string' }, previous: { type: 'string' }, 'out-dir': { type: 'string' },
  } })
  if (values.help) return console.log(usage)
  const verify = values.verify !== undefined
  check(!verify || !values['out-dir'], 'Cannot combine --verify and --out-dir.')
  const fingerprint = required('REPRO_ANDROID_CERT_SHA256').replaceAll(':', '').toLowerCase()
  check(/^[a-f0-9]{64}$/.test(fingerprint), 'Expected the SHA-256 fingerprint of the release certificate.')
  const tools = join(required('ANDROID_HOME'), 'build-tools', process.env.REPRO_ANDROID_BUILD_TOOLS || '36.1.0')
  const source = verify ? resolve(values.verify) : join(root, 'android/app/build/outputs/apk/release/app-release-unsigned.apk')
  const { version, code } = inspect(source, tools)
  checkContents(source, tools)
  if (values.previous !== undefined) {
    const previous = resolve(values.previous)
    checkSignature(previous, tools, fingerprint)
    check(inspect(previous, tools).code < code, 'An update must increase the previous versionCode.')
  }

  const dir = values['out-dir'] ? resolve(values['out-dir']) : join(root, 'artifacts/releases')
  if (!verify) mkdirSync(dir, { recursive: true })
  const staging = verify ? null : mkdtempSync(join(dir, '.signing-'))
  try {
    const name = `Repro-${version}-Android.apk`
    const staged = staging ? join(staging, name) : source
    if (staging) sign(source, staged, tools)
    checkSignature(staged, tools, fingerprint)
    if (staging) {
      checkContents(staged, tools)
      const signed = inspect(staged, tools)
      check(signed.code === code && signed.version === version, 'APK version changed during signing.')
      copyFileSync(staged, join(dir, name), constants.COPYFILE_EXCL)
    }
    const hash = createHash('sha256').update(readFileSync(staged)).digest('hex')
    console.log(`${appId} version ${version} (${code}), certificate SHA-256 ${fingerprint}`)
    console.log(`${hash}  ${staging ? join(dir, name) : source}`)
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
