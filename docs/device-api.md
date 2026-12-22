# Phone capture

Each pairing grants upload access to **one project and one destination**. An iPhone can save several pairings, including different projects on the same computer. A pairing cannot browse recordings, read media, change settings, manage repositories or call MCP. For capture from a phone plugged into a Mac, see [USB recording](usb.md).

## Pair and send

1. Open **Devices** in the web workspace. For a local Mac, put the phone and computer on the same trusted network. Keep Repro running.
2. Name the phone and choose an existing project. Select **Save draft** for private review, **Send to MCP** for a [shared report](mcp-tools.md), or **Run Codex** for the project's [local repository](agent.md). A Codex pairing can authorize edits and separately billed Astra review on each upload. Check those permissions before continuing.
3. Choose **Create pairing code** or **Allow Codex & create code**. Scan the QR code with the phone's camera. If the camera cannot open Repro, select **Copy pairing link** and paste the link into **Pair workspace** in the app. Check the workspace address and confirm pairing. The code is private, single-use and valid for 10 minutes.
4. Record and open the clip to send it. Pairing leaves automatic sending off. If enabled, iPhone sends new screen recordings when you return to Repro. Android starts sending after a normal stop. Keep the local copy until the workspace finishes processing.

On iPhone or Android, choose **Pair another workspace** and repeat setup once for each project or action. Tap the project beside **Repro** to change your default, or choose **Send to** on a recording to send just that clip somewhere else. Choosing a new default turns off automatic sending. A retry uses the original pairing. Check for a previous upload before choosing a different pairing, which can start a second run.

**Close** hides a pending code. **Cancel code** invalidates it. If an exchange is interrupted, revoke the entry in **Devices** and create a fresh code. A paired credential has no scheduled expiry. **Disconnect** in the phone app removes just that local connection. **Revoke access** in the workspace also invalidates the credential on the server and interrupts active uploads. Previously accepted recordings and agent jobs remain in the workspace.

## Connection lifecycle

**Local Mac.** The first pairing opens a dedicated HTTPS listener for capture only. It chooses a private IPv4 interface and port `4320`. Set `REPRO_DEVICE_HOST` to a private IPv4 address assigned to the computer and `REPRO_DEVICE_PORT` to choose a different port. Leave the dashboard, owner API and MCP on loopback. Restart Repro after changing these settings.

OpenSSL creates a self-signed certificate and private key in `capture-tls.pem` in the workspace data directory. On a local Mac this defaults to `~/Library/Application Support/Repro/Workspace`. Keep this directory private. On startup the listener reopens if there is a paired phone or unexpired local code. It closes when the last such entry is revoked or expires. If the address, port or certificate changes, revoke the old pairing and pair again.

**Hosted workspace.** The app uses the HTTPS origin in `REPRO_ORIGIN` with its normal certificate. Preserve the original Host and Authorization headers through the reverse proxy. Allow the required upload size and time, and keep Authorization and X-Repro-Meta out of logs. Hosted destinations are draft or MCP. A Codex destination requires a local workspace. Disconnecting or replacing its repository connection requires a fresh pairing.

## Owner API

Use the workspace origin and the owner session when a password is configured. Include `X-Repro: 1` on writes. The owner API rejects bearer credentials and is unavailable on the LAN capture port.

| Request | Result |
| --- | --- |
| `GET /api/workspace` | The `devices` array contains paired devices and pending entries. No codes or tokens are returned. |
| `POST /api/devices` | Send JSON with `name`, the exact existing `project` and `destination` of `draft`, `mcp` or `codex`. Include `repositoryId` only for Codex. HTTP 201 returns `device` and the one-time QR `link`. |
| `DELETE /api/devices/<device-id>` | HTTP 204 revokes a pending code or paired credential. |

## Native capture protocol

The QR contains `repro://pair?v=1&origin=<percent-encoded HTTPS origin>&code=<one-time code>&pin=<hex>`. Codes start with `pc_` and device tokens with `rc_`, each followed by 43 base64url characters. Accept only an HTTPS origin with no path, user information, query or fragment. Disable redirects. Capture requests must match the expected Host and omit query strings, Origin, Sec-Fetch-Site and Content-Encoding.

For local pairing the pin is the 64-character lowercase SHA-256 hex digest of the **DER leaf certificate**. Check it before sending credentials on every TLS connection. Keep the pin and origin together. Do not install a system-wide trust exception. Hosted links omit the pin and use normal certificate and host validation.

| Request | Credential | Result |
| --- | --- | --- |
| `POST /capture/pair` with an empty body and no Transfer-Encoding | `Authorization: Bearer pc_…` | HTTP 201 with `token`, `project`, `destination`, `apply` and `astra`. Save the token in secure device storage and discard the code. |
| `GET /capture` | `Authorization: Bearer rc_…` | HTTP 200 with the same destination fields, excluding the token. Verify them before sending. |
| `POST /capture/recordings/<UUID-v4>` | `Authorization: Bearer rc_…` | HTTP 202 with the stable server recording `id`, `project` and `destination`. Check processing and delivery in the workspace. |

Stream raw MP4 bytes as `video/mp4` or `application/octet-stream`. The maximum body size is 1 GiB. Processing rejects clips over 30 minutes before delivery. Set `X-Repro-Meta` to standard padded base64 of UTF-8 JSON, limited to **8,000 encoded characters total**. A nonempty title is required (up to 160 characters). Notes (up to 8,000 characters) and up to 100 markers are optional. Each marker uses an integer from 0 to 1,800,000 milliseconds from the start and up to 500 characters of text. For a spatial pin, include both `x` and `y` as fractions from 0 to 1 measured from the left and top of the displayed video, excluding letterboxing. The timestamp applies to both video and narration. Update the receiving workspace to 1.2.0 or later before sending spatial pins.

```json
{"title":"Cart count","notes":"Added two items","markers":[{"atMs":2250,"text":"Count still zero","x":0.72,"y":0.15}]}
```

## Retries and limits

Generate one UUID v4 per recording. After a network interruption, resend the original bytes from zero with the same UUID and credential. Repro scopes receipts to the pairing. A repeated accepted upload returns the original receipt, even if the owner has deleted that recording. Pairing again creates a new scope. Check the workspace before resending through another pairing.

Send one upload per device at a time. The server accepts up to four concurrent uploads, with a 60-second idle timeout and a 30-minute transfer limit. Honor `Retry-After` on HTTP 429. On 401, 403 or 409, stop and check the connection, credential and destination. Correct the payload for 400, 413 or 415. HTTP 202 confirms receipt only.
