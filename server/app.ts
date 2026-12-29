import { pinLabel } from '../shared/types.ts'
import express, { type ErrorRequestHandler, type Express, type Response } from 'express'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { agentActive, CHUNK_SIZE, MAX_BYTES, type Workspace } from '../shared/types.ts'
import { Agents } from './agents.ts'
import { Devices } from './devices.ts'
import { setupDiagnostics } from './diagnostics.ts'
import { protectOrigin, protectOwner, unauthorized, type Config } from './access.ts'
import { createMcpServer, previewTimes } from './mcp.ts'
import { findExecutable, getAudio, getFrame } from './media.ts'
import { PluginInstaller } from './plugin.ts'
import { completeSchema, markersWithin, Recordings } from './recordings.ts'
import { mountReview, reopenIssue } from './review.ts'
import { preferencesPatchSchema, SettingsStore } from './settings.ts'
import { identifier, isShared, metadataSchema, nameSchema, RequestError, reserveWorkspace, Store } from './store.ts'
import { downloadWhisperModel, whisperCliAvailable } from './transcription.ts'

function sendMedia(res: Response, file: string) {
  res.sendFile(file, { dotfiles: 'allow', cacheControl: false, lastModified: false })
}

function retainedSource(store: Store, id: string) {
  const file = join(store.directory(id), 'source')
  try {
    const info = lstatSync(file)
    if (info.isFile() && info.size > 0) return file
  } catch { /* A missing source must not prevent opening the library. */ }
}

// Processing failed, so the upload may not even be video. Never use its title as a filename.
function originalName(header: Buffer) {
  if (header.toString('hex', 0, 4) === '1a45dfa3' && header.includes('webm')) return 'original.webm'
  if (header.toString('latin1', 4, 8) === 'ftyp') {
    const brand = header.toString('latin1', 8, 12)
    if (brand === 'qt  ') return 'original.mov'
    if (/^(isom|iso\d|mp4[12]|avc1|M4V |dash)$/.test(brand)) return 'original.mp4'
  }
  return 'original.bin'
}

function mountAgents(app: Express, store: Store) {
  app.use(['/media', '/mcp'], (req, res, next) => {
    const auth = req.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1]
    const keyId = auth && store.authenticate(auth)
    if (!keyId) return unauthorized(res)
    res.locals.keyId = keyId
    next()
  })

  app.get('/media/:id', (req, res) => {
    const item = store.feedback(res.locals.keyId, req.params.id)
    if (!item) throw new RequestError(404, 'Feedback not found.')
    sendMedia(res, store.video(item.id))
  })

  // Keep decoding bounded even if an agent issues many concurrent requests.
  let extracting = 0
  async function extract(keyId: string, id: string, work: () => Promise<Buffer>) {
    if (!store.feedback(keyId, id) || extracting >= 4) throw new Error('Media unavailable')
    extracting++
    try { return await work() } finally { extracting-- }
  }

  app.post('/mcp', async (req, res) => {
    const keyId: string = res.locals.keyId
    const server = createMcpServer({
      list: () => store.shared(keyId),
      get: id => store.feedback(keyId, id),
      frame: (id, atMs, signal) => extract(keyId, id, () => getFrame(store.video(id), atMs, signal)),
      audio: (id, atMs, durationMs, signal) => extract(keyId, id, () => getAudio(store.video(id), atMs, durationMs, signal)),
      update: (...args) => store.updateFeedback(keyId, ...args),
      videoUrl: id => res.locals.origin + '/media/' + id,
      async videoChunk(id, offset) {
        if (!store.feedback(keyId, id)) throw new Error('Media unavailable')
        const file = await open(store.video(id), 'r')
        try {
          const { size: total } = await file.stat()
          if (offset >= total) throw new Error('Invalid offset')
          const buffer = Buffer.alloc(Math.min(512 * 1024, total - offset))
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
          return { bytes: buffer.subarray(0, bytesRead), total }
        } finally { await file.close() }
      },
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => { void server.close().catch(() => undefined) })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  })
  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST.' } })
  })
  app.use(['/media', '/mcp'], (_req, res) => { res.status(404).end() })
}

const editSchema = z.strictObject({
  metadata: metadataSchema.optional(),
  action: z.enum(['share', 'withdraw', 'resolve', 'reopen', 'unresolve']).optional(),
  requestId: identifier.optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
})

export function createApp(config: Config) {
  const release = reserveWorkspace(config.dataDir)
  try {
    return openWorkspace(config, release)
  } catch (error) {
    release()
    throw error
  }
}

function formatMs(ms: number) {
  const sec = Math.floor(Math.max(0, ms) / 1000)
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0')
}

function openWorkspace(config: Config, release: () => void) {
  const app = express()
  const store = new Store(config.dataDir)
  const settings = new SettingsStore(config.dataDir)
  const hosted = !!config.publicOrigin
  const agents = new Agents(store, hosted, undefined, undefined, undefined, settings)
  const plugin = new PluginInstaller(
    store,
    hosted,
    () => !hosted && (Boolean(findExecutable('codex')) || agents.availability === 'ready'),
  )
  const jobs = new Recordings(store, agents, settings, hosted)
  const devices = new Devices(store, jobs, agents, config.publicOrigin)
  // Browsers never reveal a folder's real path, so the local server shows the native picker.
  const canPickFolder = !config.publicOrigin && (process.platform === 'darwin' || process.platform === 'win32')

  protectOrigin(app, config)
  devices.mount(app)
  app.use(['/api', '/mcp'], express.json({ limit: '384kb', inflate: false }))
  mountAgents(app, store)
  protectOwner(app, config)

  app.use('/api', (req, _res, next) => {
    // A desktop retry must never silently deliver to a different workspace on the same port.
    const expected = req.get('X-Repro-Workspace')
    if (expected && expected !== store.workspaceId) throw new RequestError(409, 'The Repro workspace changed. Reopen the original workspace.')
    next()
  })
  app.post('/api/diagnostics', setupDiagnostics(store, settings, { hosted, dev: config.dev }))
  mountReview(app, store, jobs)
  app.get('/api/workspace', (_req, res) => {
    const recordings = store.list().map(item => {
      if (item.status === 'failed') return { ...item, originalAvailable: !!retainedSource(store, item.id) }
      if (!agentActive(item)) return item
      const log = agents.liveLog(item.id)
      return log && item.run ? { ...item, run: { ...item.run, log } } : item
    })
    const workspace: Workspace = {
      authenticated: true, requiresPassword: !!config.password, workspaceId: store.workspaceId,
      transcription: jobs.transcription, transcriptionInfo: jobs.transcriptionInfo, media: jobs.media,
      projects: store.projects(), recordings, connections: store.connections(),
      repositories: config.publicOrigin ? [] : store.repositories(), localAgent: agents.availability,
      folderPicker: canPickFolder,
      astra: agents.astra, plugin: plugin.state,
      settings: config.publicOrigin
        ? { openaiKeySource: null, openAiTranscription: false, codexBin: '' }
        : settings.view(process.env.REPRO_OPENAI_API_KEY),
      preferences: settings.preferences(store.workspaceId),
      devices: devices.list(),
    }
    res.json(workspace)
  })

  app.patch('/api/settings', (req, res) => {
    if (config.publicOrigin) throw new RequestError(403, 'Settings can only be changed on a local Repro workspace.')
    settings.updateSettings(req.body)
    agents.refreshConfig()
    jobs.refreshCapabilities()
    res.json({
      settings: settings.view(process.env.REPRO_OPENAI_API_KEY),
      transcriptionInfo: jobs.transcriptionInfo,
      transcription: jobs.transcription,
      astra: agents.astra,
      localAgent: agents.availability,
      plugin: plugin.state,
    })
  })
  app.post('/api/settings/whisper', async (_req, res) => {
    if (config.publicOrigin) throw new RequestError(403, 'Whisper setup is only available on a local Repro workspace.')
    if (!whisperCliAvailable()) {
      throw new RequestError(400, 'Install the Whisper CLI and make sure whisper is on PATH.')
    }
    try {
      await downloadWhisperModel()
    } catch (error) {
      throw new RequestError(502, error instanceof Error ? error.message : 'Could not download the Whisper model.')
    }
    jobs.refreshCapabilities()
    res.json({ transcriptionInfo: jobs.transcriptionInfo, transcription: jobs.transcription })
  })
  app.patch('/api/preferences', (req, res) => {
    const patch = preferencesPatchSchema.parse(req.body)
    if (patch.project && !store.projects().includes(patch.project)) {
      throw new RequestError(400, 'Choose an existing project.')
    }
    settings.updatePreferences(patch)
    res.json(settings.preferences(store.workspaceId))
  })

  app.post('/api/devices', async (req, res) => {
    res.status(201).json(await devices.pair(req.body))
  })
  app.delete('/api/devices/:id', (req, res) => {
    devices.revoke(identifier.parse(req.params.id))
    res.status(204).end()
  })
  app.post('/api/projects', (req, res) => {
    const { name } = z.object({ name: nameSchema }).parse(req.body)
    res.json({ project: store.ensureProject(name) })
  })
  app.post('/api/plugin', async (req, res) => {
    const { project, confirmReplace } = z.strictObject({
      project: nameSchema.nullable(), confirmInstall: z.literal(true), confirmReplace: z.literal(true).optional(),
    }).parse(req.body)
    res.status(201).json(await plugin.install(project, res.locals.origin, confirmReplace))
  })
  let picking = false
  app.post('/api/repositories/pick', async (_req, res) => {
    if (!canPickFolder) throw new RequestError(404, 'Type the repository path instead.')
    if (picking) throw new RequestError(409, 'A folder picker is already open.')
    picking = true
    try {
      res.json({ path: await new Promise<string | null>((done, fail) => {
        if (process.platform === 'win32') {
          const ps = [
            'Add-Type -AssemblyName System.Windows.Forms',
            "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
            "$d.Description = 'Choose a Git repository for Repro'",
            '$d.UseDescriptionForTitle = $true',
            'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
          ].join('; ')
          execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps], {
            timeout: 10 * 60_000, killSignal: 'SIGKILL', windowsHide: true,
          }, (error, stdout) => {
            if (!error) done(stdout.trim() || null)
            else fail(new RequestError(500, 'Could not open the folder picker. Type the path instead.'))
          })
          return
        }
        execFile('/usr/bin/osascript', [
          '-e', 'activate',
          '-e', 'POSIX path of (choose folder with prompt "Choose a Git repository for Repro" default location (path to home folder))',
        ], { timeout: 10 * 60_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
          if (!error) done(stdout.trim().replace(/(.)\/$/, '$1'))
          else if (/-128\)/.test(stderr)) done(null) // The user canceled.
          else fail(new RequestError(500, 'Could not open the folder picker. Type the path instead.'))
        })
      }) })
    } finally { picking = false }
  })
  app.post('/api/repositories', async (req, res) => {
    res.status(201).json(await agents.bind(req.body))
  })
  app.post('/api/repositories/batch', async (req, res) => {
    res.status(201).json(await agents.bindMany(req.body))
  })
  app.patch('/api/repositories/:id', async (req, res) => {
    res.json(await agents.update(identifier.parse(req.params.id), req.body))
  })
  app.delete('/api/repositories/:id', (req, res) => {
    agents.unlink(identifier.parse(req.params.id))
    res.status(204).end()
  })
  app.post('/api/recordings/:id/agent', (req, res) => {
    const { repositoryId, edits, requestId } = z.strictObject({
      repositoryId: identifier,
      requestId: identifier.optional(),
      edits: z.strictObject({ metadata: metadataSchema, expectedUpdatedAt: z.string().max(64) }).optional(),
    }).parse(req.body)
    res.status(202).json(agents.start(identifier.parse(req.params.id), repositoryId, edits, requestId))
  })
  app.get('/api/recordings/:id/attempts', (req, res) => {
    const { before } = z.strictObject({ before: z.coerce.number().int().positive().optional() }).parse(req.query)
    res.json(store.attempts(identifier.parse(req.params.id), before))
  })
  app.post('/api/recordings/:id/cancel', (req, res) => {
    res.json(agents.cancel(identifier.parse(req.params.id)))
  })
  app.post('/api/connections', (req, res) => {
    const { name, project } = z.strictObject({ name: nameSchema, project: nameSchema.nullable() }).parse(req.body)
    if (project && !store.projects().includes(project)) throw new RequestError(400, 'Choose an existing project.')
    res.status(201).json(store.connect(name, project))
  })
  app.delete('/api/connections/:id', (req, res) => {
    store.revoke(identifier.parse(req.params.id))
    res.status(204).end()
  })

  app.get('/api/uploads/:id', (req, res) => {
    const id = identifier.parse(req.params.id)
    res.json({ offset: jobs.offset(id), completed: !!store.get(id) })
  })
  app.put('/api/uploads/:id', express.raw({ type: 'application/octet-stream', limit: CHUNK_SIZE, inflate: false }), (req, res) => {
    const id = identifier.parse(req.params.id)
    const offset = z.coerce.number().int().min(0).max(MAX_BYTES).parse(req.query.offset)
    res.json({ offset: jobs.append(id, offset, req.body) })
  })
  app.delete('/api/uploads/:id', (req, res) => {
    const id = identifier.parse(req.params.id)
    if (store.get(id)) throw new RequestError(409, 'Recording already saved.')
    jobs.remove(id)
    res.status(204).end()
  })
  app.post('/api/uploads/:id/complete', (req, res) => {
    const item = jobs.complete(identifier.parse(req.params.id), completeSchema.parse(req.body))
    res.status(202).json(item)
  })

  app.get('/api/recordings/:id/handoff', async (req, res) => {
    const id = identifier.parse(req.params.id)
    const item = store.require(id)
    if (!item.durationMs) throw new RequestError(409, 'Video is still processing.')

    const framePaths: string[] = []
    const frameTimes: { atMs: number; path: string }[] = []
    if (!config.publicOrigin && jobs.media) {
      const framesDir = join(store.directory(id), 'frames')
      await mkdir(framesDir, { recursive: true, mode: 0o700 })
      const times = previewTimes(item)
      for (const atMs of times) {
        const framePath = join(framesDir, `frame-${atMs}ms.jpg`)
        if (!existsSync(framePath)) {
          const jpeg = await getFrame(store.video(id), atMs).catch(() => undefined)
          if (!jpeg) continue
          await writeFile(framePath, jpeg, { mode: 0o600 })
        }
        framePaths.push(framePath)
        frameTimes.push({ atMs, path: framePath })
      }
    }

    const lines: string[] = [
      `# Bug report: ${item.title}`,
      `- Project: ${item.project} · Duration: ${formatMs(item.durationMs)} · Source: ${item.source}`,
    ]
    if (item.notes.trim()) lines.push('', '## Notes', item.notes.trim())
    if (item.markers.length) {
      lines.push('', '## Markers')
      for (const marker of item.markers) {
        lines.push(`- [${formatMs(marker.atMs)}] ${marker.text || 'Marked moment'}${pinLabel(marker)}`)
      }
    }
    if (item.transcript.length) {
      lines.push('', '## Narration transcript')
      let chars = 0
      for (const segment of item.transcript.slice(0, 200)) {
        const entry = `- [${formatMs(segment.atMs)}] ${segment.text}`
        if (chars + entry.length > 16_000) {
          lines.push('- ... (transcript truncated)')
          break
        }
        lines.push(entry)
        chars += entry.length
      }
    }
    if (item.run?.analysis?.state === 'ready') {
      lines.push('', '## Video review', item.run.analysis.text)
    }
    if (!config.publicOrigin) {
      lines.push('', '## Local files')
      lines.push(`- Video MP4: \`${store.video(id)}\``)
      const transcriptFile = join(store.directory(id), 'transcript.txt')
      if (existsSync(transcriptFile)) lines.push(`- Transcript file: \`${transcriptFile}\``)
      for (const frame of frameTimes) {
        lines.push(`- Keyframe [${formatMs(frame.atMs)}]: \`${frame.path}\``)
      }
    }
    lines.push('', '## Instructions')
    lines.push('Inspect the recording evidence above, reproduce the issue in this repository, implement and verify the smallest focused fix, and do not commit or push.')

    const secretKey = settings.get().openaiApiKey || process.env.REPRO_OPENAI_API_KEY?.trim()
    let prompt = lines.join('\n').replace(/rp_[a-zA-Z0-9_-]{43}/g, '[redacted]')
    if (secretKey) prompt = prompt.replaceAll(secretKey, '[redacted]')
    res.json({
      prompt,
      ...(config.publicOrigin ? {} : { videoPath: store.video(id) }),
      framePaths,
    })
  })
  app.get('/api/recordings/:id/:file', async (req, res) => {
    const item = store.require(req.params.id)
    if (req.params.file === 'original') {
      const source = item.status === 'failed' && retainedSource(store, item.id)
      if (!source) throw new RequestError(404, 'Original recording unavailable.')
      const file = await open(source, 'r')
      try {
        const header = Buffer.alloc(64)
        const { bytesRead } = await file.read(header)
        res.attachment(originalName(header.subarray(0, bytesRead))).type('application/octet-stream')
      } finally { await file.close() }
      return sendMedia(res, source)
    }
    if (!item.durationMs) throw new RequestError(409, 'Video is still processing.')
    if (req.params.file === 'poster') return sendMedia(res, join(store.directory(item.id), 'poster.jpg'))
    if (req.params.file !== 'video') throw new RequestError(404, 'File not found.')
    if (req.query.download === '1') res.attachment(Array.from(item.title.replace(/[^\p{L}\p{N} _-]/gu, '_')).slice(0, 100).join('') + '.mp4')
    sendMedia(res, store.video(item.id))
  })
  app.post('/api/recordings/:id/retry', (req, res) => {
    const { allowCloud } = z.strictObject({ allowCloud: z.boolean().optional() }).parse(req.body ?? {})
    res.json(jobs.retry(identifier.parse(req.params.id), allowCloud))
  })
  app.patch('/api/recordings/:id', (req, res) => {
    const { action, metadata, requestId, expectedUpdatedAt } = editSchema.parse(req.body)
    const item = store.change(identifier.parse(req.params.id), item => {
      if (expectedUpdatedAt && expectedUpdatedAt !== item.updatedAt) {
        throw new RequestError(409, 'This recording changed. Refresh and review it before saving.')
      }
      if (['processing', 'failed'].includes(item.status)) throw new RequestError(409, 'Video is not ready yet.')
      if (agentActive(item)) throw new RequestError(409, 'Wait for the agent to finish or stop this run first.')
      if (metadata) {
        const project = store.ensureProject(metadata.project)
        if (project !== item.project && (isShared(item) || item.sendWhenReady)) {
          throw new RequestError(409, 'Return this recording to drafts before moving it.')
        }
        if (project !== item.project) {
          item.reply = null
          item.run = undefined
          delete item.verification
          item.status = 'draft'
        }
        Object.assign(item, metadata, { project, markers: markersWithin(metadata.markers, item.durationMs) })
      }
      if (!action) return
      if (action === 'share' && !item.sharedAt && !item.sendWhenReady &&
          (item.status === 'draft' || item.run?.state === 'review')) {
        // Only the recording and user annotations may cross from a local run into the queue.
        if (item.run) item.reply = null
        item.status = 'draft'
        item.run = undefined
        item.sendWhenReady = true
      } else if (action === 'withdraw' && (isShared(item) || item.sendWhenReady)) {
        item.status = 'draft'
        item.sharedAt = null
        item.sendWhenReady = false
      } else if (action === 'resolve' && (isShared(item) || item.run?.state === 'review')) {
        item.status = 'resolved'
      } else if (action === 'unresolve' && item.status === 'resolved') {
        reopenIssue(item)
      } else if (action === 'reopen' && isShared(item) && item.status !== 'queued') {
        item.status = 'queued'
        item.sharedAt = new Date().toISOString()
      } else {
        throw new RequestError(409, 'This recording has changed. Refresh it and try again.')
      }
    }, requestId && (action === 'share' || action === 'reopen') ? { requestId, payload: { action, metadata } } : undefined)
    res.json(item)
  })
  app.delete('/api/recordings/:id', (req, res) => {
    if (agentActive(store.require(req.params.id))) throw new RequestError(409, 'Stop the agent before deleting this recording.')
    jobs.remove(identifier.parse(req.params.id))
    res.status(204).end()
  })
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Unknown endpoint.' }) })
  const handleError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err)
    if (err instanceof RequestError) return res.status(err.status).json({ error: err.message })
    if (err instanceof z.ZodError) {
      const field = err.issues[0]?.path.join('.') || 'input'
      return res.status(400).json({ error: 'Check ' + field + ' and try again.' })
    }
    if (err?.status >= 400 && err?.status < 500) {
      return res.status(err.status).json({ error: err.status === 413 ? 'Request too large.' : 'Invalid request.' })
    }
    console.error('Repro request failed', err?.code ?? err?.name)
    res.status(500).json({ error: 'Repro could not save this change. Check server storage and try again.' })
  }
  app.use(handleError)

  return {
    app,
    close() {
      devices.close()
      agents.close()
      jobs.close()
      store.close()
      release()
    },
  }
}
