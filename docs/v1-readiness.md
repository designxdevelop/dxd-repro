# What makes Repro ready for everyday use?

Repro 1.3 adds five workflows to the local workspace. You can check your setup, recover an interrupted recording, control what you share, follow a handoff and verify the fix. Linux remains a separate preview.

## Try the full workflow

1. Open **Settings → Setup check → Run checks**. Repro decodes and edits part of a bundled sample, checks the selected checkout and asks the Codex CLI for its sign-in status. Browser screen and microphone checks are separate, explicit actions. The check creates no report and starts no agent.
2. Set **On stop → Save draft** and record a short issue with a marker. You can also save the included cart example. With a fresh recording, **Save draft** during countdown or review overrides a planned handoff just once. A previously submitted upload keeps its original destination.
3. Open **Trim and redact**. Keep one interval, add a timed mask or mute, then **Create private copy**. Replay the new draft, check **Preview handoff** and inspect the copied text. Add safe annotations and send that copy.
4. Watch the **Attempt** row. A queued MCP report awaits a client. An explicit update can claim it. Click the row to open owner-only history. Rerunning or requeuing creates a new receipt and preserves the earlier result.
5. Record the same steps after the change. Select **Verify a fix**, choose the new private draft or upload a follow-up, and align the two players. Save a note, verify and resolve, or reopen. Only a separate **Run again** or **Requeue** starts another handoff.

## What the automated tests cover

| Workflow | Evidence |
| --- | --- |
| Recovery | [Browser recovery](../e2e/recovery.spec.ts) covers interrupted review and capture, unavailable storage and retained downloads. [Desktop recovery](../windows/tests/recovery.test.ts) checks interrupted files and retry behavior. [Recovery instructions](../README.md#recover-a-recording) explain the differences on Mac. |
| Privacy | [Renderer tests](../tests/redaction-media.test.ts) decode masked frames and muted samples, including timestamp gaps. [Workspace tests](../tests/review.test.ts) compare handoff images to preview frames, check the actual MP4 served to MCP and confirm that cloud speech waits for consent. |
| Setup | [Server checks](../tests/diagnostics.test.ts) and [browser checks](../e2e/diagnostics.spec.ts) exercise missing tools, blocked permissions, signed-out Codex and a browser-only path when conversion is unavailable. |
| Delivery | [Receipt tests](../tests/receipts.test.ts) and [review flows](../e2e/v1.spec.ts) simulate a lost response, retries, restarts and intentional reruns. Earlier replies and diffs survive the rerun. |
| Verification | [Verification tests](../tests/verification.test.ts) cover stale reports, missing or moved follow-ups, owner-only comparisons, separate MCP access, restart and reopening without a new agent run. |

Run `npm run verify` for TypeScript, the web build, server tests and Chromium. For the second browser engine, install WebKit with `npx playwright install webkit` and run `npm run test:webkit` after building. Tests use temporary workspaces and simulated capture or agent inputs. [Linux checks](linux.md#build-and-test) include virtual desktop scenarios.

## Boundaries worth knowing

- Recovery reaches the last successful write. Buffered frames, a file without an initial keyframe or cleared browser storage may be unrecoverable. An accepted upload keeps its server state.
- A private draft is accessible to the workspace owner. A hosted workspace receives the original before editing. Use a local workspace for sensitive material. Editing creates a new file and leaves previous access, downloads and agent inputs unchanged.
- Each edit keeps one interval with up to 12 fixed-position timed masks and 16 audio mutes. Masks do not track movement. Edited output uses 30 fps and adds about 50 ms of silence around mute boundaries. Fully muted clips have no audio track. Only retained marker times and pin positions carry over. Review the rendered copy with sound.
- Local Whisper can process drafts. With the optional OpenAI fallback enabled, direct handoffs can send audio, while private drafts require confirmation. Astra is a separate per-repository option. Editing after an immediate handoff cannot undo a transfer.
- History starts with the latest available pre-upgrade result. Deleted or previously overwritten attempts cannot be recovered. History stores receipts and results. It does not snapshot the working tree or roll back Git changes. A follow-up is a separate recording and can be detached or removed.

## Hardware and distribution checks

- **Linux** — Test the [archives](linux.md) on a physical Omarchy laptop, another Wayland desktop and X11. Include denied sharing, multiple displays, hardware microphone selection, suspend, update and recovery of an unsent take. A virtual Sway session cannot certify Hyprland.
- **Mac and Windows** — Force-quit during narrated screen and USB capture on hardware. Check low disk space, long recordings, incomplete files and intentional discard. Verify the signed installers independently.
- **Web and hosted** — Repeat recovery on supported devices with real storage pressure and a hosted workspace going offline. Check large recordings and slow connections. Test a real signed-in agent only with a disposable repository and permission to send the evidence.
- **Distribution** — Verify package signatures, checksums and rollback on clean machines. Keep the Linux preview separate from public downloads until those checks and release ownership are complete.

The [Blood experiment](../experiments/blood/README.md) remains optional. The production speech path stays in TypeScript pending a material end-to-end improvement.
