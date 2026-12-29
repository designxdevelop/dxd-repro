# Contributing to Repro

Start from the [setup guide](README.md#build-from-source). Keep changes focused on one workflow and include a test that would have failed before the fix. Include the platform and version when reporting a bug. Use the [synthetic cart clip](docs/sample.md) for demonstrations. See [private reporting](SECURITY.md) for security issues.

## Web, media, agents and MCP

Use Node.js 24.2 or later, Git, FFmpeg, FFprobe, OpenSSL and Chrome. From the repository root run the following.

```sh
npm ci
npm run verify
```

This builds the TypeScript and Vite projects, runs the Node test suite and drives Playwright's Chromium through Bloodwright. Install the browser once with `npx playwright install chromium`. Set `REPRO_TEST_CHROMIUM=chrome` to use an installed Chrome. For a focused check use `npm test` or `npm run test:e2e` after a build.

For a second browser engine, run `npx playwright install webkit` once and `npm run test:webkit` after building. This subset covers setup, interrupted uploads and capture, private editing, preview, retry history and fix verification. Browser capture tests use generated streams in disposable workspaces.

The tests use temporary workspaces and synthetic recordings. CLI tests that require a local `codex` installation skip when it is missing. They use disposable profiles, a local simulated model endpoint or stand-ins. Do not point tests at someone's normal Codex profile, repository, media folder or paid service.

## Native targets

| Target | Run from the repository root |
| --- | --- |
| [Mac](docs/mac.md) | `npm run mac:test`, then `npm run mac:build` and `npm run mac:smoke`. The smoke test starts the bundled workspace and delivers a clip to a stand-in agent in a temporary checkout. |
| Mac plugin and speech | With the Codex CLI, Whisper CLI and `npm run setup:whisper` installed, run `npm run mac:integration` after packaging. This checks a real transcription, isolated plugin registration, private drafts, media retrieval and revocation. |
| [Linux](docs/linux.md) | Install the shared desktop dependencies with `npm --prefix windows ci --ignore-scripts`, then run `npm --prefix windows run check`, `npm --prefix windows test`, `node --test linux/*.test.mjs`, `npm run linux:build` and `npm run linux:smoke`. |
| [iPhone](ios/README.md) | `swift test --package-path ios` and `node ios/Tests/Integration/transport.mjs`. Build the Repro scheme in Xcode. A signed phone is needed for cross-app capture. |
| [Android](android/README.md) | `cd android`, then `./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug` with the documented JDK and SDK. |

## Recording changes

1. Start with a synthetic example and a temporary project. Check that **Save draft** stays out of MCP. Mark two distinct times and verify seeking and audio sync.
2. Test denied permissions and cancellation. Stop twice and retry a lost acknowledgement. Check that the workspace has one finished clip and at most one job.
3. For [USB](docs/usb.md), test with the relevant hardware. Check one short narrated take, then an interruption. Confirm that no partial recording goes to an agent. For a simulator select only its window in the system picker.
4. For paired apps, test a revoked grant and a change of destination. Check that the original recording remains recoverable and a new permission is required.
5. Check keyboard operation, small windows, light and dark system settings as applicable, and reduced motion. Screenshots should contain only test data.

## Optional language experiment

[The Blood prototype](experiments/blood/README.md) compares a standalone WebAssembly scan with the production TypeScript microphone check. It does not participate in the app or release build.

## Source layout

The browser and local server live in `web/` and `server/`. Public types are in `shared/types.ts`. The interactive MCP inbox is `server/inbox.html`. The plugin ships independently from `plugins/repro/` and uses only built-in Node modules at runtime. Its marketplace manifest lives in `.agents/plugins/`. Apple targets share `shared/Apple/`. Preserve dotfiles, the Gradle wrapper and the shared Apple sources when packaging.

Contributions to Repro are covered by its [MIT license](LICENSE). Keep third-party licenses and sample credits intact.
