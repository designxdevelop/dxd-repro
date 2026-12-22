# Repro for Android

This native Kotlin app records a screen or a supported app window, with optional microphone narration. You can capture, review, annotate, export and share recordings without an account or server. The default is **Always review**.

## Build and test

Use Android Studio with JDK 17 or newer, the Android SDK platform 36.1 and Android SDK Build Tools. The app runs on Android 11 or newer. It targets API 36. The project uses Android Gradle Plugin 9.4.1 with built-in Kotlin and a Gradle 9.7.1 wrapper pinned to the [published distribution checksum](https://gradle.org/release-checksums/).

Open this directory in Android Studio or run these commands from `android/`. On macOS with Android Studio installed at its usual location, the environment can be set in the current terminal as shown. Adjust the paths for other installations.

```sh
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_USER_HOME="$PWD/.local-android"
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

The first build downloads missing dependencies. The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. The application ID is `dev.repro.recorder`. The optional `ANDROID_USER_HOME` setting above keeps the generated debug keystore inside the ignored project directory. Use the same debug keystore to update an existing installation and retain its private library.

The JVM tests exercise link validation, migration from a single pairing, workspace selection, automatic-send consent, metadata bounds, retry IDs and a loopback HTTPS server with a disposable certificate and synthetic bytes. They need the JDK's `keytool` and permission to bind to loopback. They do not open a device, contact a workspace, or run a coding agent.

## Build a signed Android download

The release package is `com.designxdevelop.repro`. It can coexist with `dev.repro.recorder` and has its own recordings and pairing credentials. Export any recordings you want to keep before uninstalling either app.

1. Set the SDK and JDK paths as above. Install SDK Build Tools 36.1.0 or select a compatible installed version with `REPRO_ANDROID_BUILD_TOOLS`. From `android/`, build both APKs **before** loading release credentials. The offline signing check creates a one-day test key outside the repository and removes it on completion.

   ```sh
   ./gradlew :app:assembleRelease :app:lintRelease :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
   cd ..
   node android/check-signing.mjs
   ```

2. Use your [Android app signing key](https://developer.android.com/studio/publish/app-signing) for direct downloads. Back it up privately for future updates. Set `REPRO_ANDROID_KEYSTORE` to the absolute path of the keystore outside this checkout and `REPRO_ANDROID_KEY_ALIAS` to its alias. Record the trusted certificate’s SHA-256 fingerprint in `REPRO_ANDROID_CERT_SHA256`. For the first release, read that public fingerprint with the following command. Retain it independently to check future builds.

   ```sh
   "$JAVA_HOME/bin/keytool" -list -v -keystore "$REPRO_ANDROID_KEYSTORE" -alias "$REPRO_ANDROID_KEY_ALIAS"
   ```

3. Supply `REPRO_ANDROID_STORE_PASSWORD` through your secret manager for the signing process only. Supply `REPRO_ANDROID_KEY_PASSWORD` if the key password differs. Keep passwords out of command lines, project files and Gradle properties. Run from the repository root.

   ```sh
   node scripts/release-android.mjs
   ```

   The script validates the manifest, alignment, bundled notices and [APK signature](https://developer.android.com/tools/apksigner). It prints a SHA-256 checksum and writes `artifacts/releases/Repro-<version>-Android.apk`. It refuses to replace an existing file. Nothing is uploaded.

4. For updates, increase `versionCode` and `versionName` in `android/app/build.gradle.kts`. Pass `--previous /path/to/previous.apk` when signing to check the package, trusted certificate and version increase. To recheck an existing download with the public fingerprint alone, run `node scripts/release-android.mjs --verify /path/to/download.apk`.

### Google Play App Bundle

1. Set `JAVA_HOME` and `ANDROID_HOME` as above. Set `REPRO_ANDROID_BUNDLETOOL` to the path to Google's [bundletool-all JAR](https://github.com/google/bundletool/releases) (tested with 1.18.3). From the repository root, build and run the disposable signing test before loading credentials.

   ```sh
   cd android
   ./gradlew :app:bundleRelease :app:assembleRelease :app:assembleDebug :app:lintRelease :app:testDebugUnitTest
   cd ..
   node android/check-signing.mjs --bundle
   ```

2. Use the signing environment variables above with your **Play upload key** and its certificate fingerprint. Keep using the original app signing key for direct APKs. Run `node scripts/release-android.mjs --bundle` from the repository root.
3. The script validates the bundle and package with [bundletool](https://developer.android.com/tools/bundletool), signs with [jarsigner](https://developer.android.com/build/building-cmdline#sign_cmdline), and verifies all entries against the pinned certificate. It saves `artifacts/store/android/Repro-<version>-<code>-Android.aab` locally. Use `node scripts/release-android.mjs --verify /path/to/upload.aab` to verify again without the private key. No store upload or enrollment is performed.

## Make a recording

1. Leave the mic off for a silent MP4 or choose **Mic on** to narrate. The app requests microphone access only for narration. It does not capture system audio.
2. Tap **Start recording**. Allow notifications to get **Stop** and **Add marker** in the notification shade. Android asks for screen sharing consent for each recording.
3. Choose a single app if Android offers it, or share the whole screen and switch apps. Avoid showing private information. Protected windows may appear blank. Rotation can add letterboxing.
4. Tap **Add marker** to flag a moment. Use the notification, Android’s sharing control or **Stop recording** in Repro to finish. Clips are limited to 30 minutes or 1 GiB.
5. Open a recording to play it, jump to a marker, rename it, add notes, export an MP4 with the system file picker or share through Android. During review, tap **Add marker** to pause playback. Tap a spot on the video to pin it or keep just the timestamp. Add an optional note beside the marker. Notes and markers are sent as metadata to Repro. A standalone MP4 contains the recorded picture and optional audio.

The library is private to this app and excluded from backups. Clearing app data or uninstalling removes local recordings. Deleting a local recording leaves already shared, sent and exported copies alone.

If Android closes Repro after the MP4 is finalized but before it appears in the library, reopening the app can recover the video locally. Recovery never sends it. A force-stop before the MP4 is finalized can leave an unplayable file.

## Pair and send

1. In the Repro workspace, open **Devices**. Choose a project and destination and create a pairing code. For direct pairing, put the phone and the computer on the same private network. The phone's Help dialog links to the [mobile privacy policy](https://designxdevelop.com/repro/privacy/).
2. Scan the code with the phone’s camera and open it in Repro. You can also use **Copy pairing link** on the computer and paste it under **Pair workspace** on your phone. Keep this short-lived link private. Check the workspace address before approving.
3. Tap the workspace name at the top of Repro to choose a default or **Pair another workspace**. You can keep several projects and actions on the same server. Each new pairing becomes the default. Pairing or switching defaults turns off automatic sending.
4. Open a recording and tap **Send to** to choose a workspace for that recording only. Confirm the project, action and server. Under **On stop**, choose **Send immediately** or **5-second countdown** and confirm the default workspace. The countdown starts when Repro is visible. **Review** stops the timer, **Send now** skips the wait, and **Cancel** keeps the clip in your library. Leaving the app during the countdown also keeps the recording local. Select **Always review** to turn this off. A Codex destination starts the CLI in the paired repository. The confirmation identifies read-only review, local edits and optional cloud processing, including selected frames and audio for Astra.
5. To disconnect one workspace, tap the workspace name at the top of Repro and use the trash icon beside the pairing. Other pairings and local recordings stay saved. To invalidate the server-side credential, revoke the device in that workspace.

The app checks the project, destination, edit permission and Astra setting before sending. It streams the MP4 without holding the whole file in memory and keeps a local copy. If the network drops, reopen the recording to retry. Repro remembers the original pairing and upload ID even after you switch defaults, so the server can return the original receipt. If you disconnect that pairing, choose a destination explicitly. Check the previous workspace before confirming a different pairing. Sending again with another credential can create a second recording or start another run. Local edits after a successful send do not update the remote copy.

## Implementation notes

- Android [MediaProjection](https://developer.android.com/media/grow/media-projection) feeds an H.264 MediaRecorder surface. A [foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types) owns capture and active transfers. An interrupted or failed send is never retried silently.
- Pairing credentials, the default selection and automatic-send consent are sealed together with AES-GCM using an [Android Keystore](https://developer.android.com/privacy-and-security/keystore) key. Upgrading from a single pairing preserves that credential and its existing opt-in. Recording metadata stores only a local pairing ID for retries. Pairing requires HTTPS. Hosted links use platform certificate and hostname checks. For a pinned local link only, the app requires the exact SHA-256 digest of the certificate’s DER leaf on the paired origin. It refuses redirects and never modifies global TLS defaults.
- Video titles are limited to 160 UTF-16 code units, notes to 900 and markers to 20. The app checks the wire limit of 8,000 base64 characters before upload.
- Android’s [local network permission](https://developer.android.com/privacy-and-security/local-network-permission) changes when targeting API 37. Revisit that permission before raising the target SDK.

## Device checks

Use a test workspace and a harmless test app. Verify that denying capture starts nothing, the timer and Stop control stay in sync after choosing a single app, a marker seeks correctly after stopping, and playback works after closing and reopening Repro. Repeat with microphone consent granted and denied, and with Android’s system Stop control. Try a manual draft upload, a failed transfer while offline and a retry. Choose **Always review** again after testing automatic delivery.

Pair two test projects on the same server. Check that choosing one for a recording leaves the other as the default. Interrupt an upload, change the default and reopen the recording. Verify that **Retry upload** still targets the first pairing. Disconnect that pairing and confirm that choosing another shows a duplicate-upload warning. Cancel the send and verify the other workspace remains available.
