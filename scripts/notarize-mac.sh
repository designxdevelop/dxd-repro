#!/bin/bash
set -euo pipefail
umask 077
tmp=$(mktemp -d)
chain="$tmp/signing.keychain-db"
password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$chain"
trap 'security delete-keychain "$chain"; rm -rf "$tmp"' EXIT
security set-keychain-settings -lut 3600 "$chain"
security unlock-keychain -p "$password" "$chain"
security list-keychains -d user -s "$chain" login.keychain-db
printf %s "$MAC_CERTIFICATE_BASE64" | base64 -D > "$tmp/certificate.p12"
security import "$tmp/certificate.p12" -k "$chain" -P "$MAC_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$chain" >/dev/null
REPRO_SIGN_IDENTITY=$(security find-identity -v -p codesigning "$chain" | awk -F '"' '/"Developer ID Application:/ {print $2}')
test -n "$REPRO_SIGN_IDENTITY"
export REPRO_SIGN_IDENTITY
unset MAC_CERTIFICATE_BASE64 MAC_CERTIFICATE_PASSWORD
env -u ASC_KEY_BASE64 npm run mac:release

printf %s "$ASC_KEY_BASE64" | base64 -D > "$tmp/AuthKey.p8"
unset ASC_KEY_BASE64
xcrun notarytool submit artifacts/mac-export/Repro-macOS-arm64.zip \
  --key "$tmp/AuthKey.p8" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" \
  --wait --output-format json | tee "$tmp/result.json"
test "$(plutil -extract status raw "$tmp/result.json")" = Accepted
app=artifacts/mac-export/Repro.app
xcrun stapler staple "$app"
xcrun stapler validate "$app"
codesign --verify --deep --strict "$app"
spctl --assess --type execute "$app"
mkdir -p artifacts/distribution
ditto -c -k --keepParent --norsrc "$app" "artifacts/distribution/Repro-$(node -p 'require("./package.json").version')-macOS-arm64.zip"
