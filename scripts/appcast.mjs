import { execFileSync } from 'node:child_process'
import { verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

export const downloads = 'https://designxdevelop.com/repro/downloads/'

export function appcast(version, build, archive, signature, publicKey) {
  const key = { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'base64').toString('base64url') }
  if (!verify(null, archive, { key, format: 'jwk' }, Buffer.from(signature, 'base64'))) {
    throw new Error('Sparkle signature does not match the archive and public key.')
  }
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^\d+$/.test(build)) throw new Error('Invalid appcast version')
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Repro</title>
    <item>
      <title>Repro ${version}</title>
      <sparkle:version>${build}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>15.0</sparkle:minimumSystemVersion>
      <enclosure url="${downloads}Repro-${version}-macOS-arm64.zip" length="${archive.length}" type="application/octet-stream" sparkle:edSignature="${signature}" />
    </item>
  </channel>
</rss>
`
}

if (import.meta.main) {
  const { version } = JSON.parse(readFileSync('package.json'))
  const plist = 'artifacts/mac-export/Repro.app/Contents/Info.plist'
  const field = name => execFileSync('plutil', ['-extract', name, 'raw', plist], { encoding: 'utf8' }).trim()
  if (field('CFBundleShortVersionString') !== version || field('SUPublicEDKey') !== process.env.SPARKLE_PUBLIC_KEY ||
      field('SUFeedURL') !== downloads + 'appcast.xml') throw new Error('Unexpected updater configuration')
  const zip = `artifacts/distribution/Repro-${version}-macOS-arm64.zip`
  const signature = execFileSync('macos/.build/artifacts/sparkle/Sparkle/bin/sign_update', ['--ed-key-file', '-', '-p', zip],
    { input: process.env.SPARKLE_PRIVATE_KEY, encoding: 'utf8' }).trim()
  writeFileSync('artifacts/distribution/appcast.xml',
    appcast(version, field('CFBundleVersion'), readFileSync(zip), signature, field('SUPublicEDKey')))
}
