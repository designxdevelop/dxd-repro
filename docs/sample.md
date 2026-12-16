# Cart recording

The [12-second example](../public/example.mp4) shows a fictional record store. At **4.60 seconds** the quantity has increased from one to two. At **8.10 seconds** the highlighted total still reads $32. It should be $64.

## Sources and credits

The [generator](../scripts/make-example.mjs) draws the shop, record sleeve, vinyl and pointer on an offline canvas. It uses [Geist](https://github.com/vercel/geist-font) from the project's font package. No real shop, screen recording, user data or microphone audio appears in the example.

The four lines are original text synthesized locally with [Piper](https://github.com/OHF-Voice/piper1-gpl) using Bryce Beattie's **LJSpeech (high)** voice. [Beattie lists the model as public domain](https://brycebeattie.com/files/tts/). The [LJ Speech Dataset](https://keithito.com/LJ-Speech-Dataset/) credits Linda Johnson for the LibriVox recordings and Keith Ito for alignment and annotation. Its creators place the recordings, text and annotations in the public domain in the US. The sample contains generated narration. The Piper program, voice weights and training recordings are not distributed with Repro.

## Rebuild just the audio

Run from the repository root with Node, Python 3.14, curl, FFmpeg and FFprobe on your path. This downloads the model into a temporary directory, creates an isolated Python environment and replaces only the audio track of the checked-in video. The generator checks both voice files against pinned SHA-256 digests before synthesis. Repro needs none of these voice tools to play the sample.

```sh
work="$(mktemp -d)"
python3.14 -m venv "$work/env"
"$work/env/bin/python" -m pip install --only-binary=:all: piper-tts==1.4.2
base=https://sfo3.digitaloceanspaces.com/bkmdls/ljspeech.onnx
curl -fsSL --proto '=https' "$base" -o "$work/ljspeech.onnx"
curl -fsSL --proto '=https' "$base.json" -o "$work/ljspeech.onnx.json"
export PIPER_MODEL="$work/ljspeech.onnx"
PATH="$work/env/bin:$PATH" node scripts/make-example.mjs --audio-only
```

To regenerate the artwork too, install the repository dependencies with `npm ci` and have Chrome available. Run the last command without `--audio-only`. Pass `--still` to generate only the [poster](../public/example.jpg), which skips Piper. The temporary directory can be deleted after generation.

## Check the result

The generator places each line at its transcript cue in [the example recording](../web/Library.tsx). Small variations in synthesized speech and encoded bytes are expected between runs.

| Start | Narration |
| --- | --- |
| 180 ms | One record costs thirty-two dollars. |
| 2,550 ms | Watch what happens when I click plus. |
| 5,070 ms | The quantity goes up to two, but the total stays at thirty-two dollars. |
| 9,700 ms | It should update to sixty-four. |

Expect 360 H.264 frames at 1280 × 720 and 30 fps, with one 44.1 kHz mono AAC track. Both tracks run exactly 12 seconds. With repository dependencies installed, these commands also exercise video decoding, audio extraction and the mocked video review flow.

```sh
ffprobe -v error -show_entries stream=codec_name,width,height,avg_frame_rate,nb_frames,sample_rate,channels,duration public/example.mp4
node --import tsx --test tests/media.test.ts tests/astra.test.ts
```
