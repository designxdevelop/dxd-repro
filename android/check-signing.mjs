// Offline integration test. Uses only a disposable certificate in the system temporary directory.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const checks = join(root, 'artifacts/.checks/android-release-test')
const script = join(root, 'scripts/release-android.mjs')
const { JAVA_HOME, ANDROID_HOME, REPRO_ANDROID_BUILD_TOOLS, REPRO_ANDROID_BUNDLETOOL, PATH, HOME, TMPDIR } = process.env
const env = { JAVA_HOME, ANDROID_HOME, REPRO_ANDROID_BUILD_TOOLS, REPRO_ANDROID_BUNDLETOOL, PATH, HOME, TMPDIR }
const keytool = join(JAVA_HOME, 'bin/keytool')
const alias = 'disposable-test'
const password = randomBytes(24).toString('hex')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const { elements: [build] } = JSON.parse(readFileSync(join(root, 'android/app/build/outputs/apk/release/output-metadata.json')))
mkdirSync(checks, { recursive: true })
const out = mkdtempSync(join(checks, 'run-'))
const keys = mkdtempSync(join(tmpdir(), 'repro-android-test-'))

function run(args, config, error) {
  const result = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...config }, encoding: 'utf8' })
  const log = result.stdout + result.stderr
  assert(!log.includes(password), 'The test password was logged')
  if (error) {
    assert.equal(result.status, 1, log)
    assert.match(log, error)
  } else {
    assert.equal(result.status, 0, log)
  }
  return log
}

try {
  const store = join(keys, 'test.p12')
  const options = { env: { ...env, TEST_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] }
  const params = ['-keystore', store, '-alias', alias, '-storepass:env', 'TEST_PASSWORD']
  execFileSync(keytool, ['-genkeypair', ...params, '-storetype', 'PKCS12', '-keyalg', 'RSA',
    '-keysize', '2048', '-validity', '1', '-dname', 'CN=Repro disposable test'], options)
  const cert = digest(execFileSync(keytool, ['-exportcert', ...params], options))
  const publicConfig = { REPRO_ANDROID_CERT_SHA256: cert }
  const signing = {
    ...publicConfig, REPRO_ANDROID_KEYSTORE: store,
    REPRO_ANDROID_STORE_PASSWORD: password, REPRO_ANDROID_KEY_ALIAS: alias,
  }
  const args = ['--out-dir', out]
  const apk = join(out, `Repro-${build.versionName}-Android.apk`)
  const verify = ['--verify', apk]
  const wrongCert = { REPRO_ANDROID_CERT_SHA256: '0'.repeat(64) }

  run(args, publicConfig, /Missing REPRO_ANDROID_KEYSTORE/)
  run(args, { ...signing, REPRO_ANDROID_KEYSTORE: script }, /outside the project/)
  run(args, { ...signing, REPRO_ANDROID_STORE_PASSWORD: 'incorrect' }, /apksigner sign failed/)
  run(args, { ...signing, ...wrongCert }, /certificate mismatch/)
  assert.deepEqual(readdirSync(out), [], 'Failed signing must not leave artifacts')

  const report = run(args, signing)
  const bytes = readFileSync(apk)
  assert(report.includes(digest(bytes)))
  assert(report.includes(`com.designxdevelop.repro version ${build.versionName} (${build.versionCode})`))
  assert.equal(run(verify, publicConfig), report)
  run(verify, wrongCert, /certificate mismatch/)
  run([...verify, '--previous', apk], publicConfig, /increase the previous versionCode/)
  run(['--verify', join(root, 'android/app/build/outputs/apk/debug/app-debug.apk')], publicConfig, /release package/)
  run(args, signing, /EEXIST/)
  assert.deepEqual(readFileSync(apk), bytes, 'Never overwrite a released artifact')

  if (process.argv.includes('--bundle')) {
    const bundle = join(out, `Repro-${build.versionName}-${build.versionCode}-Android.aab`)
    const check = ['--verify', bundle]
    const result = run(['--bundle', ...args], signing)
    assert(result.includes(digest(readFileSync(bundle))))
    assert(result.includes(`com.designxdevelop.repro version ${build.versionName} (${build.versionCode})`))
    assert.equal(run(check, publicConfig), result)
    run(check, wrongCert, /certificate mismatch/)
    run([...check, '--previous', apk], publicConfig, /increase the previous versionCode/)
    run(['--verify', join(root, 'android/app/build/outputs/bundle/release/app-release.aab')],
      publicConfig, /single Android bundle signing certificate/)
    // A normal jarsigner verification can succeed even with unsigned additions.
    mkdirSync(join(keys, 'base/assets'), { recursive: true })
    writeFileSync(join(keys, 'base/assets/extra.txt'), 'unsigned')
    execFileSync(join(JAVA_HOME, 'bin/jar'), ['--update', '--file', bundle, '-C', keys, 'base/assets/extra.txt'], { env })
    run(check, publicConfig, /jarsigner -verify failed/)
    console.log('Play bundle signing, pinning, shared release identity and unsigned-entry rejection passed.')
  }

  // Change a signed ZIP local header timestamp, leaving compressed entries readable.
  bytes[10] ^= 1
  writeFileSync(apk, bytes)
  run(verify, publicConfig, /apksigner verify failed/)
  console.log('Android signing, pinning, release identity, version, overwrite and tamper checks passed.')
} finally {
  rmSync(keys, { recursive: true, force: true })
  rmSync(out, { recursive: true, force: true })
}
