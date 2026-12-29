import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { bundleWorkspace } from './bundle-workspace.mjs'

const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version.')
const name = `Repro-${version}-Web`
const releases = join(root, 'artifacts/releases')
await mkdir(releases, { recursive: true })
const staging = await mkdtemp(join(releases, '.web-'))
const workspace = join(staging, name)
const archive = name + '.zip'

try {
  await bundleWorkspace(workspace, join(workspace, 'Licenses'))
  await writeFile(join(workspace, 'README.md'), `# Repro ${version} for macOS and Linux

Record your screen with optional narration. Save a private draft, share it with a coding agent through MCP, or start Codex in a chosen Git checkout.

## Start locally

1. Install Node.js 24.2 or later and make sure \`ffmpeg\` and \`ffprobe\` are on your PATH. No npm install or build is needed.
2. Open a terminal in this unzipped folder and run \`node server/index.mjs\`.
3. Open [Repro](http://127.0.0.1:4319/) in a browser that supports screen sharing. Keep the terminal open during recording and processing. Press Ctrl+C to stop.

On macOS, Repro shares the Mac app’s workspace at \`~/Library/Application Support/Repro/Workspace\`. If the Mac app already started Repro, open its workspace instead of starting a second server. On Linux the default is \`.repro\` in this folder. Back up your data before removing or upgrading the folder.

## Try a private recording

1. Open **Settings → Setup check** to test the sample without starting an agent.
2. Choose **Save draft**, record a short clip, then use **Trim and redact**. This creates a separate copy. The original remains in the workspace.
3. Open **Preview handoff** on the edited copy. Check the picture, audio, annotations and destination before sending it.
4. Open the **Attempt** row to review the handoff. Choose **Verify a fix** to compare another private draft.

## Optional setup

- For a separate private storage location, copy \`.env.example\` to \`.env\`, set \`REPRO_DATA_DIR\` to an absolute directory outside this bundle and run \`node --env-file=.env server/index.mjs\`. Keep settings and recordings private. Leave the server on loopback.
- Install Git and a signed-in Codex CLI for direct runs. Open the project menu and choose **Add repository**. Use **Add another folder** to save multiple workspaces. Choose a workspace before recording, or save a draft and use **Send to repository** later.
- To use the inbox in Codex, install the plugin from the local workspace. For manual installation, run \`node scripts/install-plugin.mjs\` and enter a Repro connection key at the hidden prompt. Other MCP clients can use \`http://127.0.0.1:4319/mcp\` with a project connection key as their bearer token.

See \`Licenses/\` for Repro and third-party notices.
`)
  // Generate a local-only template. Never read the build machine's .env or inject its credentials.
  await writeFile(join(workspace, '.env.example'), `# Copy to .env and uncomment only the entries you want to change.
# HOST=127.0.0.1
# PORT=4319
# REPRO_DATA_DIR=/absolute/path/to/private/repro-data
# REPRO_PASSWORD=
# REPRO_CODEX_BIN=/absolute/path/to/codex
# REPRO_WHISPER_BIN=/absolute/path/to/whisper
# REPRO_WHISPER_MODEL=/absolute/path/to/base.pt
`)

  // Stable timestamps and ordering keep the archive checksum independent of the build time.
  const files = []
  for (const entry of await readdir(workspace, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    if (!entry.isFile()) throw new Error('Unexpected link or device in web bundle.')
    const file = join(entry.parentPath, entry.name)
    await utimes(file, 946684800, 946684800)
    files.push(file.slice(staging.length + 1))
  }
  execFileSync('zip', ['-q', '-X', archive, ...files.sort()], {
    cwd: staging, env: { PATH: process.env.PATH, TZ: 'UTC' },
  })
  const result = join(staging, archive)
  const hash = createHash('sha256').update(await readFile(result)).digest('hex')
  await rename(result, join(releases, archive))
  console.log(`${hash}  ${join(releases, archive)}`)
} finally {
  await rm(staging, { force: true, recursive: true })
}
