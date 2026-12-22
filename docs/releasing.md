# Release Repro

Once the settings below are in place, run this from a clean checkout of `main` matching `origin/main`. Use a stable version higher than the current one. Minor and patch must each be at most 999.

```sh
npm run release -- 1.1.1
```

Append `--dry-run` to check the proposed version, manifests, branch, remote and tag without writing anything. One release sets the same public version for Mac, Windows, Web, the Codex plugin, Android and iPhone, including its broadcast extension. It advances the Android version code and iPhone build number independently. The command commits the changes and atomically pushes main and the annotated tag. Follow [Release Repro](https://github.com/designxdevelop/dxd-repro/actions/workflows/release.yml) for the publishing result.

For a store release, build the [iPhone archive](../ios/README.md) and [Google Play bundle](../android/README.md) from that same tag. Store review and publication are separate. Check the store build counters before submitting, especially if a previous release needed a rebuild. Keep the public version unchanged when retrying the same release with a new internal build number.

A push to main runs tests. A matching stable `v*` tag on main starts the release. No GitHub Release entry is needed. The workflow checks configuration before building, signs the Windows installer and Android APK, signs and notarizes the Apple silicon Mac app, and builds Web and iOS Simulator ZIPs. The Simulator build prefers Xcode 27 and can use the runner’s default SDK for the simulator-only import path. It cannot be installed on an iPhone.

## One-time setup

Configure [Actions secrets](https://github.com/designxdevelop/dxd-repro/settings/secrets/actions) and [variables](https://github.com/designxdevelop/dxd-repro/settings/variables/actions) in dxd-repro. Protect main and release tags against unauthorized changes. Restrict the `windows-release` environment to release tags and main for manual builds.

1. **Windows** Keep the [Azure signing settings](windows.md). Add a federated credential for the GitHub environment with subject `repo:designxdevelop@19741938/dxd-repro@1499776489:environment:windows-release`. A credential tied to main alone cannot authorize the tag build.
2. **Apple** Store the base64-encoded Developer ID Application certificate and private key exported as a password-protected PKCS#12 in `MAC_CERTIFICATE_BASE64`, with `MAC_CERTIFICATE_PASSWORD`. Set `ASC_KEY_BASE64` to the base64-encoded App Store Connect team API key (.p8), plus `ASC_KEY_ID` and `ASC_ISSUER_ID` for notarization.
3. **Sparkle** Follow the key setup below. Keep the same key pair across releases.
4. **Android** Use the existing release keystore. Set secrets `REPRO_ANDROID_KEYSTORE_BASE64`, `REPRO_ANDROID_KEY_ALIAS`, `REPRO_ANDROID_STORE_PASSWORD` and, if different, `REPRO_ANDROID_KEY_PASSWORD`. Set variable `REPRO_ANDROID_CERT_SHA256` to the certificate fingerprint of the published APK.
5. **Hosting** Set `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` to R2 S3 credentials scoped to object read/write in `dxd-repro-releases`. Add a dedicated SSH deploy key with write access to `designxdevelop/dxd-2026` and store the private key as `REPRO_SITE_SSH_KEY` in Repro Actions. That repository's CI deploys the verified site.

### Create the Sparkle key once

Run on a trusted Mac with Xcode and GitHub CLI authenticated to the repository. Back up the signing key securely. The private key stays in Keychain and GitHub Secrets. The public key is embedded in the app.

```sh
swift package --package-path macos resolve
keys=macos/.build/artifacts/sparkle/Sparkle/bin/generate_keys
"$keys" --account dev.repro.menubar
gh variable set SPARKLE_PUBLIC_KEY --body "$("$keys" --account dev.repro.menubar -p)"
(
  set -eu
  umask 077
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  "$keys" --account dev.repro.menubar -x "$dir/key"
  gh secret set SPARKLE_PRIVATE_KEY < "$dir/key"
)
```

## Delivery and retries

The workflow verifies both desktop feeds against the final signed files and checks the site in a separate checkout. It uploads immutable files and updates the site. It waits for the Mac, Windows and Android links to point to the new version, then checks the public SHA-256 digest of every download, including the unlisted Web, Simulator and source archives. It replaces the uncached `latest.yml` and `appcast.xml` feeds separately. If one fails, the other may already be live.

Windows installer users on 0.1.4 or later can receive updates. Portable Windows and older Mac users must install an updater-enabled build manually once. Web, Android and iOS Simulator downloads remain manual.

If a job fails, inspect its log and rerun failed jobs with the original artifacts. New signing timestamps change the files. Never replace an existing version with different bytes. If a rebuild conflicts with published files, use a higher version. A failed atomic push leaves the local release commit and tag intact. Check remote refs before retrying the push printed by the command.

If CI itself needs a fix before uploading any files, run Release Repro manually from main with the original tag. The retry rejects product changes and publishes the original tagged source archive.
