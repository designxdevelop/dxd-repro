# Repro for Linux

The desktop preview runs on modern glibc Linux desktops. Choose **x64** for an Intel or AMD PC, including a typical Omarchy install. Choose **arm64** for an AArch64 machine. Run `uname -m` if you’re unsure. The archive includes Electron, Node.js and Repro’s local workspace.

## Install on Omarchy

1. Install the media tools and Git if needed.

   ```sh
   sudo pacman -S --needed ffmpeg git
   ```

2. Put the Linux archive and its matching `.sha256` file in the same folder. From that folder, verify and install the build as your regular user. Adjust the version or architecture to match the download.

   ```sh
   sha256sum -c Repro-1.2.0-Linux-x64.tar.gz.sha256
   tar -xzf Repro-1.2.0-Linux-x64.tar.gz
   cd Repro-1.2.0-Linux-x64
   ./install.sh
   ```

3. Open **Repro** from the launcher or run `~/.local/bin/repro`. Choose **Save draft**, then **Start recording**. Select a display or window in Hyprland’s sharing dialog. Turn off the microphone for a silent test.
4. Reopen **Repro** from your launcher to mark a moment or stop. **Open Repro** shows the library, settings and repositories. Closing the library brings the recorder back.

For a first test, select **Settings → Setup check → Run checks**. Repro tests playback and exports a short masked and muted sample. Record a few seconds with **Save draft**, then open the draft and try [Trim and redact](../README.md#remove-sensitive-content). With the five-second countdown enabled, **Save draft** also overrides a planned Codex or MCP handoff for just that recording.

The installer adds the application, icon, command and `repro://` launcher to your user account. It leaves your compositor configuration alone. To bind a key in Omarchy, use `~/.local/bin/repro` as the command. Opening `repro://record/screen` asks for confirmation in Repro before starting the picker.

## Other Linux desktops

- **Wayland** uses your desktop’s [ScreenCast portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) and PipeWire. On Hyprland, check [PipeWire, WirePlumber and xdg-desktop-portal-hyprland](https://wiki.hypr.land/useful-utilities/screen-sharing/). On GNOME, KDE or Sway, use the portal backend for that desktop. Your compositor determines which sources appear.
- **X11** uses Repro’s screen and window list. The recorder has a taskbar window, so a tray host is optional. When available, Ctrl+Shift+M marks a moment and Ctrl+Shift+R stops. On Wayland use the recorder controls.
- **Dependencies** include GTK 3, NSS, ALSA, GBM, a working Chromium sandbox, FFmpeg with H.264 encoding, FFprobe and Git. Standard desktop installs often have the graphical libraries. On Debian or Ubuntu, install the media tools with `sudo apt install ffmpeg git`. If your system prevents Electron from starting its sandbox, use the [local web app](../README.md#build-from-source) and follow your distribution’s application sandbox guidance.
- **Audio** uses your default microphone. System loopback is unavailable in this build. Choose the input in your desktop settings. For Android USB, install `scrcpy` and `adb` on PATH (`scrcpy` and `android-tools` on Arch), authorize one test phone, then choose **Check Android USB tools**.
- **Optional integrations** include [Codex](agent.md), the [Codex plugin](plugin.md) and transcription. Install and sign into the Codex CLI to run an agent locally. For a cached plugin that can find bundled Node, run `./install.sh` first. You can also launch the unpacked `./repro` directly on systems that accept unregistered apps.

## Local data and updates

Repro connects to [the local workspace](http://127.0.0.1:4319/) or starts it when the port is free. Quit a standalone source server before first launch if you want a separate desktop library. The app uses `$XDG_DATA_HOME` when it is absolute and defaults to `~/.local/share`.

| Under the data directory | Purpose |
| --- | --- |
| `repro/Workspace/` | Library, settings, database, media and local speech model |
| `repro/Recordings/` | Local copies, recovery metadata and markers |
| `repro/desktop-prefs.json` and `repro/.env` | Recorder preferences and optional [environment overrides](../.env.example) |
| `repro-desktop/` | Replaceable application files |

If a capture ends unexpectedly, choose **Review interrupted clip**. Repro offers a private draft for the original workspace. It never starts a run from an incomplete take. **Saved on PC** opens the recording folder. If conversion failed, the library can offer **Download original**. Only bytes saved before interruption can be recovered.

To update, quit Repro, extract the new archive elsewhere and rerun its installer. There is no automatic updater. To uninstall, quit Repro and remove the installed `repro-desktop/` directory, the `~/.local/bin/repro` symlink, `applications/dev.repro.Repro.desktop` and `icons/hicolor/512x512/apps/dev.repro.Repro.png` under your data directory. Keep `repro/` to preserve recordings.

## Build and test

Use Node 24.2+, npm, tar with xz support and unzip. The Windows and Linux desktop apps share the Electron sources in `windows/`. Runtime downloads are checked against pinned SHA-256 digests.

```sh
npm ci
npm --prefix windows ci --ignore-scripts
npm --prefix windows run check
npm --prefix windows test
node --test linux/*.test.mjs
npm run linux:build
npm run linux:smoke
```

On Linux the default architecture matches the host. To cross-package, append `-- --arch=x64` or `-- --arch=arm64` and set `REPRO_LINUX_ARCH` to the same architecture for the smoke check. The archive and checksum land under `artifacts/releases/`. Cross-platform checks inspect the installed files. Native Linux checks also start the packaged server and plugin in a temporary home.

Use a disposable Linux runner with port 4319 free for the desktop checks. The X11 test requires Xvfb, xauth and dbus-run-session. The Wayland test uses Sway, PipeWire, WirePlumber, D-Bus, gdbus and the desktop and wlroots portals in `/usr/libexec`. The synthetic microphone option also requires PulseAudio, pactl and FFmpeg with PulseAudio output.

```sh
REPRO_LINUX_UI=x11 npm run linux:smoke
REPRO_LINUX_UI=wayland REPRO_LINUX_AUDIO=synthetic npm run linux:smoke
```

Both tests override a planned MCP handoff with **Save draft**, then crash the renderer during a second take, restore its marker and play the recovered draft. The library renders a masked copy, removes audio when present and loads the handoff preview. Wayland also declines a request and checks that each action opens the chooser just once. The optional audio check feeds a generated signal to an isolated virtual microphone and verifies the recovered MP4 contains audible samples.

## What we tested

The x64 build installed and started its server and plugin on stock Arch Linux in a container. Both x64 and ARM64 builds passed desktop checks on virtual X11 and Wayland displays in Debian containers. The Wayland checks used headless Sway 1.12 and xdg-desktop-portal-wlr 0.9.0. The older 0.7.1 portal failed to negotiate frames with the virtual Pixman renderer.

The test runner launches Electron under Playwright. Distribution sandbox policies, physical Hyprland, GNOME and KDE sessions, hardware audio and Android USB still need on-device checks before a stable release.
