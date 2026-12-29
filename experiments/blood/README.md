# Blood experiment — silence before transcription

Repro checks a narration WAV before invoking Whisper. A microphone track with no sound can otherwise produce a made-up transcript. [The production scan](../../server/transcription.ts) skips the 44-byte header of Repro’s own FFmpeg output, then looks for any signed 16-bit little-endian sample whose magnitude is at least four.

[The Blood port](narration.blood) implements just that predicate. It runs inside a freestanding WebAssembly module with no imports. Node owns the file and gives the module one chunk of samples at a time. The experiment uses synthetic data and requires no server, microphone, network or credentials. It adds no runtime dependency to Repro.

## Reproduce

Use the normal repository dependencies, [Blood](https://github.com/anomalyco/blood) 0.0.26, a WebAssembly-capable Clang and LLVM’s `wasm-ld`. Set `BLOOD_CC` and `BLOOD_WASM_LD` if those tools are outside PATH. Run from the repository root.

```sh
npm run blood:test
npm run blood:test -- --bench
```

The [comparison](compare.mjs) runs Blood’s tests, checker and linter, builds in a temporary directory, verifies zero imports and compares every signed sample value plus 16 boundary cases against the TypeScript code used by Repro. The benchmark charges Blood for copying each 64 KiB block into an already initialized module. It alternates the order of the two implementations and reports median times over nine warmed batches. Module startup, disk reads, FFmpeg and Whisper are outside the measurement.

## Decision

Keep TypeScript in production. In a local Apple Silicon run with Node 26, scanning a silent block took about 35 µs in TypeScript and 13 µs in Blood. If the first sample was audible, TypeScript finished in under 0.1 µs and Blood took about 1 µs. At 16 kHz mono, scanning ten full minutes of silence saves roughly 6 ms before startup costs. Most recordings stop the scan early.

If Repro adds a full-track waveform or time-based mute preview, benchmark that larger workload in the same harness. [Blood’s current release guidance](https://github.com/anomalyco/blood#readme) describes a pre-alpha language with breaking changes. Keep the host API small and retain comparison tests.
