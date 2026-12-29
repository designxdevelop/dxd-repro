// Local experiment only. Run the production predicate unchanged and charge
// Blood for the copy into Wasm memory on every call, including early exits.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasPcmSound } from '../../server/transcription.ts'

const chunkSize = 64 * 1024
const blood = (...args) => execFileSync('blood', args, { cwd: import.meta.dirname, stdio: 'inherit' })

async function compile() {
  const dir = await mkdtemp(join(tmpdir(), 'repro-blood-'))
  try {
    const output = join(dir, 'narration.wasm')
    blood('test')
    blood('check')
    blood('lint')
    blood('build', '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', output)
    const bytes = await readFile(output)
    console.log('Wasm module size', bytes.length, 'bytes')
    return await WebAssembly.compile(bytes)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

function compare(scan) {
  // Include every signed sample value in an unaligned Node Buffer view.
  const single = Buffer.alloc(3).subarray(1)
  for (let x = -32768; x <= 32767; x++) {
    single.writeInt16LE(x)
    assert.equal(scan(single), hasPcmSound(single), 'sample ' + x)
  }
  for (const length of [0, 1, 2, 3, 127, 128, 129, chunkSize - 1, chunkSize]) {
    const bytes = Buffer.alloc(length)
    if (length % 2) bytes[length - 1] = 255
    assert.equal(scan(bytes), hasPcmSound(bytes))
    if (length >= 2) {
      bytes.writeInt16LE(-4, length - length % 2 - 2)
      assert.equal(scan(bytes), hasPcmSound(bytes))
    }
  }
  console.log('Matched TypeScript for all 65,536 signed samples and 16 buffer boundary cases.')
}

function benchmark(scan) {
  // Alternate evaluation order. Report median warmed batches with no timings
  // in assertions. Disk reads, module startup, FFmpeg and Whisper are excluded.
  for (const [label, offset] of [['silence', -1], ['first sample', 0], ['last sample', chunkSize - 2]]) {
    const bytes = Buffer.alloc(chunkSize)
    if (offset >= 0) bytes.writeInt16LE(4, offset)
    const entries = [{ name: 'TypeScript', fn: hasPcmSound, times: [] }, { name: 'Blood Wasm', fn: scan, times: [] }]
    const count = offset === 0 ? 4096 : 256
    for (let i = 0; i < 12; i++) {
      for (const entry of entries.reverse()) {
        let hits = 0
        const start = performance.now()
        for (let j = 0; j < count; j++) hits += Number(entry.fn(bytes))
        const elapsed = performance.now() - start
        assert.equal(hits, offset < 0 ? 0 : count)
        if (i >= 3) entry.times.push(elapsed * 1000 / count)
      }
    }
    console.log(label, ...entries.map(e => e.name + ' ' + e.times.sort((a, b) => a - b)[4].toFixed(3) + ' µs/chunk'))
  }
}

const module = await compile()
assert.deepEqual(WebAssembly.Module.imports(module), [])
const api = new WebAssembly.Instance(module).exports
api.__wasm_call_ctors?.()
const pointer = api.blood_alloc(chunkSize, 16) >>> 0
assert.ok(pointer)
try {
  const input = new Uint8Array(api.memory.buffer, pointer, chunkSize)
  const scan = pcm => {
    input.set(pcm)
    return Boolean(api.has_sound(pointer, pcm.byteLength >>> 1))
  }
  compare(scan)
  if (process.argv.includes('--bench')) benchmark(scan)
} finally { api.blood_free(pointer, chunkSize) }
