# Repro

Record a bug, talk through what should have happened, and press **Stop**. Repro captures your screen, simulator, or USB-connected iPhone/Android (no phone app required), extracts timestamped keyframes and narration, and hands the report straight to **Codex**, **Claude Code**, **Cursor**, or any **MCP** client.

<img align="right" width="300" alt="The Repro Mac menu showing iPhone or iPad via USB, Mac microphone on, and a review-only Codex run in Storefront" src="docs/assets/menu.png" />

## Start on a Mac

1. Open **Repro.app** on macOS 15 or later. Use the compact menu bar recorder for quick captures. Choose **Open Repro** to browse the full library in a desktop window.
2. Choose **Add repository** to save your Git checkouts. Use **Settings** to configure local Whisper transcription or optional OpenAI transcription and Astra video review.
3. Select a workspace and check **On stop**. Choose **Record** for a screen or window, or open the menu bar recorder for a simulator or USB device. Turn on the Mac microphone for narration.
4. Start recording and demonstrate the bug. Right-click the timer or press `⌃⇧M` to mark a moment.
5. Stop and open the recording to edit notes, read the agent’s reply or inspect the Git diff. Repro never commits or pushes.

No repository is required to try the recorder. Open the included [12-second cart example](public/example.mp4) in the library to try playback, markers, transcript, and **Copy for agent**.

<br clear="right">

## Browse recordings and sessions

Choose **Open Repro** from the Mac menu bar or Windows tray. **Recordings** shows playable videos with notes, markers and transcripts. **Sessions** shows the latest Codex run or MCP activity for each recording, including work in progress, agent replies and changes to review. Search by project, recording title, notes, transcript, changed file or reply. A rerun replaces the earlier result for that recording.

Choose **All workspaces** to browse across projects without changing where the next recording goes. Closing the window leaves the quick recorder available. **Open Repro** brings you back to the same view.

## Work with multiple repositories

Each project has its own recordings, saved Git checkout and **On stop** choice. The desktop window shares those choices with the Mac menu bar or Windows tray recorder and the [local web app](http://127.0.0.1:4319/).

1. **Connect once.** Select **Add repository** in the sidebar or the recorder’s workspace menu. Choose up to 16 folders together with Command-click on Mac or Ctrl-click on Windows. In a browser, use **Add another folder**. Give each workspace a distinct name.
2. **Choose before recording.** Select a workspace and choose **Run Codex** to send the next clip to its checkout. Bulk connections start with **Save draft** and read-only access. A single connection selects **Run Codex** with the access you chose.
3. **Or choose after recording.** Save a private draft. Open the recording or its **…** menu and select **Send to repository**. Check the folder and permissions, then choose **Run Codex**. The clip and annotations move to that project. Only the selected checkout receives the run.

Use **New project** for a project without a checkout. To move an MCP recording, first choose **Return to drafts**. Replacing a checkout invalidates its old automatic destination and phone permissions. [Learn about repository access](docs/agent.md#saved-repositories).

## Review before sending

Mac, Windows and the browser give you five seconds after recording. Choose **Review** to stop the countdown, send immediately, or **Cancel** to keep the clip locally. You can change the default to **Always review** or **Send immediately**. New mobile installations start with review enabled. Existing mobile auto-send choices are preserved.

Replay the clip and pause where the issue occurs. Add a timestamp marker or pin a spot in the video, then label it. The agent receives the time and position alongside any narration. Pins travel as metadata, so exporting the original video leaves the picture unchanged. Update the receiving workspace to 1.2.0 before sending pins.

## Recording surfaces

| Surface | How it works |
| --- | --- |
| [Mac app](docs/mac.md) | Record a screen, app, window, or simulator while keeping the timer in the menu bar. |
| [Windows app](docs/windows.md) | Record a screen, window, system loopback audio, mic, or Android USB device from Windows 10/11. |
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

After [one-time signing and hosting setup](docs/releasing.md), run `npm run release -- 1.1.1` from clean, current `main`, substituting the next version. This sets one public version across all apps. Append `--dry-run` to check the version and Git state without making changes.
