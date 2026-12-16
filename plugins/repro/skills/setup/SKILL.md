---
name: setup
description: Connect the local Repro plugin to a workspace, or troubleshoot missing credentials and unavailable tools.
---

1. Check access with `list_feedback` using `{"limit":1}`. If it succeeds, say that the plugin is connected. Use `open_repro` when the user wants to browse the inbox.
2. If the workspace is unreachable, have the user open Repro for Mac or start the original checkout with `npm run dev`. For hosted workspaces, check the HTTPS endpoint. Never ask for a key in chat, print secrets or inspect the connection file.
3. For missing or revoked credentials, direct the user to **Codex & MCP → Codex plugin** in the local workspace that installed Repro. Select the project and choose **Install in Codex** or **Replace connection**. The Mac app includes Node.js. Checkout installs need Node.js 24.2+ on the Codex host’s PATH.
4. For manual setup, create a project-scoped key and use the original installer on the Codex host. In a checkout, run `npm run plugin:install` or `npm run plugin:install -- --replace` for a saved key. For a Mac app install, run `"/Applications/Repro.app/Contents/Helpers/node" "/Applications/Repro.app/Contents/Resources/Workspace/scripts/install-plugin.mjs"` using the actual app location, appending `--replace` for a saved key. Set `REPRO_URL` to the full endpoint ending in `/mcp` when either the new or previous URL is custom. The user pastes the key only at the hidden terminal prompt.
5. After installation or updates, start a new Codex session in the target repository. Verify access before claiming or changing any feedback.
