import { build } from 'esbuild'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const root = dirname(fileURLToPath(import.meta.url))
const dist = join(root, 'dist')

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i]
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const tag = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

/** Generate a crisp antialiased coral tray icon PNG without external graphics tools. */
function renderTrayPng(size, recording) {
  const raw = Buffer.alloc(size * (1 + size * 4))
  const c = (size - 1) / 2
  const outer = size * 0.42
  const inner = recording ? size * 0.20 : size * 0.17
  const gap = size * 0.28
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4)
    raw[row] = 0
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - c, y - c)
      let alpha = 0
      let r = 255
      let g = 104
      let b = 76
      if (recording) {
        const ringAlpha = Math.max(0, Math.min(1, outer + 0.7 - dist)) * Math.max(0, Math.min(1, dist - (gap - 0.7)))
        const dotAlpha = Math.max(0, Math.min(1, inner + 0.7 - dist))
        alpha = Math.min(1, ringAlpha * 0.92 + dotAlpha)
        if (ringAlpha > dotAlpha) { r = 255; g = 255; b = 255 }
      } else {
        const ringAlpha = Math.max(0, Math.min(1, outer + 0.7 - dist)) * Math.max(0, Math.min(1, dist - (gap - 0.7)))
        const dotAlpha = Math.max(0, Math.min(1, inner + 0.7 - dist))
        alpha = Math.min(1, ringAlpha + dotAlpha)
      }
      const off = row + 1 + x * 4
      raw[off] = r
      raw[off + 1] = g
      raw[off + 2] = b
      raw[off + 3] = Math.round(alpha * 255)
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

await mkdir(dist, { recursive: true })
await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ['src/main.ts', 'src/preload.ts', 'src/workspace-preload.ts'],
    outdir: dist,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    external: ['electron', 'electron-updater'],
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/popover.ts'],
    outdir: dist,
    bundle: true,
    platform: 'browser',
    target: 'chrome130',
    format: 'iife',
  }),
  copyFile(join(root, 'src/popover.html'), join(dist, 'popover.html')),
  copyFile(join(root, 'src/popover.css'), join(dist, 'popover.css')),
  writeFile(join(dist, 'tray-idle-16.png'), renderTrayPng(16, false)),
  writeFile(join(dist, 'tray-idle-32.png'), renderTrayPng(32, false)),
  writeFile(join(dist, 'tray-active-16.png'), renderTrayPng(16, true)),
  writeFile(join(dist, 'tray-active-32.png'), renderTrayPng(32, true)),
])
console.log('Built Repro Electron desktop bundle in ' + resolve(dist))
