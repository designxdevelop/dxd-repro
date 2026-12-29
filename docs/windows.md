# Repro for Windows

Repro runs on **Windows 10 and Windows 11 (x64)**. The app includes a desktop workspace, a system tray recorder, Node.js and LGPL FFmpeg/FFprobe.

## Using Repro on Windows

1. Launch **Repro** from Start or the portable ZIP. The compact recorder opens by the system tray. Click the coral tray icon to show or hide it.
2. Select **Add repository** in the full window’s sidebar or the tray workspace menu. Ctrl-click to select up to 16 trusted Git folders together. Check the workspace names before saving.
3. Choose a workspace, check **On stop**, then select **Start recording**. Choose the screen or window to capture, or select **Android via USB** before starting.
4. During screen recording, Repro captures your selected display/window, optional **PC microphone**, and optional **System audio** (WASAPI loopback).
   - Click **Hide** to keep recording without the controls. Click the Repro tray icon or press `Ctrl+Shift+H` to show or hide them.
   - Press `Ctrl+Shift+M` to mark a moment and `Ctrl+Shift+R` to stop, even when hidden. If a shortcut is unavailable, right-click Repro in the tray and choose **Mark moment** or **Stop recording**.
5. **Android via USB** downloads Genymobile's checksum-pinned Windows `scrcpy` + `adb` tools into `%LOCALAPPDATA%\Repro\Tools`.
   - *iPhone/iPad note:* Windows has no native USB screen capture driver equivalent to macOS CoreMediaIO, so iPhone capture on Windows uses **Settings → Pair phone (beta)** over Wi-Fi.

### Browse recordings and sessions

Choose **Open Repro** at the bottom of the recorder or right-click the tray icon and select **Open Repro**. Closing the full window keeps your edits and uploads active. **Open Repro** brings back the same view. To jump straight to recordings, choose **Open library** from the tray menu. **Record** in the full window brings up the recorder with the selected workspace ready for you to confirm.

### Choose where a recording goes

Each workspace has its own library, Git folder and **On stop** choice. A batch starts with **Save draft** and read-only access in each workspace. Connecting a single folder with **Connect for review** selects **Run Codex** for that folder. You can switch to **Save draft** before recording and select the destination later. **Allow local edits** only applies to the selected checkout.

Switching workspaces during capture leaves that recording tied to its original destination. If a repository is replaced or disconnected before an upload finishes, the tray keeps the local file for recovery. Choose **Show local recordings** to find it.

Open **Settings** to configure Codex or speech transcription (`pip install openai-whisper` and **Download Whisper model**, or add an OpenAI API key). You can still access the [local web workspace](http://127.0.0.1:4319/?view=library) in a browser. To stop the app and its managed workspace, right-click the tray icon and choose **Quit Repro**.

### Interrupted recordings

When Repro closes unexpectedly, reopen it and choose **Review interrupted clip**. An interrupted take is kept private even when automatic sending was enabled. Play the available video, check your markers, then choose **Save draft**, **Keep on PC** or **Discard**. If a file does not play, open **Saved on PC** to inspect what reached disk. A different workspace cannot claim the clip.

### Updates and local data

Starting with 0.1.4, installed copies check for updates 30 seconds after launch and every six hours while idle. Repro downloads newer signed installers and applies them on normal quit. Users of 0.1.3 and the portable ZIP can [download the installer](https://designxdevelop.com/repro/).

For releases, publish the signed workflow's versioned EXE and ZIP first. Verify their SHA-256 checksums and public download routes before publishing the matching `latest.yml` to the root of the release bucket. Never cache the feed as immutable.

Local state lives in `%LOCALAPPDATA%\Repro\`:
- `Workspace\` — SQLite database, recordings, settings, and optional Whisper model
- `Recordings\` — local outbox takes pending upload (`Recording.mp4` / `Recording.webm` + `info.json`)
- `.env` — optional environment overrides (see [.env.example](../.env.example))

---

## Code Signing Setup (Microsoft Azure Artifact Signing)

GitHub Actions (`.github/workflows/windows.yml`) builds, tests, and packages the Windows installer (`Repro-Setup-*-x64.exe`) and portable zip (`Repro-*-Windows-x64.zip`). When configured, it signs the executables using **Azure Artifact Signing** (formerly Trusted Signing, $9.99/month Basic tier) so Windows SmartScreen trusts the download without warnings.

### 1. Create the Artifact Signing account in Azure Portal

1. Sign in to [portal.azure.com](https://portal.azure.com) and search for **Artifact Signing Accounts** (or **Trusted Signing Accounts**).
2. Click **Create**:
   - **Subscription:** your Design X Develop LLC subscription
   - **Resource group:** create e.g. `rg-dxd-signing`
   - **Account name:** e.g. `dxd-signing` (must be globally unique)
   - **Region:** e.g. `East US` (endpoint `https://eus.codesigning.azure.net/`) or `West US 2` (`https://wus2.codesigning.azure.net/`)
   - **Pricing tier:** **Basic** ($9.99/month, 5,000 signatures included)

### 2. Complete Organization Identity Validation

1. Inside the new signing account, open **Identity validations** → **New identity validation** → **Organization**.
2. Enter your exact legal business details for **Design X Develop LLC** (matching IRS/state business records) and upload the requested verification documents if prompted.
3. Wait for status to become **Completed**.

### 3. Create a Public Trust Certificate Profile

1. Go to **Certificate profiles** → **Create**.
2. **Profile name:** e.g. `repro-public`
3. **Profile type:** **Public Trust** (required for SmartScreen).
4. **Verified CN / Identity validation:** select the completed Design X Develop LLC validation.

### 4. Grant GitHub Actions OIDC Access (Zero Stored Keys)

1. In **Microsoft Entra ID** → **App registrations** → **New registration** (e.g. `github-dxd-repro-signing`, single tenant).
2. Note the **Application (client) ID** and **Directory (tenant) ID**.
3. Open **Certificates & secrets** → **Federated credentials** → **Add credential**:
   - **Scenario:** *GitHub Actions deploying Azure resources*
   - **Organization:** `designxdevelop`
   - **Repository:** `dxd-repro`
   - **Entity type:** **Environment** (`windows-release`). Keep any existing branch credential until the new environment has been tested.
4. Return to the **Artifact Signing Account** → **Access control (IAM)** → **Add role assignment**:
   - Assign **Artifact Signing Certificate Profile Signer** to `github-dxd-repro-signing`.

### 5. Add GitHub Secrets & Variables

In `designxdevelop/dxd-repro` → **Settings → Secrets and variables → Actions**:

**Repository Secrets:**
- `AZURE_CLIENT_ID` — Application (client) ID
- `AZURE_TENANT_ID` — Directory (tenant) ID
- `AZURE_SUBSCRIPTION_ID` — Azure Subscription ID

**Repository Variables:**
- `AZURE_SIGNING_ENDPOINT` — e.g. `https://eus.codesigning.azure.net/`
- `AZURE_SIGNING_ACCOUNT` — your Artifact Signing Account name (e.g. `dxd-signing`)
- `AZURE_SIGNING_PROFILE` — your Public Trust Certificate Profile name (e.g. `repro-public`)

Pushes to `main` run tests. Use **Windows Build & Sign** manually for a signed artifact, or follow the [release guide](releasing.md) to publish all platforms.
