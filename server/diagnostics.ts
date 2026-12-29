import { constants } from 'node:fs'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { RequestHandler } from 'express'
import { z } from 'zod'
import { childEnv, validateRepo } from '../scripts/agent.ts'
import type { SetupChecks } from '../shared/diagnostics.ts'
import type { Repository } from '../shared/types.ts'
import { findExecutable, killProcessTree, spawnCommand } from './exec.ts'
import { getAudio, getFrame, mediaAvailable, renderRedaction, videoMetadata } from './media.ts'
import type { SettingsStore } from './settings.ts'
import { nameSchema, RequestError, type Store } from './store.ts'
import { hasPcmSound } from './transcription.ts'

const input = z.strictObject({ project: nameSchema })

async function sample(dev: boolean, signal: AbortSignal): Promise<SetupChecks['media']> {
  if (!mediaAvailable()) return 'missing'
  // Reuse the same shipped example and media readers as the library and MCP.
  // Never create an upload, invoke transcription or read a user's recording.
  const clip = resolve(dev ? 'public' : 'dist', 'example.mp4')
  try {
    const metadata = await videoMetadata(clip, signal)
    if (!metadata.has_audio || metadata.duration_seconds < 1) return 'failed'
    const frame = await getFrame(clip, 500, signal)
    const audio = await getAudio(clip, 0, 1000, signal)
    if (frame[0] !== 0xff || frame[1] !== 0xd8 || !hasPcmSound(audio.subarray(44))) return 'failed'
  } catch { return 'failed' }

  // A decoder can work even when the installed FFmpeg lacks an encoder or
  // cannot finish a timed edit. Exercise both paths before reporting success.
  let directory: string | undefined
  try {
    directory = await mkdtemp(resolve(tmpdir(), 'repro-check-'))
    const edited = await renderRedaction(clip, directory, {
      startMs: 100, endMs: 900,
      masks: [{ startMs: 100, endMs: 800, x: .25, y: .25, width: .5, height: .5 }],
      mutes: [{ startMs: 200, endMs: 400 }],
    }, signal)
    return edited.hasAudio && edited.durationMs >= 800 ? 'ready' : 'edit-failed'
  } catch { return 'edit-failed' }
  finally {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function checkout(repo?: Repository): Promise<SetupChecks['repository']> {
  if (!repo) return 'none'
  if (!findExecutable('git')) return 'git-missing'
  try {
    await access(repo.repo, constants.R_OK | (repo.apply ? constants.W_OK : 0))
    // A saved path may have been moved or replaced since the original grant.
    if (await validateRepo(repo.repo, false) !== repo.repo) return 'inaccessible'
  } catch { return 'inaccessible' }
  if (!repo.apply) return 'review'
  if (!repo.allowDirty) {
    try { await validateRepo(repo.repo, true) } catch { return 'check-changes' }
  }
  return 'edit'
}

async function signIn(binary: string, signal: AbortSignal): Promise<SetupChecks['codex']> {
  const executable = findExecutable(binary)
  if (!executable) return 'missing'
  // Match the runner's account without passing project credentials or keys.
  // Discard both output streams, including any account or token preview.
  try {
    signal.throwIfAborted()
    const detached = process.platform !== 'win32'
    const child = spawnCommand(executable, ['login', 'status'], { env: childEnv(), stdio: 'ignore', detached })
    return await new Promise<SetupChecks['codex']>(done => {
      const stop = () => { killProcessTree(child, 'SIGKILL', detached); done('unknown') }
      signal.addEventListener('abort', stop, { once: true })
      child.once('error', () => done('unknown'))
      child.once('close', code => {
        signal.removeEventListener('abort', stop)
        done(code === 0 ? 'signed-in' : code === 1 ? 'sign-in-needed' : 'unknown')
      })
    })
  } catch { return 'unknown' }
}

export function setupDiagnostics(
  store: Store, settings: SettingsStore, config: { hosted: boolean; dev?: boolean },
): RequestHandler {
  let checking = false
  return async (req, res) => {
    if (config.hosted) throw new RequestError(403, 'Run setup checks in a local Repro workspace.')
    if (checking) throw new RequestError(409, 'A setup check is already running. Try again shortly.')
    const { project } = input.parse(req.body)
    if (!store.projects().includes(project)) throw new RequestError(400, 'Choose an existing project.')
    const repo = store.repositories().find(item => item.project === project)
    const binary = settings.get().codexBin?.trim() || process.env.REPRO_CODEX_BIN || 'codex'
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    res.once('close', () => controller.abort())
    checking = true
    try {
      const [media, repository, codex] = await Promise.all([
        sample(!!config.dev, signal), checkout(repo), signIn(binary, signal),
      ])
      res.json({ media, repository, codex } satisfies SetupChecks)
    } finally {
      checking = false
    }
  }
}
