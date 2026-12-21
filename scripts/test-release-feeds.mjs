import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { appcast } from './appcast.mjs'
import { validateFeeds } from './publish-release.mjs'
import { filenames } from './release-site.mjs'

test('only publish feeds for the signed, versioned downloads', () => {
  const version = '0.1.5'
  const { mac, windows } = filenames(version)
  const zip = Buffer.from('stapled ZIP')
  const exe = Buffer.from('signed installer')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = publicKey.export({ format: 'jwk' }).x
  const signature = sign(null, zip, privateKey).toString('base64')
  const xml = appcast(version, 1005, zip, signature, key)
  const sha512 = createHash('sha512').update(exe).digest('base64')
  const latest = { version, path: windows, sha512, files: [{ url: windows, sha512, size: exe.length }] }
  const files = { [mac]: zip, [windows]: exe, 'appcast.xml': xml, 'latest.yml': JSON.stringify(latest) }
  const check = changes => validateFeeds(version, name => changes[name] ?? files[name], key)
  check({})
  assert.throws(() => check({ [windows]: Buffer.from('wrong installer') }), /Windows feed/)
  assert.throws(() => check({ 'latest.yml': JSON.stringify({ ...latest, version: '0.1.4' }) }), /Windows feed/)
  assert.throws(() => check({ [mac]: Buffer.from('different ZIP') }), /Sparkle signature/)
  assert.throws(() => check({ 'appcast.xml': xml.replace('1005', '1004') }), /Unexpected appcast/)
  assert.throws(() => check({ 'appcast.xml': xml.replace('designxdevelop.com', 'invalid.test') }), /Unexpected appcast/)
})
