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

Use **Settings → Setup check → Run checks** to test playback, export an edited sample and check the Git checkout and Codex sign-in without running an agent. Browser screen and microphone tests ask for permission separately and release the inputs after the check. In the desktop app, use **Save draft** to test a real capture.

To [check for a Mac update now](docs/mac.md#check-for-updates), open **More options (…) → Check for Updates…** in the recorder or **Repro → Check for Updates…** in the library.

<br clear="right">

## Start on Linux

The [Linux desktop preview](docs/linux.md) includes a recorder, local workspace and per-user installer for x64 and ARM64. On Omarchy, choose what to record in the Hyprland sharing dialog. Other Wayland desktops use their own picker. X11 uses Repro’s chooser. The recorder stays accessible without a tray.

## Browse recordings and sessions

Choose **Open Repro** from the Mac menu bar, Windows tray or Linux recorder. **Recordings** shows videos, notes, markers and transcripts. **Sessions** shows the latest Codex run or MCP activity for each recording. Open the **Attempt** row for the destination, access level, timestamps, earlier replies and saved diffs. Search covers the current report, verification notes and latest result.

Choose **All workspaces** to browse across projects without changing where the next recording goes. Closing the window leaves the quick recorder available. **Open Repro** brings you back to the same view.

## Work with multiple repositories

Each project has its own recordings, saved Git checkout and **On stop** choice. The desktop window shares those choices with the desktop recorder and the [local web app](http://127.0.0.1:4319/).

1. **Connect once.** Select **Add repository** in the sidebar or the recorder’s workspace menu. Choose up to 16 folders together with Command-click on Mac or Ctrl-click on Windows or Linux. In a browser, use **Add another folder**. Give each workspace a distinct name.
2. **Choose before recording.** Select a workspace and choose **Run Codex** to send the next clip to its checkout. Bulk connections start with **Save draft** and read-only access. A single connection selects **Run Codex** with the access you chose.
3. **Or choose after recording.** Save a private draft. Open the recording or its **…** menu and select **Send to repository**. Check the folder and permissions, then choose **Run Codex**. The clip and annotations move to that project. Only the selected checkout receives the run.

Use **New project** for a project without a checkout. To move an MCP recording, first choose **Return to drafts**. Replacing a checkout invalidates its old automatic destination and phone permissions. [Learn about repository access](docs/agent.md#saved-repositories).

## Review before sending

The desktop and browser recorders give you five seconds after recording by default. **Review** pauses the countdown. Choose **Save draft** to keep this take private even if you selected Codex or MCP. The next take keeps the original destination. You can also choose **Always review** or **Send immediately**. New mobile installations start with review enabled. Existing mobile auto-send choices are preserved.

Replay the clip and pause where the issue occurs. Add a timestamp marker or pin a spot in the video, then label it. The agent receives the time and position alongside any narration. Pins travel as metadata, so exporting the original video leaves the picture unchanged. Update the receiving workspace to 1.2.0 before sending pins.

### Remove sensitive content

1. Choose **Save draft** before sending, then open the draft and select **Trim and redact**.
2. Set the start and end of the part to keep. Use **Mask area** to draw a black rectangle and **Mute audio** to silence part or all of the recording. Adjust each time range in seconds.
3. Choose **Create private copy**. Repro rebuilds the video, poster and transcript from the edited media. Only marker times and positions carry over. Give the copy a safe title and add the notes you want to share.
4. Play the new copy with sound. Open **Preview handoff** to check the sampled frames, report, repository access and MCP audience. Send the edited copy when satisfied.

**Use a local workspace for sensitive recordings.** The desktop app stores recordings on your computer by default. If you open a self-hosted workspace in your browser, saving a draft uploads the original to that server. Editing makes a separate draft. The original stays in the library and an earlier handoff keeps its existing access. A mask stays in one position, so check the whole clip for moving content.

Local Whisper can transcribe drafts automatically. When the OpenAI transcription option is enabled and Whisper is unavailable, a private draft asks before sending audio. Direct handoffs can send audio automatically. Astra video review uses its own repository setting. Both OpenAI services can incur API charges.

### Verify a fix

Open the original report and choose **Verify a fix**. Select another private draft in the same project or **Upload follow-up**. Jump to the relevant markers or pause each player and choose **Use current frame**. Add a private note and choose **Attach follow-up**, **Verify and resolve** or **Reopen issue**. Reopening keeps the existing history. Use **Run again** or **Requeue** separately to ask an agent for another pass.

## Recover a recording

- **Browser** — Reopen the same workspace in the same browser profile. **Review recording** restores saved video and markers, including a review interrupted during the countdown. Download the original, save a private draft or discard it. An interrupted recording never restarts a countdown. Keep the tab open if browser storage is unavailable.
- **Linux and Windows** — Choose **Review interrupted clip** in the recorder to check the saved portion. **Saved on PC** opens the local folder.
- **Mac** — Choose **Interrupted recording → Show in Finder** to inspect retained video or narration files. A file interrupted before the recording format was finalized may be unplayable.
- **Failed conversion** — Open the recording in the library. When the server still has the source, **Download original** saves the unchanged bytes. **Try again** retries processing.

Recovery starts with the first successful write. The last part of a clip may be missing. Clearing browser site data also clears unsent browser copies.

If FFmpeg or FFprobe is unavailable, supported browsers can still record and download the original. The take stays in the browser until you restore the tools, restart Repro and explicitly save it as a private draft.

## Recording surfaces

| Surface | How it works |
| --- | --- |
| [Mac app](docs/mac.md) | Record a screen, app, window, or simulator while keeping the timer in the menu bar. |
| [Windows app](docs/windows.md) | Record a screen, window, system loopback audio, mic, or Android USB device from Windows 10/11. |
| [Linux desktop preview](docs/linux.md) | Record a Wayland or X11 screen or window, microphone, or Android USB device. |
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

The default is one local owner. On macOS the source server and app share `~/Library/Application Support/Repro/Workspace`, and on Windows they share `%LOCALAPPDATA%\Repro\Workspace`. The Linux desktop app uses `${XDG_DATA_HOME:-$HOME/.local/share}/repro/Workspace`. A standalone Linux source server uses `.repro` in the current directory. Private credentials (`settings.json`, pairing certificates, keys) are stored at mode `0600` (OS user permissions on Windows). Recordings are limited to **30 minutes or 1 GiB**.

Use [the environment template](.env.example) for optional env overrides. The desktop apps read `.env` in their local Repro data directory; the source server reads `.env` from the checkout root.

## Optional: Standalone mobile apps & remote hosting

- **Standalone mobile apps**: Experimental [iPhone](ios/README.md) (requires local Xcode signing) and [Android](android/README.md) capture apps can record off-desk and upload over Wi-Fi via **Settings → Open Wi-Fi phone pairing…** ([device API](docs/device-api.md)). For desk testing, **USB phone capture** from the Mac menu bar requires no phone app.
- **Self-hosting**. You can [run a private inbox on your own server](docs/hosting.md) and use the [MCP queue listener](docs/agent.md#listen-to-the-mcp-queue) on your development machine. Installing or updating Repro does not create a cloud account or sync your library.

## Contribute

The [v1 readiness checklist](docs/v1-readiness.md) tracks recovery, privacy, setup, delivery and fix verification across the supported platforms.

Read the [test guide](CONTRIBUTING.md), [privacy and security notes](SECURITY.md), and [sample credits](docs/sample.md). Repro source is available under the [MIT license](LICENSE). Dependencies, toolchains, and optional services retain their own terms.

## Releasing

After [one-time signing and hosting setup](docs/releasing.md), run `npm run release -- 1.1.1` from clean, current `main`, substituting the next version. This sets one public version across all apps. Append `--dry-run` to check the version and Git state without making changes.
