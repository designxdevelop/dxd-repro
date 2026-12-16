// Keep sidebar discovery local. Codex caches tools before the workspace or
// credentials may be available. Tests compare each input with the HTTP schema.
import { readFileSync } from 'node:fs'
import catalog from '../assets/catalog.json' with { type: 'json' }

export const resource = catalog.resource
export const icons = [{
  src: 'data:image/svg+xml;base64,' + readFileSync(new URL('../assets/repro.svg', import.meta.url)).toString('base64'),
  mimeType: 'image/svg+xml', sizes: ['any'],
}]
export const idPattern = '^[a-zA-Z0-9_-]{1,128}$'
const id = { type: 'string', pattern: idPattern, description: 'Recording ID from list_feedback or wait_for_feedback' }
const atMs = { type: 'integer', minimum: 0, exclusiveMaximum: 1800000, description: 'Milliseconds from the start, strictly before durationMs' }
const project = { type: 'string', minLength: 1, maxLength: 100, description: 'Exact project name, ignoring case' }
const status = { type: 'string', enum: ['queued', 'in_progress', 'resolved'] }
const offset = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const page = { ...offset, default: 0 }
const schema = (properties, required) => ({
  type: 'object', properties, required, additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#',
})
const inputs = {
  open_repro: schema({ project, status }),
  read_video_chunk: schema({ id, offset }, ['id', 'offset']),
  list_feedback: schema({
    project, status, search: { type: 'string', minLength: 1, maxLength: 200 },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }, offset: page,
  }),
  wait_for_feedback: schema({ project, timeoutMs: { type: 'integer', minimum: 0, maximum: 25000, default: 15000 } }),
  get_feedback: schema({ id, includeFrames: { type: 'boolean', default: true }, transcriptOffset: page }, ['id']),
  get_frame: schema({ id, atMs }, ['id', 'atMs']),
  get_audio: schema({ id, atMs, durationMs: { type: 'integer', minimum: 1, maximum: 30000, default: 15000 } }, ['id', 'atMs']),
  update_feedback: schema({
    id, status, expectedStatus: status, reply: { type: 'string', minLength: 1, maxLength: 4000 },
    expectedUpdatedAt: { type: 'string', minLength: 1, maxLength: 64 },
  }, ['id', 'status']),
}
export const tools = Object.entries(catalog.tools).map(([name, metadata]) => ({
  name, ...metadata, inputSchema: inputs[name], ...(name === 'open_repro' && { icons }),
}))
