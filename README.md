# Repro

Record a bug, talk through what should have happened, and press **Stop**. Repro captures your screen, simulator, or USB-connected iPhone/Android (no phone app required), extracts timestamped keyframes and narration, and hands the report straight to **Codex**, **Claude Code**, **Cursor**, or any **MCP** client.

<img align="right" width="300" alt="The Repro Mac menu showing iPhone or iPad via USB, Mac microphone on, and a review-only Codex run in Storefront" src="docs/assets/menu.png" />

## Start on a Mac

1. Open **Repro.app** on macOS 15 or later. Its menu bar icon opens the recorder and **Library** opens your recordings in the [local web workspace](http://127.0.0.1:4319/?view=library). See [build from source](#build-from-source) below.
2. Open **Settings** (gear icon) to set up speech transcription with one click: download the local Whisper model (`brew install openai-whisper` + **Download Whisper model**), or paste an OpenAI API key to enable cloud transcription and optional **Astra video review**—no `.env` edits or restarts needed.
3. Choose **Connect repo** and select the root of a trusted Git checkout. Review is read-only by default. Enable **Allow local edits** for fixes (including while you have uncommitted work in progress, or require a clean working tree in repository settings).
4. Choose **Screen or window**, **Simulator or emulator**, **iPhone or iPad via USB**, or **Android via USB**. Turn on the Mac mic for narration.
5. Confirm **On stop → Run Codex** (or **Send to MCP** / **Save draft**). Start recording, demonstrate the problem, and right-click the timer (or press `⌃⇧M`) to mark moments.
6. Stop, then open the result in the library to view **live agent output**, an **inline Git diff**, or click **Copy for agent** to paste a ready-made Markdown report with local MP4, frame, and transcript paths into Claude Code, Cursor, or any coding agent. Repro never commits or pushes.

No repository is required to try the recorder. Open the included [12-second cart example](public/example.mp4) in the library to try playback, markers, transcript, and **Copy for agent**.

<br clear="right">

## Recording surfaces

| Surface | How it works |
| --- | --- |
| [Mac menu bar](docs/mac.md) | Record a screen, app, window, or simulator while keeping the timer in the menu bar. |
| [Windows system tray](docs/windows.md) | Record a screen, window, system loopback audio, mic, or Android USB device from Windows 10/11. |
| [USB phone](docs/usb.md) | Capture a trusted iPhone, iPad, or Android screen by cable while narrating on your mic—no phone app required. |
| [Web recorder](http://127.0.0.1:4319/) | Use your browser’s sharing picker, pause, mark moments, or drag-and-drop an MP4, WebM, or MOV. |

## Agent handoffs

- **Run Codex** starts a local [coding agent](docs/agent.md) in the connected Git checkout with live streamed output and an inline diff viewer for local edits. Each run gets the MP4 path, timestamped frames, notes, markers, and transcript. Optional [Astra video review](https://developers.openai.com/api/docs/guides/tools-video-understanding) (`gpt-6.3-astra`) can inspect requested frames and audio before Codex starts using your API key in **Settings**.
- **Copy for agent** generates a structured Markdown bug report containing notes, markers, narration transcript, and absolute local paths to the MP4 and extracted keyframes—ready to paste into Claude Code, Cursor, or any CLI/IDE agent.
- **Send to MCP** queues reports for authorized clients. Open **Codex & MCP** to install the [Codex plugin](docs/plugin.md) across **All projects** (or one project) with a single click, or copy ready-to-run configs for **Claude Code**, **Cursor**, and **Codex CLI**. Compatible hosts show the interactive inbox via [HTTP MCP tools](docs/mcp-tools.md).
- **Save draft** keeps the recording private in your workspace until you edit notes, add markers, or send it.

## Build from source

Use [Node.js](https://nodejs.org/) 24.2 or later, npm, Git, FFmpeg, and FFprobe on your PATH (`brew install ffmpeg` on macOS). Direct runs and Codex plugin setup require the [Codex CLI](https://developers.openai.com/codex/cli/) signed in via `codex login`.

```sh
npm ci
npm run build
npm start
```

Open [127.0.0.1:4319](http://127.0.0.1:4319/) (or `npm run dev` for hot reload). To build the Mac application, use Xcode and a standalone Node distribution from nodejs.org:

```sh
npm run mac:build
open artifacts/Repro.app
```

For offline speech recognition from the CLI instead of Settings, install [OpenAI Whisper](https://github.com/openai/whisper) and run `npm run setup:whisper`.

## Data and security

The default is one local owner. On macOS the source server and app share `~/Library/Application Support/Repro/Workspace`, and on Windows they share `%LOCALAPPDATA%\Repro\Workspace`. Other source servers use `.repro` in the current directory. Private credentials (`settings.json`, pairing certificates, keys) are stored at mode `0600` (OS user permissions on Windows). Recordings are limited to **30 minutes or 1 GiB**.

Use [the environment template](.env.example) for optional env overrides. The desktop apps read `.env` in their local Repro data directory; the source server reads `.env` from the checkout root.

## Optional: Standalone mobile apps & remote hosting

- **Standalone mobile apps**: Experimental [iPhone](ios/README.md) (requires local Xcode signing) and [Android](android/README.md) capture apps can record off-desk and upload over Wi-Fi via **Settings → Open Wi-Fi phone pairing…** ([device API](docs/device-api.md)). For desk testing, **USB phone capture** from the Mac menu bar requires no phone app.
- **Hosted workspace**: Follow the [hosting guide](docs/hosting.md) to deploy a password-protected remote inbox behind an HTTPS reverse proxy and run the [MCP queue listener](docs/agent.md#listen-to-the-mcp-queue) locally.

## Contribute

Read the [test guide](CONTRIBUTING.md), [privacy and security notes](SECURITY.md), and [sample credits](docs/sample.md). Repro source is available under the [MIT license](LICENSE). Dependencies, toolchains, and optional services retain their own terms.

## Releasing

After [one-time signing and hosting setup](docs/releasing.md), run `npm run release -- 0.1.5` from clean, current `main`, substituting the next version. Append `--dry-run` to check the version and Git state without making changes.
