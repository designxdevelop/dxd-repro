# Repro for Codex

Open Repro from the sidebar, beside a conversation, or in chat. You can inspect a shared recording, ask for a fix in the open repository, then send the result back to Repro. To launch Codex automatically when recording stops, use [local runs or the queue listener](agent.md).

## Install from Repro

Use a local Repro workspace and a Codex CLI with plugin support. The desktop apps include Node.js. On Linux, run [the per-user installer](linux.md) so the cached plugin can find its runtime. When you install from a checkout, make Node.js 24.2 or newer available on the Codex host's PATH.

1. Open **Codex & MCP → Codex plugin** in Repro. On a local first install, select the project under **Project access** and choose **Install in Codex**.
2. Choose **Use MCP on stop** to queue future recordings from the web recorder, or select **Send to MCP** on an individual draft.
3. In a compatible host, select **Repro** in the sidebar or open a Repro tab beside a conversation. You can also start a new Codex conversation in the matching repository and ask **“Open my Repro inbox.”**

The installer creates a project-scoped connection, verifies it against the running server and saves it privately on this computer. It registers a local marketplace named `repro-local` and installs `repro@repro-local` in your Codex profile. A failed in-app installation revokes the newly created key.

**Saved Codex connection** means a file exists. If the key was revoked or you want another project, open **Codex & MCP → Codex plugin** in the original workspace, select the project and choose **Replace connection**. Confirm the destination, then start a new Codex conversation. Replacement leaves the previous key active until you revoke it under **Connection keys**. The local installer refuses to replace a connection for another endpoint, an unrecognized file or a symlink.

## Install from a checkout

Use this path for hosted workspaces or a Codex host on a different computer.

1. In the Repro checkout on the Codex host, run `npm ci`. If you need a local server, run `npm run dev` and leave it running. The default workspace is [127.0.0.1:4319](http://127.0.0.1:4319/).
2. In **Codex & MCP → Codex plugin**, choose **Set up manually** if shown. Select a project, choose **Create connection key** and copy the key when shown.
3. In a terminal in the Repro checkout, run `npm run plugin:install`. For a hosted workspace, replace the example hostname in the following command.

   ```sh
   REPRO_URL=https://repro.example.com/mcp npm run plugin:install
   ```

4. Paste the key at the hidden terminal prompt. Keep it out of chat, shell history, screenshots and source control. Start a fresh Codex session and ask to open your inbox.

The terminal installer verifies access before registering the marketplace and saving the key. It uses the [OpenAI plugin format](https://developers.openai.com/plugins/build/plugins). Keep the original installation source available for refreshes. If `repro-local` already points at another checkout or app bundle, the installer stops. Check `codex plugin marketplace list` before changing that registration.

If you installed from the Mac app's managed workspace, use **Replace connection** in Repro or run the installer in that same app bundle. Set `app` to the location of your copy. The following command refreshes the plugin with the saved key.

```sh
app="/Applications/Repro.app"
"$app/Contents/Helpers/node" "$app/Contents/Resources/Workspace/scripts/install-plugin.mjs"
```

To change the endpoint or key from the terminal, set the destination explicitly and pass `--replace`. This example reconnects to the default local workspace.

```sh
REPRO_URL=http://127.0.0.1:4319/mcp "$app/Contents/Helpers/node" "$app/Contents/Resources/Workspace/scripts/install-plugin.mjs" --replace
```

## Sidebar and conversation tabs

Since 0.1.1, Repro advertises [OpenAI sidebar and conversation entrypoints](https://developers.openai.com/plugins/build/extensions) on the same `open_repro` tool used in chat. Hosts decide which surfaces to show. Both the local plugin and the direct HTTP server accept `{}` to open the inbox. The [entrypoint specification](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints) describes how the host opens the fullscreen app and thread tabs.

The local plugin includes the interface, icon and tool descriptions. It can display setup instructions before you connect, and it works with an existing Repro 0.1.0 workspace. No recordings are bundled or cached for offline browsing. If Repro is offline, start the workspace and select **Try again**. Direct HTTP clients need a running, authenticated server with the updated entrypoints.

### Record screen

Choose **Record screen** in the inbox. With the local plugin on macOS, the button opens Repro for Mac even before you connect the inbox. Review the project, microphone and destination in Repro, then choose the screen or window to share. Opening the inbox or asking Codex to open it never starts capture.

The Mac plugin marks `start_screen_recording` as [visible only to the app](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx#L383-L389). It accepts no arguments and opens only `repro://record/screen` in Repro for Mac. If the app cannot open, choose **Use web recorder** in a connected inbox. Direct HTTP connections and other operating systems open the workspace’s web recorder. Sign in there if prompted, then start recording in the browser. The plugin never sends the MCP key to the browser.

## Work with a recording

- Ask **“Open my Repro inbox.”** The `open_repro` tool serves an interactive inbox on hosts that render MCP Apps. Other clients can use `list_feedback` for a text list.
- Ask **“Review the latest Storefront recording. Leave it queued.”** Reading reports leaves their status unchanged. The inbox can play MP4s up to 32 MiB. For larger files, inspect the timeline or open the recording in Repro.
- Ask **“Fix the next queued Storefront report here, test it and reply in Repro.”** The review skill directs Codex to check the repository, claim the report, verify the fix and report the outcome. Blocked work stays in progress. In the inbox, **Fix in this repo** sends a request to chat. If the host cannot send it, paste the displayed request into the conversation.

The plugin adds `get_video` to the [HTTP feedback tools](mcp-tools.md). It takes a shared recording ID and downloads a private MP4 on the Codex host. It constructs the media path on the configured Repro origin and rejects redirects. A compatible video tool can inspect the returned local path. Direct video inspection may upload the file to a provider. If that is inappropriate, request individual frames and audio excerpts instead. The active model still receives those tool results.

The bridge allows four temporary clips per process, up to 1 GiB each. Cleanup runs after 30 minutes or on normal process exit. A crash or forced termination can leave private `repro-video-*` directories under the OS temporary folder. Revoking a key prevents new access. Downloaded copies can remain.

## Maintain the connection

| Task | Action |
| --- | --- |
| Refresh from the same checkout | Run `npm run plugin:install` again. It checks the saved pair. Start a fresh Codex session. |
| Change project, host or key | Create a new scoped key. Run `npm run plugin:install -- --replace`, then revoke the old key when appropriate. Set `REPRO_URL` explicitly if the new or saved endpoint is custom. |
| Troubleshoot | Check that Repro is reachable and `codex` is on PATH. Keep the original Mac app in place or make `node` available on the Codex host’s PATH. Run `npm run plugin:install -- --help` from a checkout for installer options. |
| Disconnect | Revoke the key under **Codex & MCP** and run `codex plugin remove repro@repro-local`. The saved connection file and marketplace registration remain. Remove the saved file if you no longer need it. |

The default endpoint is `http://127.0.0.1:4319/mcp`. The path must be `/mcp`, without credentials, query or fragment. Use HTTPS except for HTTP on `127.0.0.1`, `localhost` or `[::1]`.

The installer stores one `url` and `token` pair in `~/.config/repro/connection.json` (mode `0600`) under a private directory (mode `0700`). The Mac app also saves `macNode`, the absolute path to its bundled Node.js executable. The Mac plugin checks this private file when Codex launches it and falls back to `node` on PATH if the runtime is missing.

For unattended setup, supply `REPRO_TOKEN` in the installer environment and set `REPRO_URL` explicitly for custom endpoints. At runtime an environment token overrides the saved pair and defaults to the loopback URL. A runtime URL alone cannot redirect a saved key.
