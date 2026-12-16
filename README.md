# Repro

Record a bug, talk through what should have happened, then press **Stop**. Repro can start Codex in a Git checkout you choose. You can also save a private draft or put a recording in an MCP inbox for an agent to pick up later.

<img align="right" width="300" alt="The Repro Mac menu showing iPhone or iPad via USB, Mac microphone on, and a review-only Codex run in Storefront" src="docs/assets/menu.png" />

## Start on a Mac

1. Open **Repro.app** on macOS 15 or later. Its menu bar icon opens the recorder and its **Library** button opens the local [web workspace](http://127.0.0.1:4319/). See [build from source](#build-from-source) below.
2. Choose **Connect repo** and select the root of a trusted Git checkout. Review is read-only by default. Enable **Allow local edits** for fixes in a clean working tree.
3. Choose **Screen or window**, **Simulator or emulator**, **iPhone or iPad via USB** or **Android via USB**. Turn on the Mac mic for narration.
4. Confirm **On stop → Run Codex**. Start recording, demonstrate the problem, and right-click the menu bar timer to mark a moment.
5. Stop, then open the result in the library. Review the agent's reply and any changes in Git. Repro never asks the agent to commit or push.

No repository is required to try the recorder. Open the included [12-second cart example](public/example.mp4) in the library to try playback, markers and a transcript without sharing your own screen.

<br clear="right">

## Pick your recording surface

| Surface | How it works |
| --- | --- |
| [Mac menu bar](docs/mac.md) | Select a screen, app, window or open simulator. Keep testing while the timer stays in the menu bar. |
| [USB phone](docs/usb.md) | Capture a trusted iPhone, iPad or Android screen by cable while narrating on the Mac. No phone app required. |
| [Web recorder](http://127.0.0.1:4319/) | Use your browser’s sharing picker, pause, mark moments or import an MP4, WebM or MOV. Chrome works without an extension. |
| [iPhone](ios/README.md) | Record across apps on a signed iPhone or import an existing video. Automatic sends run when you return to Repro. |
| [Android](android/README.md) | Record a screen or supported app, add markers from the notification, and optionally send on Stop. |

The mobile apps work offline. To send to your computer, open **Devices**, select a project and destination, then scan the one-time code. [Phone pairing](docs/device-api.md) uses a separate encrypted capture endpoint. Each phone has one destination and no library access.

## Pick a handoff

- **Run Codex** starts a local [coding agent](docs/agent.md). Each job gets the MP4 path, timestamped frames, notes, markers and available transcript. When local speech recognition is enabled, ordinary runs wait for narration. Optional [Astra video review](https://developers.openai.com/api/docs/guides/tools-video-understanding) can inspect the clip before coding. It uses separately billed API access and sends requested frames and audio to OpenAI.
- **Send to MCP** makes a report available to authorized clients. Install the [Codex plugin](docs/plugin.md) from **Codex & MCP** and ask “Open my Repro inbox.” Hosts that support MCP Apps can show the interactive inbox. Any compatible client can use the [HTTP tools](docs/mcp-tools.md) to inspect media, claim work and reply. A [queue listener](docs/agent.md#listen-to-the-mcp-queue) can pick up reports automatically.
- **Save draft** keeps the recording in the owner’s workspace. Edit the title and notes or add timestamped markers before sending. Recording content stays out of the agent inbox until you share it.

## Build from source

Use [Node.js](https://nodejs.org/) 24.2 or later, npm, Git, FFmpeg and FFprobe on your PATH. macOS and Linux are the main development environments. On macOS, Homebrew's `ffmpeg` formula provides both media tools. Direct runs and plugin installation require the [Codex CLI](https://developers.openai.com/codex/cli/) and a signed-in profile.

```sh
npm ci
npm run build
npm start
```

Open [127.0.0.1:4319](http://127.0.0.1:4319/). For hot reload use `npm run dev` instead. For a Mac application, use Xcode and a standalone Node distribution from nodejs.org, then run the following from the same checkout.

```sh
npm run mac:build
open artifacts/Repro.app
```

The build includes the web client, MCP server, plugin installer and Node runtime. The app reuses an existing workspace on port 4319 or starts its own. Keep it running while devices or agents are using that workspace. The generated Mac zip has an ad hoc signature for local use. [iPhone signing](ios/README.md) and [Android debug builds](android/README.md) have their own instructions.

For offline speech recognition, install [OpenAI Whisper](https://github.com/openai/whisper) and run `npm run setup:whisper`. Repro verifies the model digest. Restart the workspace. No API key is required for transcription.

## Data and hosting

The default is one local owner. On macOS the source server and app use `~/Library/Application Support/Repro/Workspace`. Other source servers use `.repro` in the current directory. Recordings are limited to **30 minutes or 1 GiB**. Use a private directory outside your repositories and keep enough space for conversion. Clips may contain credentials or personal information. Check what is visible and who can hear you before recording.

Use [the environment template](.env.example) for overrides. The menu bar app reads `~/Library/Application Support/Repro/.env`. The source server reads `.env` from the project root. For a remote inbox, follow the [hosting guide](docs/hosting.md). Remote servers cannot launch commands in a visitor's checkout.

## Contribute

Read the [test guide](CONTRIBUTING.md), [privacy and security notes](SECURITY.md) and [sample credits](docs/sample.md). Repro source is available under the [MIT license](LICENSE). Dependencies, toolchains and optional services retain their own terms.
