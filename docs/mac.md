# Repro for Mac

On macOS 15 and later, **Repro.app** opens the compact menu bar recorder. Click the Repro icon in the menu bar to bring it back, even while offline. Choose **Open Repro** at the bottom of the recorder or in **More options** to browse recordings and sessions in a full Mac window.

In the window, **Record** opens the menu bar controls so you can check the destination and choose a screen or window before capture starts. Use **⌘N** for the recorder, **⌘L** for the library and **⌘,** for settings. **⌘W** returns Repro to the menu bar and keeps edits and transfers in memory. Choose **Open Repro** to return to the same view. **⌘Q** quits Repro.

## Switch repositories

1. Choose **Add repository** in the full window’s sidebar or the menu bar recorder’s workspace menu. Select one Git root, or Command-click up to 16 roots in the picker.
2. Give each workspace a distinct name. Adding multiple folders creates separate read-only connections and selects **Save draft**. Single-folder setup offers **Connect for review** or explicit edit access.
3. Choose a workspace in the window or menu bar before recording. Each remembers its own **On stop** action. **Run Codex** uses only the selected checkout. To decide later, save a draft and choose the repository when reviewing it.

## First recording

1. If your build doesn’t include FFmpeg and FFprobe, install them with `brew install ffmpeg`. For a coding handoff, install [Codex CLI](https://developers.openai.com/codex/cli/), sign in with `codex login` and check that `git --version` works. Reopen Repro after installing tools.
2. Pick **Save draft** for a private test. For automatic review, choose a connected workspace and **On stop → Run Codex**. Leave **Allow local edits** off for a read-only report. To require a clean working tree for edits, turn off **Allow uncommitted changes**. Review changes in Git before committing.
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

The window and recorder share the [local workspace](http://127.0.0.1:4319/) and its sign-in session. You can still open the same library in a browser, which has a separate session. If a compatible workspace is already running, it stays independent of the Mac app. Otherwise Repro starts its bundled server. Quitting the app ends that server and interrupts active work. Its settings come from `~/Library/Application Support/Repro/.env`. Copy only the settings you need from the [template](../.env.example). Restart the app after changes.

| Under `~/Library/Application Support/Repro/` | Contents |
| --- | --- |
| `Workspace/` | SQLite database, library media, optional speech model and local pairing certificate. |
| `Recordings/` | Local takes with `Recording.mp4` and `info.json`, including unsent notes and markers. Incomplete captures can also leave partial files. |
| `Tools/` | Optional scrcpy and adb installation. |

After a crash, reopen Repro. **Interrupted recording → Show in Finder** selects the video and narration files that reached disk, even when a recording has incomplete metadata. These files stay local and are excluded from **Retry**. Check playback before importing a usable video. Files that never received a complete media header may be unreadable.

After the workspace accepts a recording, Repro removes the temporary Mac copy. **Saved on Mac → Retry** resumes an eligible upload with the original destination and recording ID. A disconnected repo or different workspace cannot silently receive the retry. For an offline take, choose **Show local recordings**, then upload the finished MP4 in the library. Copy any notes and markers from the sidecar yourself. Keep the local file until the library confirms playback.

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

## Check for updates

The [signed Mac app](https://designxdevelop.com/repro/) checks for updates automatically. Starting with 1.3.1, you can also check immediately from either menu.

- In the menu bar recorder, open **More options (…) → Check for Updates…**
- With the library window active, choose **Repro → Check for Updates…** in the Mac menu bar.

Starting with 1.3.2, a down arrow beside the menu bar icon flags a waiting update. Open the recorder to see the version. Choose **View…** for an available release or **Install…** when the recorder says **Update ready**. Sparkle opens the update window so you can confirm the installation. A prepared update also installs when you quit Repro.

Finish any recording or review first. If a background update is downloading, the command becomes available again when it finishes. Repro defers automatic relaunch during capture, processing, active jobs and downloads.

If you have an older version without the command, you can [download the signed Mac app](https://designxdevelop.com/repro/), quit Repro and replace the app in Applications. Your local workspace stays in Application Support. Local builds without a Sparkle public key omit the command. See the [release guide](releasing.md) for signing and publication.
