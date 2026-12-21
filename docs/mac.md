# Record from the Mac menu bar

Repro runs on macOS 15 and later. Open **Repro.app** and click the circle in the menu bar. The app has no Dock window. **Library** opens your recordings in the [local web workspace](http://127.0.0.1:4319/).

## First recording

1. Install FFmpeg and FFprobe for the library. With Homebrew, run `brew install ffmpeg`. For a coding handoff, install [Codex CLI](https://developers.openai.com/codex/cli/), sign in with `codex login` and check that `git --version` works. Reopen Repro after installing tools.
2. Pick **Save draft** for a private test. To start an agent instead, choose **Connect repo**, select a trusted Git checkout root and confirm the project name. Leave **Allow local edits** off for a read-only report. To authorize patches in a clean working tree, enable it when connecting. Review changes in Git before committing.
3. Select a source below, choose the Mac input in System Settings → Sound, and turn **Mic on** for narration. Use the pencil button to add context. Confirm the project and **On stop** destination before starting.
4. Click **Start recording**, approve the requested capture permissions and wait for the timer. Reproduce the problem. Say what you expected. Right-click the timer or press **Control–Shift–M** to mark a moment.
5. Click the timer and **Stop recording**, or press **Control–Shift–R**. Wait for the take to finish. Click the latest recording to open the video, notes and any agent reply. **Discard** requires confirmation.

The shortcuts are registered only during a recording. If another app has taken a shortcut, use the menu controls. Keep recordings under 30 minutes and 1 GiB.

## Source picker

| Choose | What to do |
| --- | --- |
| **Screen or window** | Use the macOS picker to choose a display, one app or a window. Enable computer audio separately if you need playback sound. |
| **Simulator or emulator** | Open the test app in Xcode Simulator or Android Emulator first. Choose its window in the macOS picker. If Android Studio embeds the emulator, detach it into a separate window to keep the editor out of the clip. Keep the window open until Stop. |
| **iPhone or iPad via USB** | Unlock and trust the connected phone. Approve Camera access for the wired screen. Choose the device if prompted. |
| **Android via USB** | Install the helper from the menu if needed. Connect one Android device with USB debugging enabled and authorize this Mac. |

[USB capture](usb.md) uses the Mac microphone and excludes the phone’s playback audio. It works without either mobile app. To record away from the Mac, use the [iPhone](../ios/README.md) or [Android](../android/README.md) app. **Pair phone** opens [device setup](device-api.md).

## Handoff and speech

**Run Codex** starts the local worker after processing. Keep Repro running until the result appears. **Send to MCP** makes the report available to authorized agents. Use **More options → Codex & MCP** to [install the plugin](plugin.md). **Save draft** leaves the recording private. These are separate choices.

To add offline transcription, install the [Whisper CLI](https://github.com/openai/whisper) and run `npm run setup:whisper` from a source checkout with dependencies installed. Restart Repro. The [agent guide](agent.md) explains transcription, video evidence and the optional, separately billed Astra review. Essential feedback can always go in notes.

## Workspace and recovery

The menu connects to `127.0.0.1:4319`. If a compatible workspace is already running, it stays independent of the menu app. Otherwise Repro starts its bundled server. Quitting the app ends that server and interrupts active work. Its settings come from `~/Library/Application Support/Repro/.env`. Copy only the settings you need from the [template](../.env.example). Restart the app after changes. A local password requires signing in separately in the browser and menu.

| Under `~/Library/Application Support/Repro/` | Contents |
| --- | --- |
| `Workspace/` | SQLite database, library media, optional speech model and local pairing certificate. |
| `Recordings/` | Local takes with `Recording.mp4` and `info.json`, including unsent notes and markers. Incomplete captures can also leave partial files. |
| `Tools/` | Optional scrcpy and adb installation. |

After the workspace accepts a recording, Repro removes the temporary Mac copy. **Saved on Mac → Retry** resumes an eligible upload with the original destination and recording ID. A disconnected repo or different workspace cannot silently receive the retry. For an offline take, choose **Show local recordings**, then upload the finished MP4 in the web library. Copy any notes and markers from the sidecar yourself. Keep the local file until the library confirms playback.

## Build and check

Use Xcode with Swift 6 and a standalone macOS Node.js 24.2+ distribution from [nodejs.org](https://nodejs.org/). The packager checks linked libraries and rejects Node builds requiring libraries outside macOS. Run from the repository root.

```sh
npm ci
npm run mac:build
npm run mac:test
npm run mac:smoke
open artifacts/Repro.app
```

The build creates `Repro.app` and an architecture-specific zip in `artifacts/`. It includes Node, the web app, the server, the plugin and notices. The build is ad hoc signed for local use. Public distribution requires a separate signing and notarization process. Move the app to its intended location before installing the plugin, which records the path to the bundled runtime.

## Automatic updates

The signed distribution uses Sparkle. Install the first Sparkle-enabled build in Applications manually. It checks for updates automatically and defers relaunch while recording, processing or running background jobs. Existing Mac builds without Sparkle cannot discover that first update. Local builds without a public key leave the updater off. See the [release guide](releasing.md) for signing and publication.
