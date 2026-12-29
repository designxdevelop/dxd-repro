import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { CHUNK_SIZE } from '../shared/types.ts'
import type { Fields } from './uploads.ts'

export type Recovery = 'incomplete' | 'review'
type Entry = { id: string; workspaceId?: string; fields: Fields; recovery?: Recovery }
export type Pending = Entry & { video: Blob }
export type Checkpoint = Entry & { chunks: number; mimeType: string }
export type Restored = { item: Pending; chunks: number; release: () => void }

interface Uploads extends DBSchema {
  pending: { key: string; value: Pending | Checkpoint }
  chunks: { key: [string, number]; value: Blob | ArrayBuffer }
}

const storage = () => openDB<Uploads>('repro-uploads', 2, {
  upgrade(db, oldVersion) {
    // Keep v1 file imports and uploads awaiting a server acknowledgement.
    if (oldVersion < 1) db.createObjectStore('pending', { keyPath: 'id' })
    db.createObjectStore('chunks')
  },
})

const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Infinity])

// A second tab must not offer to save or discard a live capture. Web Locks
// are released by the browser even when the renderer dies without unloading.
export function reserveUpload(id: string) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const acquired = new Promise<boolean>(resolve => {
    if (!navigator.locks) return resolve(true)
    void navigator.locks.request('repro-upload:' + id, { ifAvailable: true }, lock => {
      resolve(!!lock)
      if (lock) return held
    }).catch(() => resolve(false))
  })
  return { acquired, release }
}

// Commit a chunk and its metadata together. A marker edit updates only the
// small entry, never the video. Deleting an entry also removes all its bytes.
async function commit(db: IDBPDatabase<Uploads>, item: Checkpoint | Pending | string, bytes?: ArrayBuffer) {
  const tx = db.transaction(['pending', 'chunks'], 'readwrite', { durability: 'strict' })
  const entries = tx.objectStore('pending')
  const parts = tx.objectStore('chunks')
  if (typeof item === 'string') {
    await Promise.all([entries.delete(item), parts.delete(range(item)), tx.done])
  } else {
    // A synchronous failure queuing the bytes must not advance the checkpoint.
    const write = bytes && 'chunks' in item && parts.add(bytes, [item.id, item.chunks])
    await Promise.all([write, entries.put(item), tx.done])
  }
}

// Some WebKit profiles can store bytes but reject Blob and File values. Keep
// file imports zero-copy where possible. A quota error must not trigger a
// second copy. Only a complete import carries the selected destination.
async function storeFile(db: IDBPDatabase<Uploads>, item: Pending) {
  try {
    await commit(db, item)
    return
  } catch (error) {
    if (!(error instanceof DOMException && ['UnknownError', 'DataCloneError', 'NotSupportedError'].includes(error.name))) throw error
  }
  const { video, ...metadata } = item
  const entry = { ...metadata, chunks: 0, mimeType: video.type }
  const fields = { ...item.fields, share: false, repositoryId: undefined }
  try {
    for (let start = 0; start < video.size; start += CHUNK_SIZE) {
      const bytes = await video.slice(start, start + CHUNK_SIZE).arrayBuffer()
      entry.chunks++
      await commit(db, start + bytes.byteLength === video.size ? entry : { ...entry, fields, recovery: 'incomplete' }, bytes)
    }
    return entry
  } catch (error) {
    await commit(db, item.id)
    throw error
  }
}

export async function remember(item: Pending | Checkpoint | string, chunk?: Blob): Promise<Checkpoint | undefined> {
  // Read one bounded slice before opening a transaction. An await on a File
  // inside a transaction would let IndexedDB commit before the bytes arrive.
  const bytes = await chunk?.arrayBuffer()
  const db = await storage()
  try {
    if (typeof item !== 'string' && 'video' in item) return await storeFile(db, item)
    await commit(db, item, bytes)
  } finally { db.close() }
}

export async function recoverUploads(accept: (restored: Restored) => boolean) {
  const db = await storage()
  try {
    for (const id of await db.getAllKeys('pending')) {
      const lock = reserveUpload(id)
      if (!await lock.acquired) continue
      let accepted = false
      try {
        // The original tab may have finished while we were acquiring the lock.
        const entry = await db.get('pending', id)
        if (!entry) continue
        if ('video' in entry) {
          accepted = accept({ item: entry, chunks: 0, release: lock.release })
        } else {
          const { chunks, mimeType, ...fields } = entry
          // Keep the previous Blob format readable. Convert byte chunks one
          // at a time instead of materializing another full video in JS.
          const parts: Blob[] = []
          let cursor = await db.transaction('chunks').store.openCursor(range(id))
          while (cursor) {
            const part = cursor.value
            parts.push(part instanceof Blob ? part : new Blob([part]))
            cursor = await cursor.continue()
          }
          if (!parts.length || parts.length !== chunks) continue
          const video = new Blob(parts, { type: mimeType })
          accepted = accept({ item: { ...fields, video }, chunks, release: lock.release })
        }
      } finally {
        if (!accepted) lock.release()
      }
    }
  } finally { db.close() }
}
