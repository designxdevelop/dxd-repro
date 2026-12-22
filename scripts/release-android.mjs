// Build with :app:assembleRelease or :app:bundleRelease before loading signing credentials.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { copyFileSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const appId = 'com.designxdevelop.repro'
const usage = `Usage: node scripts/release-android.mjs [--bundle] [--verify file.apk|file.aab] [--previous file] [--out-dir directory]

Default is a direct-download APK (requires ANDROID_HOME). --bundle signs a Play AAB
(requires JAVA_HOME and REPRO_ANDROID_BUNDLETOOL pointing to bundletool-all.jar).
Set REPRO_ANDROID_CERT_SHA256 to the expected signing certificate fingerprint.
For signing, also set REPRO_ANDROID_KEYSTORE (absolute path outside the project),
REPRO_ANDROID_KEY_ALIAS and REPRO_ANDROID_STORE_PASSWORD. Set REPRO_ANDROID_KEY_PASSWORD
if it differs. Build the release before supplying signing credentials. See android/README.md.`

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function required(key) {
  check(process.env[key], `Missing ${key}.`)
  return process.env[key]
}

// Keep signer values out of subprocess arguments and diagnostics, including tool failures.
function run(binary, args, input, extraEnv) {
  const { PATH, JAVA_HOME, HOME, TMPDIR } = process.env
  const result = spawnSync(binary, args, {
    env: { PATH, JAVA_HOME, HOME, TMPDIR, LC_ALL: 'C', ...extraEnv },
    maxBuffer: 64 * 1024 * 1024,
    input,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  check(!result.error && result.status === 0, `${basename(binary)} ${args[0]} failed. Check the build tools, file and signing configuration.`)
  return result.stdout
}

function jdk(tool) {
  return join(required('JAVA_HOME'), 'bin', tool)
}

function inspectBundle(path) {
  const args = ['-jar', required('REPRO_ANDROID_BUNDLETOOL')]
  run(jdk('java'), [...args, 'validate', '--bundle=' + path])
  const manifest = run(jdk('java'), [...args, 'dump', 'manifest', '--bundle=' + path, '--module=base']).toString()
  const header = manifest.match(/<manifest\s[^>]*>/)?.[0] ?? ''
  const app = manifest.match(/<application\s[^>]*>/)?.[0] ?? ''
  const version = header.match(/android:versionName="(\d+\.\d+\.\d+)"/)?.[1]
  const code = Number(header.match(/android:versionCode="(\d+)"/)?.[1])
  check(header.includes(` package="${appId}"`) && version && code, 'Expected the Repro Android release package.')
  check(!/android:(?:debuggable|testOnly)=/.test(app), 'A debug or test bundle cannot be distributed.')
  check(app.includes('android:allowBackup="false"') && app.includes('android:usesCleartextTraffic="false"'),
    'Unexpected backup or network policy.')
  check(manifest.includes(`android:authorities="${appId}.clips"`) &&
    manifest.includes('android:name="dev.repro.recorder.MainActivity"'), 'Unexpected launch activity or file provider.')
  return { version, code }
}

function inspect(apk, tools) {
  if (apk.endsWith('.aab')) return inspectBundle(apk)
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

function checkContents(file, tools) {
  const bundle = file.endsWith('.aab')
  if (!bundle) run(join(tools, 'zipalign'), ['-c', '-P', '16', '4', file])
  const entries = run('unzip', ['-Z1', file]).toString()
  check(!/(?:^|\/)(?:\.env(?:\.[^/\n]*)?|[^/\n]+\.(?:p12|p8|pem|jks|keystore|key|pair|sqlite|mp4|wav))$/im.test(entries),
    'Found a private or unexpected file in the Android release.')
  const data = run('unzip', ['-p', file]).toString('latin1')
  check(!/\/(?:Users|home)\/[^/\s]+\/|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?:rp_|sk-)[A-Za-z0-9_-]{35,}/.test(data),
    'Found a local path or potential credential in the Android release.')
  check(run('unzip', ['-p', file, bundle ? 'base/assets/LICENSE' : 'assets/LICENSE']).equals(readFileSync(join(root, 'LICENSE'))) &&
    entries.includes('assets/THIRD_PARTY_NOTICES.txt') && entries.includes('META-INF/androidx/annotation/annotation/LICENSE.txt'),
    'Missing Repro license or third-party notices.')
}

// Android upload certificates are commonly self-signed. Trust only the pinned
// public certificate so strict verification still rejects unsigned ZIP entries.
function checkBundleSignature(bundle, fingerprint) {
  const publicCerts = run(jdk('keytool'), ['-printcert', '-jarfile', bundle, '-rfc']).toString()
    .match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
  check(publicCerts?.length === 1, 'Expected a single Android bundle signing certificate.')
  const cert = new X509Certificate(publicCerts[0])
  check(cert.fingerprint256.replaceAll(':', '').toLowerCase() === fingerprint, 'Signing certificate mismatch.')
  check(!/CN=Android Debug\b/i.test(cert.subject), 'Refusing an Android debug certificate.')
  check(cert.validFromDate <= new Date() && cert.validToDate > new Date(), 'Signing certificate is not currently valid.')
  const dir = mkdtempSync(join(tmpdir(), 'repro-bundle-check-'))
  try {
    const env = { CHECK_PASSWORD: randomBytes(24).toString('hex') }
    const trust = ['-keystore', join(dir, 'trusted.p12'), '-storepass:env', 'CHECK_PASSWORD']
    run(jdk('keytool'), ['-importcert', '-noprompt', '-alias', 'upload', ...trust], cert.raw, env)
    run(jdk('jarsigner'), ['-verify', '-strict', ...trust, bundle, 'upload'], undefined, env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function checkSignature(apk, tools, fingerprint) {
  if (apk.endsWith('.aab')) return checkBundleSignature(apk, fingerprint)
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
  if (apk.endsWith('.aab')) {
    run(jdk('jarsigner'), [
      '-keystore', keystore, '-storepass:env', 'STORE_PASSWORD', '-keypass:env', 'KEY_PASSWORD',
      '-signedjar', apk, unsigned, alias,
    ], undefined, { STORE_PASSWORD: password, KEY_PASSWORD: keyPassword })
    return
  }
  run(join(tools, 'apksigner'), [
    'sign', '--ks', keystore, '--ks-key-alias', alias,
    '--ks-pass', 'stdin', '--key-pass', 'stdin', '--v4-signing-enabled', 'false',
    '--out', apk, unsigned,
  ], `${password}\n${keyPassword}\n`)
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    bundle: { type: 'boolean' },
    verify: { type: 'string' }, previous: { type: 'string' }, 'out-dir': { type: 'string' },
  } })
  if (values.help) return console.log(usage)
  const verify = values.verify !== undefined
  check(!verify || !values['out-dir'], 'Cannot combine --verify and --out-dir.')
  const bundle = verify ? values.verify.endsWith('.aab') : values.bundle
  check(!values.bundle || bundle, 'Expected an .aab with --bundle.')
  const fingerprint = required('REPRO_ANDROID_CERT_SHA256').replaceAll(':', '').toLowerCase()
  check(/^[a-f0-9]{64}$/.test(fingerprint), 'Expected the SHA-256 fingerprint of the release certificate.')
  const tools = bundle && (!values.previous || values.previous.endsWith('.aab')) ? undefined
    : join(required('ANDROID_HOME'), 'build-tools', process.env.REPRO_ANDROID_BUILD_TOOLS || '36.1.0')
  const source = verify ? resolve(values.verify) : join(root, 'android/app/build/outputs',
    bundle ? 'bundle/release/app-release.aab' : 'apk/release/app-release-unsigned.apk')
  const { version, code } = inspect(source, tools)
  checkContents(source, tools)
  if (values.previous !== undefined) {
    const previous = resolve(values.previous)
    checkSignature(previous, tools, fingerprint)
    check(inspect(previous, tools).code < code, 'An update must increase the previous versionCode.')
  }

  const dir = values['out-dir'] ? resolve(values['out-dir']) : join(root, bundle ? 'artifacts/store/android' : 'artifacts/releases')
  if (!verify) mkdirSync(dir, { recursive: true })
  const staging = verify ? null : mkdtempSync(join(dir, '.signing-'))
  try {
    const name = bundle ? `Repro-${version}-${code}-Android.aab` : `Repro-${version}-Android.apk`
    const staged = staging ? join(staging, name) : source
    if (staging) sign(source, staged, tools)
    checkSignature(staged, tools, fingerprint)
    if (staging) {
      checkContents(staged, tools)
      const signed = inspect(staged, tools)
      check(signed.code === code && signed.version === version, 'Android version changed during signing.')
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
