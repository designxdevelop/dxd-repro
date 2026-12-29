import type { Express } from 'express'
import { z } from 'zod'
import { agentActive, MAX_DURATION_MS, type Recording } from '../shared/types.ts'
import { getFrame } from './media.ts'
import { previewTimes } from './mcp.ts'
import { copySchema, type Recordings } from './recordings.ts'
import { identifier, now, RequestError, type Store } from './store.ts'

const version = z.string().min(1).max(64)
const time = z.int().min(0).max(MAX_DURATION_MS)
const verification = z.union([
  z.strictObject({ decision: z.literal('detach'), expectedUpdatedAt: version }),
  z.strictObject({
    decision: z.enum(['pending', 'verified', 'reopened']),
    expectedUpdatedAt: version,
    recordingId: identifier,
    originalMs: time,
    followUpMs: time,
    note: z.string().trim().max(2000),
  }),
])

// Reopening an issue never starts a new run or puts it back in the MCP queue.
export function reopenIssue(item: Recording) {
  item.status = item.sharedAt || item.run?.state === 'review' ? 'in_progress' : 'draft'
  if (item.verification) {
    item.verification.decision = 'reopened'
    item.verification.updatedAt = now()
  }
}

// Mount only behind protectOwner and the workspace identity guard.
export function mountReview(app: Express, store: Store, jobs: Recordings) {
  app.post('/api/recordings/:id/edits', (req, res) => {
    res.status(202).json(jobs.editCopy(identifier.parse(req.params.id), copySchema.parse(req.body)))
  })

  // Decode the very same samples the runner uses, with the current marker
  // positions. Never use a cached screenshot from an earlier edit.
  let decoding = 0
  app.get('/api/recordings/:id/frames/:index', async (req, res) => {
    const item = store.require(identifier.parse(req.params.id))
    const index = z.coerce.number().int().min(0).max(2).parse(req.params.index)
    const at = previewTimes(item)[index]
    if (!item.durationMs || at === undefined) throw new RequestError(404, 'No frame at this position.')
    if (req.query.at !== String(at)) throw new RequestError(409, 'Markers changed. Refresh the preview.')
    if (decoding >= 6) throw new RequestError(429, 'Too many previews. Try again shortly.')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    decoding++
    try {
      const jpeg = await getFrame(store.video(item.id), at, controller.signal)
      if (!store.get(item.id)) throw new RequestError(404, 'Recording removed.')
      res.type('image/jpeg').send(jpeg)
    } catch (error) {
      if (error instanceof RequestError) throw error
      if (!controller.signal.aborted) throw new RequestError(422, 'Could not read this frame.')
    } finally {
      decoding--
      res.off('close', cancel)
    }
  })

  app.post('/api/recordings/:id/verification', (req, res) => {
    const input = verification.parse(req.body)
    const updated = store.change(identifier.parse(req.params.id), item => {
      if (item.updatedAt !== input.expectedUpdatedAt) {
        throw new RequestError(409, 'The report changed. Reopen the comparison to review it.')
      }
      if (!item.durationMs || agentActive(item) || item.sendWhenReady) {
        throw new RequestError(409, 'Wait for processing and the current run to finish.')
      }
      if (input.decision === 'detach') {
        delete item.verification
        return
      }
      const next = store.require(input.recordingId)
      if (next.id === item.id || item.project !== next.project || next.status !== 'draft' ||
          !next.durationMs || next.sharedAt || next.sendWhenReady || agentActive(next)) {
        throw new RequestError(409, 'Choose another private draft from this project.')
      }
      if (input.originalMs >= item.durationMs || input.followUpMs >= next.durationMs) {
        throw new RequestError(400, 'Choose a moment inside each recording.')
      }
      const { expectedUpdatedAt: _version, ...evidence } = input
      if (input.decision === 'verified') item.status = 'resolved'
      if (input.decision === 'reopened') reopenIssue(item)
      item.verification = { ...evidence, updatedAt: now(), receiptId: item.receipt?.id }
    })
    res.json(updated)
  })
}
