import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  DEFAULT_PROJECT, MAX_DURATION_MS, MAX_MARKERS,
  type Connection, type Feedback, type FeedbackStatus, type Recording, type Repository,
} from '../shared/types.ts'

export class RequestError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

// SQLite and a case-insensitive filesystem must agree on a recording's identity.
export const identifier = z.uuidv4().toLowerCase()
export const nameSchema = z.string().trim().min(1).max(100).regex(/^[^\p{C}]+$/u)
export const metadataSchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  project: nameSchema,
  notes: z.string().trim().max(8000),
  markers: z.array(z.strictObject({
    atMs: z.int().min(0).max(MAX_DURATION_MS),
    text: z.string().trim().max(500),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
  }).refine(m => (m.x === undefined) === (m.y === undefined), 'A pin requires both coordinates.')).max(MAX_MARKERS),
})

export function now() {
  return new Date().toISOString()
}

function hash(key: string) {
  return createHash('sha256').update(key).digest('hex')
}

export function isShared(item: Recording): item is Feedback {
  return Boolean(item.sharedAt) && ['queued', 'in_progress', 'resolved'].includes(item.status)
}

function asRecording(row: Record<string, unknown>) {
  return JSON.parse(String(row.data)) as Recording
}

// Only one server may recover the queues and spawn jobs in a given workspace.
// SQLite releases the exclusive transaction when the process exits, even after a crash.
export function reserveWorkspace(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(root, 'worker.lock.sqlite'))
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    return () => lock.close()
  } catch {
    lock.close()
    throw new Error('This workspace is already open. Stop its Repro server or choose another REPRO_DATA_DIR.')
  }
}

export class Store {
  readonly root: string
  readonly workspaceId: string
  private db: DatabaseSync

  constructor(root: string) {
    this.root = resolve(root)
    mkdirSync(join(this.root, 'media'), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(this.root, 'repro.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS projects (slug TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace (singleton INTEGER PRIMARY KEY CHECK (singleton=1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recordings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repositories (id TEXT PRIMARY KEY, project TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, project TEXT, prefix TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, lastUsedAt TEXT
      );
    `)
    this.db.prepare('INSERT OR IGNORE INTO workspace VALUES (1,?)').run(randomUUID())
    this.workspaceId = String(this.db.prepare('SELECT id FROM workspace WHERE singleton=1').get()!.id)
    this.ensureProject(DEFAULT_PROJECT)
  }

  directory(id: string) {
    // All directory names are opaque IDs, never titles or user filenames.
    return join(this.root, 'media', identifier.parse(id))
  }

  video(id: string) {
    return join(this.directory(id), 'video.mp4')
  }

  ensureProject(name: string) {
    const slug = name.toLowerCase()
    this.db.prepare('INSERT OR IGNORE INTO projects (slug, name) VALUES (?, ?)').run(slug, name)
    return String(this.db.prepare('SELECT name FROM projects WHERE slug = ?').get(slug)!.name)
  }

  projects() {
    return this.db.prepare('SELECT name FROM projects ORDER BY rowid').all().map(row => String(row.name))
  }

  repositories(): Repository[] {
    return this.db.prepare('SELECT data FROM repositories ORDER BY rowid').all().map(row => JSON.parse(String(row.data)))
  }

  linkRepo(input: Omit<Repository, 'id'>) {
    const repo = { ...input, id: randomUUID(), project: this.ensureProject(input.project) }
    if (this.db.prepare('SELECT 1 FROM repositories WHERE project=?').get(repo.project)) {
      throw new RequestError(409, `“${repo.project}” already has a repository. Switch to it or use a different project name.`)
    }
    this.db.prepare('INSERT INTO repositories (id, project, data) VALUES (?, ?, ?)').run(repo.id, repo.project, JSON.stringify(repo))
    return repo
  }

  linkRepos(inputs: Omit<Repository, 'id'>[]) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const repos = inputs.map(input => this.linkRepo(input))
      this.db.exec('COMMIT')
      return repos
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  updateRepo(id: string, changes: Partial<Omit<Repository, 'id' | 'project'>>): Repository {
    const row = this.db.prepare('SELECT data FROM repositories WHERE id=?').get(id)
    if (!row) throw new RequestError(404, 'Repository connection not found.')
    const current = JSON.parse(String(row.data)) as Repository
    const next: Repository = {
      ...current,
      ...changes,
      // Pending uploads, saved destinations and phone grants pin the checkout by ID.
      // Replacing its path must never redirect those deliveries to a different repo.
      id: changes.repo && changes.repo !== current.repo ? randomUUID() : current.id,
      project: current.project,
    }
    if (!next.model) delete next.model
    this.db.prepare('UPDATE repositories SET id=?, data=? WHERE id=?').run(next.id, JSON.stringify(next), id)
    return next
  }

  unlinkRepo(id: string) {
    this.db.prepare('DELETE FROM repositories WHERE id=?').run(id)
  }

  get(id: string) {
    const row = this.db.prepare('SELECT data FROM recordings WHERE id=?').get(id)
    return row && asRecording(row)
  }

  require(id: string): Recording {
    const item = this.get(id)
    if (!item) throw new RequestError(404, 'Recording not found.')
    return item
  }

  list(): Recording[] {
    return this.db.prepare("SELECT data FROM recordings ORDER BY data ->> 'createdAt' DESC, rowid DESC").all().map(asRecording)
  }

  create(item: Recording) {
    this.db.prepare('INSERT INTO recordings (id,data) VALUES (?,?)').run(item.id, JSON.stringify(item))
    return item
  }

  change(id: string, modify: (item: Recording) => void): Recording {
    // A status precondition and the corresponding write are one transaction,
    // including when multiple client requests arrive together.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const item = this.require(id)
      modify(item)
      // updatedAt is also the version used to coordinate queue claims.
      const previous = Date.parse(item.updatedAt)
      item.updatedAt = new Date(Math.max(Date.now(), (previous || 0) + 1)).toISOString()
      if (item.status === 'draft' && item.sendWhenReady && item.transcriptState !== 'pending') {
        item.status = 'queued'
        item.sharedAt = item.updatedAt
        item.sendWhenReady = false
      }
      this.db.prepare('UPDATE recordings SET data=? WHERE id=?').run(JSON.stringify(item), id)
      this.db.exec('COMMIT')
      return item
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  delete(id: string) {
    this.db.prepare('DELETE FROM recordings WHERE id=?').run(id)
  }

  connections(): Connection[] {
    return this.db.prepare('SELECT id,name,prefix,project,createdAt,lastUsedAt FROM connections ORDER BY rowid DESC').all() as unknown as Connection[]
  }

  connect(name: string, project: string | null) {
    const key = 'rp_' + randomBytes(32).toString('base64url')
    const connection: Connection = {
      id: randomUUID(), name, project, prefix: key.slice(0, 9), createdAt: now(), lastUsedAt: null,
    }
    this.db.prepare('INSERT INTO connections (id,name,project,prefix,createdAt,digest) VALUES (?,?,?,?,?,?)')
      .run(connection.id, name, project, connection.prefix, connection.createdAt, hash(key))
    return { connection, key }
  }

  authenticate(token: string) {
    if (!/^rp_[a-zA-Z0-9_-]{43}$/.test(token)) return undefined
    const row = this.db.prepare('UPDATE connections SET lastUsedAt=? WHERE digest=? RETURNING id').get(now(), hash(token))
    return row && String(row.id)
  }

  revoke(id: string) {
    this.db.prepare('DELETE FROM connections WHERE id = ?').run(id)
  }

  private access(keyId: string): string | null {
    const row = this.db.prepare('SELECT project FROM connections WHERE id=?').get(keyId)
    if (!row) throw new RequestError(401, 'Connection revoked.')
    return row.project as string | null
  }

  shared(keyId: string): Feedback[] {
    const scope = this.access(keyId)
    return this.db.prepare(`SELECT data FROM recordings WHERE (data ->> 'sharedAt') IS NOT NULL
      AND (? IS NULL OR data ->> 'project' = ?) ORDER BY data ->> 'sharedAt' DESC, rowid DESC`)
      .all(scope, scope).map(asRecording).filter(isShared)
  }

  feedback(keyId: string, id: string): Feedback | undefined {
    const scope = this.access(keyId)
    const item = this.get(id)
    return item && isShared(item) && (!scope || scope === item.project) ? item : undefined
  }

  updateFeedback(keyId: string, id: string, next: FeedbackStatus, reply?: string, expected?: FeedbackStatus, version?: string) {
    return this.change(id, item => {
      const scope = this.access(keyId)
      if (!isShared(item) || (scope && scope !== item.project)) throw new RequestError(404, 'Feedback not found.')
      if (expected && expected !== item.status) throw new RequestError(409, 'The status changed.')
      if (version && version !== item.updatedAt) throw new RequestError(409, 'The recording changed.')
      item.status = next
      if (reply !== undefined) item.reply = reply
    }) as Feedback
  }

  close() {
    this.db.close()
  }
}
