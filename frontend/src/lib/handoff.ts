/**
 * Cross-page file handoff.
 *
 * Dropping a PDF on a tool card (or chaining from a result) navigates to another route, which
 * wipes in-memory state. `sessionStorage` cannot hold this — it is string-only and capped around
 * 5 MB, while a request may legitimately carry up to 30 MB. IndexedDB stores the `File` itself
 * via structured clone, so the destination page can pick it up without re-asking the user.
 *
 * Entries are single-use and expire after 30 minutes. Redaction files are sensitive, so
 * earlier schema entries are cleared during schema upgrades and `clearHandoff` is called
 * when a workspace is replaced/reset.
 */

const DB_NAME = 'yourpdf-handoff'
const STORE = 'files'
const VERSION = 3
const TTL_MS = 30 * 60 * 1000

interface HandoffEntry {
  files: File[]
  createdAt: number
}

/** Route keys ignore trailing slashes so `/compress` and `/compress/` agree. */
function key(path: string): string {
  return path.replace(/\/+$/, '') || '/'
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      const tx = request.transaction
      if (!tx) return
      let store: IDBObjectStore
      if (!db.objectStoreNames.contains(STORE)) {
        store = db.createObjectStore(STORE)
      } else {
        store = tx.objectStore(STORE)
      }
      // v1 stored raw Files without TTL and v2 stored a single `file` property.
      // Purge stale entries on schema migration so sensitive documents never linger.
      store.clear()
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/**
 * Run one transaction and close the connection, whether it resolves or throws.
 *
 * The exported helpers previously opened, transacted and closed by hand; forgetting the
 * `db.close()` in a new helper leaks a connection (and blocks the next schema upgrade).
 */
async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await openDb()
  try {
    return await run(db.transaction(STORE, mode).objectStore(STORE))
  } finally {
    db.close()
  }
}

export async function stashFiles(path: string, files: File[]): Promise<void> {
  if (typeof indexedDB === 'undefined' || files.length === 0) return
  await withStore('readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const entry: HandoffEntry = { files, createdAt: Date.now() }
      store.put(entry, key(path))
      store.transaction.oncomplete = () => resolve()
      store.transaction.onerror = () => reject(store.transaction.error)
    })
  })
}

/** Read and remove in one transaction; expired entries are removed without being returned. */
export async function takeFiles(path: string): Promise<File[]> {
  if (typeof indexedDB === 'undefined') return []
  return withStore('readwrite', (store) => {
    return new Promise<File[]>((resolve, reject) => {
      const get = store.get(key(path))
      get.onsuccess = () => {
        const value = get.result as HandoffEntry | undefined
        if (!value) {
          resolve([])
          return
        }
        store.delete(key(path))
        if (!value.createdAt || Date.now() - value.createdAt > TTL_MS) {
          resolve([])
          return
        }
        resolve(Array.isArray(value.files) ? value.files : [])
      }
      get.onerror = () => reject(get.error)
    })
  })
}

export async function stashFile(path: string, file: File): Promise<void> {
  await stashFiles(path, [file])
}

/** Read and remove in one transaction; expired entries are removed without being returned. */
export async function takeFile(path: string): Promise<File | null> {
  const files = await takeFiles(path)
  return files[0] ?? null
}

/** Remove a route's handoff entry when the workspace is replaced/reset. */
export async function clearHandoff(path: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await withStore('readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      store.delete(key(path))
      store.transaction.oncomplete = () => resolve()
      store.transaction.onerror = () => reject(store.transaction.error)
    })
  })
}
