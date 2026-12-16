# Record a phone from the Mac menu bar

Use the Mac app on macOS 15 or newer. Choose your project and delivery in Repro, then select a USB source. You can record directly without pairing a mobile client. If you want to record on the phone away from your desk, use [phone pairing](device-api.md).

**Audio** comes from the Mac's selected input when you enable the microphone. USB recordings exclude phone and computer playback audio. Repro requests microphone permission only when narration is enabled.

## iPhone and iPad

1. Unlock the device, use a data cable, and trust your Mac on the device.
2. Choose **iPhone or iPad via USB** and start recording. Allow Camera access when macOS asks. macOS exposes an iOS screen as an [AVFoundation capture device](https://developer.apple.com/documentation/avfoundation/avcapturedevice).
3. If multiple eligible screens are connected, select one by name and identifier suffix. Wait for Repro to show that recording has started.
4. Demonstrate the issue, add markers as needed, and stop from the Mac before disconnecting.

Repro enables wired screen discovery only when you request a take. It accepts external, multiplexed iOS screen devices and excludes ordinary webcams and Continuity Camera. If no screen appears, unlock the device again and close other apps using its screen. Check **System Settings → Privacy & Security → Camera**.

## Android

Choose **Android via USB** in the Mac menu. If the tools are missing, click **Install Android USB tools**. Repro downloads [Genymobile’s macOS build of scrcpy 5.1](https://github.com/Genymobile/scrcpy/blob/v5.1/doc/macos.md), checks its SHA-256 digest and extracts it with the included adb under `~/Library/Application Support/Repro/Tools`. Setup does not connect to a phone or change your shell. The equivalent command in the source checkout is `npm run setup:android-usb`. To use an already downloaded release, append `-- --archive /path/to/release.tar.gz`.

If you prefer Homebrew, install the tools yourself. Skip the second command if you already have adb from Android Studio.

```sh
brew install scrcpy
brew install --cask android-platform-tools
```

1. On the phone, turn on USB debugging in Developer options. Connect **one Android phone** with a data cable and approve the prompt for your trusted Mac.
2. Choose **Android via USB** and start. Wait for recording to begin before narrating. Repro uses [USB selection](https://github.com/Genymobile/scrcpy/blob/master/doc/connection.md#selection) and [headless recording](https://github.com/Genymobile/scrcpy/blob/master/doc/recording.md#no-playback) without remote control.
3. Stop in Repro and keep the cable connected until the file finishes. You can then disable USB debugging on the phone.

Repro looks for the private scrcpy build first. It also checks `/opt/homebrew/bin`, `/usr/local/bin` and `/opt/local/bin` for scrcpy and adb. It prefers an existing adb in those locations or `~/Library/Android/sdk/platform-tools` to keep using your SDK version. The recorder waits for scrcpy to finish the MP4 before adding narration.

## If a take is interrupted

Repro keeps temporary video and narration in the take's private folder under `~/Library/Application Support/Repro/Recordings/`. After a successful export Repro removes the separate tracks. A disconnect or failed export can leave an incomplete file here. Repro sends only a finished recording to the selected destination. Keep enough free space for the source and exported MP4 together.

If direct USB capture is unavailable, open a mirrored phone window and choose **Screen or window** in Repro. For a simulator or emulator, use **Simulator or emulator** and select its window in the Mac picker.

## Offline checks

Run `swift test --package-path macos --filter USBCaptureTests`. These tests use generated frames and audio plus a temporary recorder script. They never access a real phone, camera, or microphone. Hardware-specific trust prompts, cable behavior and real-device audio latency require separate verification.
