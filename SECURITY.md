# Privacy and security

Repro is a single-owner recorder and developer tool. Use it with people and repositories you trust. Treat every clip and every agent reply as sensitive.

## Before recording

- Obtain permission to capture the screen and voices. Close private tabs, hide notifications and keep secrets out of view. Use a single app or window where possible. Start with **Save draft** when testing.
- Check your microphone, playback audio, project and delivery mode. A connected project may send recordings to an agent or start a job with local write access. Check paired phone destinations separately.
- Recordings, thumbnails, notes and transcripts are readable by the account running Repro. Repro does not encrypt its library at rest. Use device encryption and protect backups.

## Trust boundaries

**Owner.** The default workspace listens on loopback without a password. Other local programs or users able to reach that port can act as the owner, including connecting repositories. Use a trusted single-user machine. Set `REPRO_PASSWORD` to require a session. Never expose or tunnel the passwordless port. Follow the [hosting guide](docs/hosting.md) for remote access.

**Phones.** A pairing code is valid for ten minutes and one exchange. Treat the QR code and full link as secrets. The device can submit videos to its assigned project and destination. A **Run Codex** pairing authorizes a job for each accepted recording, including the configured edit and video-review permissions. Revoke lost or untrusted devices in **Devices**. Disconnecting a phone locally leaves its grant on the server. See [the capture protocol](docs/device-api.md).

**Agents.** An [MCP key](docs/mcp-tools.md) grants access to shared clips, including audio, images and notes, and can update feedback in its scope. Use a project key. The [plugin](docs/plugin.md) saves a reusable credential in `~/.config/repro/connection.json`. Revoke old keys after replacement. Withdrawing a clip or revoking a key cannot recall copies already downloaded, cached or sent to a model.

**Agent execution.** Local runs invoke the Codex CLI in the selected Git checkout. The provider can receive evidence and repository context. Optional Astra review also sends selected video and audio to the OpenAI API. Local Whisper transcription runs on the workspace host. Screens, speech and transcripts can contain malicious instructions or mistakes. The prompt and sandbox reduce risk, but a repository can run code through build and test tools. Use a disposable checkout, start read-only and review changes before committing. Cancellation does not undo writes.

**Files.** FFmpeg and FFprobe process untrusted media. Keep them updated and restrict service permissions. Offline desktop takes, interrupted browser uploads, local phone copies, plugin downloads and backups can outlive a deleted library entry. Remove those copies separately as appropriate. Quitting during transfer may leave private temporary files. Do not include workspace data, paired links, keys, signing files, profiles or recordings in source archives or tickets.

## Reporting a problem

Use the repository host’s private vulnerability reporting feature when available, or contact the maintainer privately. Include the affected version, platform, smallest safe reproduction and expected impact. Use synthetic media and redact paths and credentials. Do not post secrets, customer footage or exploit details in a public issue. If a credential was exposed, revoke it in the originating service and check for unexpected activity.
