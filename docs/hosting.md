# Self-host a private Repro workspace

Repro runs locally by default. This optional setup runs a separate inbox on a server you operate. It does not sync with the library on your Mac. Saving a draft in the remote inbox uploads the original recording to that server. To keep the original on your machine, edit locally and upload only the exported copy.

Use this setup when a tester or agent needs access away from your Mac. A hosted workspace has a single owner password. Anyone who knows it can read and delete recordings, issue keys and pair phones. Use separate instances for unrelated owners. For mobile testing on your local network, use [device pairing](device-api.md) and leave the dashboard on loopback.

## Deploy

1. Use a dedicated, unprivileged service account. Install Node.js 24.2 or later, npm, FFmpeg and FFprobe. Keep the service away from source checkouts containing credentials or production data. Give it a persistent private data directory outside the Repro source and web root.
2. Run `npm ci` and `npm run build` in the checkout. The server uses SQLite and local media files. Run a single server per directory. Avoid serverless storage, replicas sharing a directory and the Vite development server.
3. Set the environment below, supplying `REPRO_PASSWORD` separately through your service's secret store. Use a unique, randomly generated password of at least 16 characters. Do not set an OpenAI key or install a coding worker on this host.
4. Run `npm start` behind an HTTPS reverse proxy. Use an origin with no path or trailing slash. Only expose the proxy to your intended network.
5. Open the HTTPS address, sign in and upload the included [synthetic video](../public/example.mp4) as a draft. Check playback. Create a project-scoped key and verify the agent sees only clips you send to MCP. Revoke the test key when finished.

```dotenv
HOST=127.0.0.1
PORT=4319
REPRO_ORIGIN=https://feedback.example.com
REPRO_DATA_DIR=/var/lib/repro
```

## Proxy requirements

Preserve the original Host, Origin when present, Authorization, cookies and `X-Repro-*` headers. Do not inject Origin into native app requests. Disable response caching on private routes. Exclude request bodies, cookie values, Authorization and `X-Repro-Meta` from logs. Rate limit the login path and bound upload concurrency and disk use at the proxy.

| Route | What must pass through |
| --- | --- |
| `/api` | Owner session and write headers, binary chunks up to 5 MiB, byte-range requests and video playback. |
| `/mcp` | Authenticated Streamable HTTP POST including JSON and event-stream responses. Allow long polls. |
| `/media` | Bearer-authenticated MP4 and sample downloads. |
| `/capture` | Bearer-authenticated phone pairing and streaming uploads up to 1 GiB with an 8,000-character metadata header. Allow up to 30 minutes for an active upload. |

A minimal [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) on the same machine looks like this. Replace the example host before use.

```caddyfile
feedback.example.com {
    reverse_proxy 127.0.0.1:4319
}
```

## Connect a worker

Hosted workspaces support **Save draft** and **Send to MCP**. For automatic execution, run the [queue listener](agent.md#listen-to-the-mcp-queue) on the developer machine with a local Git checkout and a project-scoped token. For interactive review, point the [Codex plugin](plugin.md) or another [MCP client](mcp-tools.md) at the HTTPS endpoint. The hosted dashboard cannot select a local checkout or install a user's plugin.

## Operate

Monitor disk space for uploads, originals, converted files and temporary media. Keep the host and media tools patched. For backups, stop the server, copy the whole private directory to protected storage, then restart. Restore into a new private directory while the service is stopped. A restored database can restore old permissions and credentials. Review connections and paired devices before reopening access. See [security and privacy](../SECURITY.md).
