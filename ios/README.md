# Repro for iPhone and iPad

Record a screen walkthrough with optional narration, review it on your device, and share an MP4 or send it to a paired Repro workspace. Recording, import, playback, annotation, sharing and deletion work without an account or a server.

## Build and sign

Use Xcode 27 or later on a Mac, with the repository checked out in full. Open [Repro.xcodeproj](Repro.xcodeproj) and select the **Repro** scheme. The app compiles [Signal.swift](../shared/Apple/Signal.swift) directly. The project embeds its **ReproBroadcast** extension. There are no third-party iOS packages, project generators or CocoaPods steps.

1. Create an untracked `ios/Config/Local.xcconfig` with your own values. The project defaults to `dev.repro.recorder`, `dev.repro.recorder.broadcast` and `group.dev.repro.recorder`.

   ```xcconfig
   REPRO_BUNDLE_PREFIX = com.yourcompany
   DEVELOPMENT_TEAM = YOUR_TEAM_ID
   ```

2. Enable the same App Group on both identifiers in your Apple developer account and verify **Signing & Capabilities** for both targets. With the example prefix, the group is `group.com.yourcompany.recorder`. You can also set `REPRO_APP_GROUP` to a group already provisioned for both targets. Both targets use the [same entitlement](Config/Repro.entitlements). No team or signing key is checked in.
3. Select an iPhone or iPad running iOS or iPadOS 18 or later, then build and run. Screen recording requires a physical device. Simulator can exercise the library, Photos importer, playback, sharing and pairing. An unsigned Simulator build without Keychain access holds a test pairing only until the process closes.

### TestFlight and App Store builds

From the repository root, run `node scripts/build-ios-store.mjs --check` to build and inspect an unsigned iPhone and iPad archive. The script sets `com.designxdevelop.repro`, `com.designxdevelop.repro.broadcast` and `group.com.designxdevelop.repro` for this build only. It checks both targets and removes the temporary archive.

For a signed archive, configure Xcode with the team's signing certificates and provisioning profiles for both identifiers and the shared App Group. Set `REPRO_IOS_TEAM_ID` in your environment. The app and extension inherit the public version and build number from the shared release.

Run `npm run ios:store -- --archive-only` to keep a verified Xcode archive in `artifacts/store/ios/<version>-<build>/`. Open it in Xcode Organizer for distribution signing and upload when ready. This also works on a Mac with only development signing credentials.

For a local App Store IPA export, use the distribution certificate and the build number in `Config/Repro.xcconfig` or a higher unused number for a retry.

```sh
node scripts/build-ios-store.mjs --build 2
```

The script checks the exported app and extension signatures, team and App Group. It saves `Repro.xcarchive` and `Repro.ipa` in `artifacts/store/ios/build-2/` for this example. It never replaces an existing build, requests provisioning updates or uploads to Apple. Test cross-app recording on a physical iPhone and iPad before distribution. See [Apple's distribution guide](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases).

## Record and review

1. On iOS 27 or later, tap **Start recording**. In the system screen sharing picker, enable the microphone for narration and approve full-screen capture. Repro uses [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-on-ios) with the screen-capture and audio background modes.
2. On iOS 18–26, tap the native broadcast control, select **Repro** if prompted, enable the microphone if desired and tap **Start Broadcast**. The [ReplayKit sample handler](https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler) writes H.264 and optional AAC to the App Group with AVAssetWriter. Keep the initial orientation during these recordings. Apple deprecated this extension API in iOS 27.
3. Switch to the app you want to demonstrate. Use the system recording indicator to stop, then return to Repro. On iOS 27 and newer, you can also stop inside Repro. Protected content may be unavailable. The recorder requests the screen and optional microphone only. It does not request another app’s audio.
4. New recordings open for review by default. Scrub to a moment and tap **Add marker** to pause. Tap a spot in the video or choose **Time only**. Add an optional label, then tap the timestamp to return to that moment. You can add up to eight markers. Pins and labels travel as metadata and are not burned into the MP4. Use the share button to export the MP4, including to Files. **Delete recording** requires confirmation and affects only the local copy. **Import video** uses the system Photos picker and leaves the source untouched. Imports retain their existing audio.

A private App Group folder holds each MP4 and its metadata. The library excludes its folder from backup and publishes each completed take by renaming a staging directory. Incomplete takes are hidden and cleaned up on a later launch. Capture stops with a safety margin before 30 minutes or 1 GiB. A limit-triggered stop saves locally and disables automatic delivery for that clip. The editor caps titles at 160 UTF-16 units, notes at 900, and each marker label at 120. The entire encoded metadata header is limited to 8,000 characters.

## Pair and send

In the Repro workspace, create a phone pairing for the intended project and destination. On a private network, connect the phone and computer to the same Wi-Fi network and allow Repro local network access. Scan the QR with Camera or open the workspace menu and paste the full link. Verify the host and certificate fingerprint when present, then tap **Pair workspace**. The workspace menu also links to the [mobile privacy policy](https://designxdevelop.com/repro/privacy/).

- To save another project, choose **Pair another workspace** and use a fresh code for that project. You can keep several projects or actions on the same computer and pair other computers too. The app keeps your existing pairing when you upgrade.
- Tap the project beside **Repro** to switch your default. Open a recording and tap **Send to** to choose a different pairing for just that clip. Review the host and action before sending. **Save draft** creates a private draft. **Send to MCP** shares with authorized agents. A **Codex** destination can start a review or allow edits. Astra can send frames and narration to OpenAI for paid analysis.
- The **On stop** menu defaults to **Always review**. To send automatically, choose a pairing under **5-second countdown** or **Send immediately** and confirm. The timer starts when you return to Repro. Choose **Review** to edit, **Send now** to skip the wait, or **Cancel** to keep the recording local. Leaving Repro during the countdown also keeps it local. Return to Repro after stopping and keep it open until the upload finishes. Adding or switching the default pairing turns automatic sending off. Existing clips and imports stay local until you send them.
- An interrupted upload requires a manual retry. A retry uses the original pairing and recording ID even if you change the default. Check for an earlier upload before sending with a different pairing, which can create another copy or start a second run.
- In **Workspaces**, swipe a row to disconnect it, or use the selected workspace’s **Disconnect** button. This removes only its credential from this device. Revoke the corresponding entry in the desktop workspace to invalidate the credential on the server.

The app only accepts the `repro://pair` link with one exact HTTPS origin, a one-time code, and an optional SHA-256 fingerprint of the leaf certificate in DER format. It verifies the pin for self-signed LAN connections, uses the platform trust store without a pin, and refuses redirects. The one-time code is sent only as a bearer header to `POST /capture/pair`. The app saves the pairings and default selection together in the device-only Keychain, accessible while unlocked. The broadcast extension cannot read them. The app checks `GET /capture` before streaming the MP4 with `URLSession.uploadTask(with:fromFile:)` to `POST /capture/recordings/<uuid>` using the same pairing. It stops reading a workspace reply if it exceeds 64 KiB.

## Verify from the repository root

```sh
swift test --package-path ios
node ios/Tests/Integration/transport.mjs
xcodebuild -project ios/Repro.xcodeproj -scheme Repro -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/.build/simulator \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build
xcodebuild -project ios/Repro.xcodeproj -scheme Repro -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath ios/.build/device \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build
```

Swift Testing runs on the Mac and uses [the synthetic example](../public/example.mp4) to check playable output with and without narration. It also covers invalid links, metadata bounds, stable request IDs, atomic publication and automatic-send consent. The transport test requires Node and OpenSSL. It compiles the actual Swift client and starts a disposable HTTPS listener on loopback to exercise pin matching, system trust rejection, redirects, exact MP4 bytes, retry IDs and destination changes. Neither test captures a screen or microphone, pairs a phone or contacts a live workspace. The example is never bundled into the app.

For a physical smoke test, record a non-sensitive cross-app action with the mic on, stop from the system indicator, and verify playback and narration after returning. Repeat with the mic off. With a disposable draft pairing, confirm that automatic sending leaves old clips and imports local, that a new take arrives once, and that a revoked key leaves a failed upload available for manual retry.
