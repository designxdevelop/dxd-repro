# Send a recording to a coding agent

| Choose | What happens after you stop |
| --- | --- |
| **Run Codex** | Repro starts a private local run in the Git checkout connected to the project. |
| **Send to MCP** | Repro queues a shared report. Open it in the [Codex plugin](plugin.md), use another [MCP client](mcp-tools.md), or run the listener below. Sharing alone does not start a worker. |
| **Save draft** | Only the workspace owner can access the clip. You can choose a destination later. |

## Start Codex on this computer

1. Install the [Codex CLI](https://developers.openai.com/codex/cli/) and sign in with `codex login`. Repro needs Git, FFmpeg and FFprobe. If Repro cannot find `codex` on its PATH, set `REPRO_CODEX_BIN` to the absolute executable path and restart the server.
2. Open the Mac or Windows app, or start the local workspace from the Repro checkout with Node.js 24.2 or newer, `npm ci` and `npm run dev`. The default URL is [127.0.0.1:4319](http://127.0.0.1:4319/). Use one server per data directory.
3. Choose **Connect repo** and select a trusted Git working tree root. The web form accepts a full path or a path starting with `~/`. Leave **Allow local edits** off for read-only investigation, including uncommitted work. Turn it on to let Codex edit the checkout. Turn off **Allow uncommitted changes** if you want to require a clean Git working tree.
4. Check the project and set **On stop → Run Codex**. Record, stop and keep Repro running. The local worker takes one ready video at a time. No plugin, MCP key or separate listener is needed.
5. Read the reply in Repro and review `git status` and `git diff` before marking the report resolved. A cancelled or failed run can leave partial changes. Inspect them before retrying.

A completed local run stays private. Sharing that recording through MCP later gives the client the recording and report. You keep the Codex result in handoff history and any local edits in Git.

### Saved repositories

Use **Add repository** once for each project, or **Add another folder** to save several together. A batch is read-only and starts with **Save draft**. If a folder is invalid or two names conflict, Repro leaves the whole batch unsaved so you can correct it. Switch workspaces to select a different checkout and restore its own delivery choice.

To decide after recording, open a private draft and select **Send to repository**. Check the full checkout path and review or edit access, then choose **Run Codex**. Repro saves the title, notes and markers with the destination in one operation. Sending a draft once leaves the destination workspace’s **On stop** choice unchanged.

The repo path in the desktop window opens repository settings. Editing that path replaces the connection. Existing uploads stay tied to the original checkout ID and cannot run against the replacement. Choose **Run Codex** again and re-pair any phones that previously had automatic access to the old checkout. Disconnecting a folder keeps its recordings and local files.

### Handoff history

Open a recording and click the **Attempt** row. Each deliberate rerun or requeue gets a new receipt. An automatic retry after a lost response reuses the same request ID. If Repro cannot confirm delivery, refresh this history before sending again. Desktop and browser upload retries also check the existing recording ID.

**Queued** means an MCP client with access can retrieve the report. **Claimed** requires an explicit update by a client. Reading the inbox alone leaves the report queued. **Replied** records a response. Only the owner sees the attempt history, including previously saved replies, run output and diffs. Upgrading preserves the latest available run. Older overwritten runs cannot be reconstructed. Deleting a recording also removes its history.

Use [Verify a fix](../README.md#verify-a-fix) to link the relevant moment in a private follow-up. Reopening records the owner's decision without starting work. The follow-up and notes stay outside agent inputs. The recordings remain separate, so you can detach the comparison or remove a clip independently.

### Video and narration

The local runner gives Codex the MP4 path, notes, markers, up to three timestamped JPEGs and available transcript text. It asks Codex to inspect the video using built-in tools when available or local FFmpeg and FFprobe. A path alone does not guarantee that the model watched the video or heard the narration.

For a sensitive recording, save a private draft in a local workspace first. [Create and inspect an edited copy](../README.md#remove-sensitive-content) before starting Codex, sharing with MCP or copying the report. The text preview for **Copy for agent** includes any local file paths and completed Astra review that will appear on the clipboard.

**Cloud speech** is an independent option in **Settings**. Saving a new API key by itself leaves speech disabled on a fresh workspace. With the option enabled, direct handoffs can use OpenAI when local Whisper is unavailable. For a private draft, open **Transcript → Transcribe recording** to authorize that recording's audio. Existing saved speech preferences are retained.

- **Local transcription** uses an installed [Whisper CLI](https://github.com/openai/whisper) and model. In the checkout, run `npm run setup:whisper` to verify or download the base model. Restart Repro. Set `REPRO_WHISPER_BIN` or `REPRO_WHISPER_MODEL` to absolute paths for custom installations. When local transcription is enabled, ordinary Codex runs wait for speech processing to finish or fail. Astra review can start in parallel with transcription. Include essential instructions in notes if speech processing is unavailable.
- **Astra video review** is optional and uses separate OpenAI API billing. Set `REPRO_OPENAI_API_KEY` privately on the local server, restart it, and enable the option when connecting a repository. Repro asks `gpt-6.3-astra` to inspect the clip before Codex starts. It sends marker times, video metadata and requested samples, capped at 64 frames and 90 seconds of audio. The reviewer receives no repository files or full MP4 from this step. Codex receives the resulting report. If review fails, Codex does not start.

On a local Mac the menu bar app and source checkout default to `~/Library/Application Support/Repro/Workspace`. Hosted and other source servers default to `.repro` in the working directory. Set `REPRO_DATA_DIR` to override the data directory. The menu bar app's managed server reads `~/Library/Application Support/Repro/.env`. The checkout's npm server scripts read `.env` in the checkout. Restart the server you actually use after changing its configuration.

## Listen to the MCP queue

Run the optional listener on the computer that holds the target checkout. This also works for an HTTPS workspace hosted elsewhere. Install the dependencies in the Repro checkout and put the signed-in Codex CLI on PATH. The listener reads its own environment, independently of the plugin connection file and server `.env`.

1. In **Codex & MCP → Other MCP clients**, create a key scoped to your project. In a zsh terminal in the Repro checkout, enter it at a hidden prompt.

   ```zsh
   read -rs 'REPRO_TOKEN?Repro key: ' && export REPRO_TOKEN
   ```

2. Set `REPRO_URL` to your MCP endpoint if needed. The default is `http://127.0.0.1:4319/mcp`. Remote URLs require HTTPS and must end in `/mcp`. Replace the project and Git root below. This command checks for one queued report and runs read-only triage if one is available.

   ```sh
   npm run agent -- --project Storefront --repo "$HOME/code/storefront"
   ```

3. For ongoing processing, use `--watch`. It takes existing and new reports in order of sharing, oldest first. Press Ctrl+C to stop.

   ```sh
   npm run agent -- --project Storefront --repo "$HOME/code/storefront" --watch
   ```

4. Review the reply in Repro. The listener leaves the report **In progress** for verification. Choose **Mark resolved** or **Requeue**. Run `unset REPRO_TOKEN` when finished.

Add `--apply` to allow edits in a clean checkout. Watch mode stops for review when a run leaves changes. Use `--model` with a model ID that supports image inputs, or let the CLI choose. Run `npm run agent -- --help` for the argument list.

The listener checks the report's project, status and version, claims it, and fetches notes, markers, sampled JPEGs and a bounded transcript. For a recording with audio and no usable transcript, it can fetch up to 30 seconds of WAV audio near the first marker for local tools. It does not download the full video. It removes temporary media after the run. If a claim or reply conflicts, refresh the report before acting. A failed or interrupted claim can remain in progress.

## Permissions

Both automated paths use [non-interactive Codex](https://developers.openai.com/codex/noninteractive/) with a 20-minute limit per Codex process. Repro leaves its credentials out of the child environment, asks the CLI to ignore user configuration, disables apps, hooks, subagents and web search, and requests empty MCP and plugin settings. Edit mode requests a workspace-write sandbox with command network access off. The prompt prohibits commits, pushes and deployments. CLI sign-in, managed policies, repository instructions and local file permissions still apply.

Recording content and code may reach your model provider and incur charges. Use a trusted, dedicated checkout. Review the final reply and any changes before accepting them.
