'use client'

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { loadPdfjs, type PdfjsModule } from '@/lib/pdfjs'

/**
 * Anything PDF.js can open: a picked file, a blob, or an object URL.
 *
 * Preview panes usually hold the object URL (`useObjectUrl`) while the compare page holds the
 * `File`; accepting both keeps one loader behind every preview.
 */
export type PdfSource = File | Blob | string | null

export interface PdfDocumentState {
  doc: PDFDocumentProxy | null
  pageCount: number
  error: string | null
  loading: boolean
}

type NonNullPdfSource = Exclude<PdfSource, null>
type PdfLoadingTask = ReturnType<PdfjsModule['getDocument']>

interface CacheEntry {
  source: NonNullPdfSource
  refCount: number
  doc: PDFDocumentProxy | null
  loadingTask: PdfLoadingTask | null
  promise: Promise<PDFDocumentProxy>
  disposed: boolean
  disposeScheduled: boolean
}

// The PDF.js library itself is loaded lazily through `loadPdfjs` from `@/lib/pdfjs`
// (single shared loader: dynamic split until a file actually has to be parsed, cached
// promise, failure reset). This module owns only the document cache on top of it.

// Module-level reference-counted document cache keyed by PdfSource identity.
// String URLs live in a Map; File/Blob instances live in a WeakMap so unreferenced
// objects are never pinned. Entries are evicted and destroyed as soon as the last
// subscriber unmounts (deferred by one microtask so React StrictMode's synchronous
// unmount-and-remount reuses the in-flight load without tearing down the worker).
const urlCache = new Map<string, CacheEntry>()
const blobCache = new WeakMap<Blob, CacheEntry>()

function getCachedEntry(source: NonNullPdfSource): CacheEntry | undefined {
  return typeof source === 'string' ? urlCache.get(source) : blobCache.get(source)
}

function setCachedEntry(source: NonNullPdfSource, entry: CacheEntry): void {
  if (typeof source === 'string') {
    urlCache.set(source, entry)
  } else {
    blobCache.set(source, entry)
  }
}

function deleteCachedEntry(source: NonNullPdfSource, entry: CacheEntry): void {
  if (typeof source === 'string') {
    if (urlCache.get(source) === entry) {
      urlCache.delete(source)
    }
  } else if (blobCache.get(source) === entry) {
    blobCache.delete(source)
  }
}

function destroyTask(entry: CacheEntry): void {
  const task = entry.loadingTask
  entry.loadingTask = null
  if (task) {
    // destroy() can throw synchronously (not just reject) — that throw must never
    // escape React cleanup/disposal; cache eviction has already happened by now.
    try {
      void Promise.resolve(task.destroy()).catch(() => {})
    } catch {
      // Best-effort teardown only.
    }
  }
}

function disposeEntry(entry: CacheEntry): void {
  if (entry.disposed) return
  entry.disposed = true
  deleteCachedEntry(entry.source, entry)
  destroyTask(entry)
}

function acquireDocument(source: NonNullPdfSource): CacheEntry {
  const existing = getCachedEntry(source)
  if (existing && !existing.disposed) {
    existing.refCount += 1
    return existing
  }

  const entry: CacheEntry = {
    source,
    refCount: 1,
    doc: null,
    loadingTask: null,
    promise: null as unknown as Promise<PDFDocumentProxy>,
    disposed: false,
    disposeScheduled: false,
  }
  setCachedEntry(source, entry)

  const load = async (): Promise<PDFDocumentProxy> => {
    const { getDocument } = await loadPdfjs()
    if (entry.disposed) {
      throw new Error('Cancelled')
    }
    let loadingTask: PdfLoadingTask
    if (typeof source === 'string') {
      loadingTask = getDocument({ url: source })
    } else {
      const data = new Uint8Array(await source.arrayBuffer())
      if (entry.disposed) {
        throw new Error('Cancelled')
      }
      loadingTask = getDocument({ data })
    }
    entry.loadingTask = loadingTask
    const loaded = await loadingTask.promise
    if (entry.disposed) {
      destroyTask(entry)
      throw new Error('Cancelled')
    }
    entry.doc = loaded
    return loaded
  }

  entry.promise = load()
  // Evict failed entries immediately so retries start a fresh parse, and absorb
  // unhandled rejections when all subscribers unmount before the load settles.
  entry.promise.catch(() => {
    deleteCachedEntry(source, entry)
  })

  return entry
}

function releaseDocument(entry: CacheEntry): void {
  entry.refCount = Math.max(0, entry.refCount - 1)
  if (entry.refCount > 0 || entry.disposed) {
    return
  }
  if (entry.loadingTask !== null) {
    // Loading has already begun (past the initial mount turn), so evict and
    // destroy synchronously when the last subscriber unmounts.
    disposeEntry(entry)
    return
  }
  if (entry.disposeScheduled) {
    return
  }
  entry.disposeScheduled = true
  queueMicrotask(() => {
    entry.disposeScheduled = false
    if (entry.refCount === 0 && !entry.disposed) {
      disposeEntry(entry)
    }
  })
}

/**
 * Load a PDF once and expose it to any number of page components.
 *
 * `PdfCanvasViewer` uses this for a single scroll view; the compare page uses the same
 * document handle to render two aligned columns without parsing either file twice; and
 * multi-tile preview grids (`PdfPagePreview` + `ZoomDialog`) share one parsed document
 * per active `PdfSource`.
 */
export function usePdfDocument(
  source: PdfSource,
  onDocumentLoaded?: (pageCount: number) => void,
): PdfDocumentState {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadedCallback = useRef(onDocumentLoaded)

  useEffect(() => {
    loadedCallback.current = onDocumentLoaded
  }, [onDocumentLoaded])

  useEffect(() => {
    if (!source) {
      setDoc(null)
      setPageCount(0)
      setError(null)
      setLoading(false)
      return
    }

    let cancelled = false
    const entry = acquireDocument(source)

    if (entry.doc) {
      setDoc(entry.doc)
      setPageCount(entry.doc.numPages)
      setError(null)
      setLoading(false)
      loadedCallback.current?.(entry.doc.numPages)
    } else {
      setLoading(true)
      setError(null)
      setDoc(null)
      setPageCount(0)

      entry.promise.then(
        (loaded) => {
          if (cancelled) return
          setDoc(loaded)
          setPageCount(loaded.numPages)
          loadedCallback.current?.(loaded.numPages)
          setLoading(false)
        },
        (reason) => {
          if (cancelled) return
          setError((reason as Error)?.message || 'Could not open this PDF.')
          setLoading(false)
        },
      )
    }

    return () => {
      cancelled = true
      releaseDocument(entry)
    }
  }, [source])

  return { doc, pageCount, error, loading }
}

export interface CachedPdfDocument {
  doc: PDFDocumentProxy | null
  pageCount: number
  error: string | null
  isEncrypted: boolean
  loading: boolean
}

interface MultiFileCacheEntry {
  loadingTask: ReturnType<PdfjsModule['getDocument']> | null
  cancelled: boolean
  state: CachedPdfDocument
}

/**
 * Shared PDF.js document cache for multi-file and multi-page workspaces.
 *
 * Parses each uploaded `File` once and keeps its `PDFDocumentProxy` alive until that file
 * entry is removed or the caller unmounts, so rendering dozens of page thumbnails never
 * re-parses the PDF bytes.
 */
export function usePdfDocumentCache(
  entries: ReadonlyArray<{ id: string; file: File }>,
): Record<string, CachedPdfDocument> {
  const cacheRef = useRef<Map<string, MultiFileCacheEntry>>(new Map())
  const [snapshot, setSnapshot] = useState<Record<string, CachedPdfDocument>>({})

  const emitSnapshot = () => {
    const next: Record<string, CachedPdfDocument> = {}
    cacheRef.current.forEach((entry, id) => {
      next[id] = entry.state
    })
    setSnapshot(next)
  }

  useEffect(() => {
    const cache = cacheRef.current
    const activeIds = new Set(entries.map((entry) => entry.id))
    let changed = false

    // Destroy documents for removed files.
    for (const [id, entry] of Array.from(cache.entries())) {
      if (!activeIds.has(id)) {
        entry.cancelled = true
        void entry.loadingTask?.destroy()
        cache.delete(id)
        changed = true
      }
    }

    // Parse newly added files once.
    for (const { id, file } of entries) {
      if (cache.has(id)) continue
      const record: MultiFileCacheEntry = {
        loadingTask: null,
        cancelled: false,
        state: {
          doc: null,
          pageCount: 0,
          error: null,
          isEncrypted: false,
          loading: true,
        },
      }
      cache.set(id, record)
      changed = true

      const load = async () => {
        const { getDocument } = await loadPdfjs()
        if (record.cancelled) return
        const data = new Uint8Array(await file.arrayBuffer())
        if (record.cancelled) return
        const loadingTask = getDocument({ data })
        record.loadingTask = loadingTask
        const loaded = await loadingTask.promise
        if (record.cancelled) {
          void loadingTask.destroy()
          return
        }
        record.state = {
          doc: loaded,
          pageCount: loaded.numPages,
          error: null,
          isEncrypted: false,
          loading: false,
        }
        emitSnapshot()
      }

      load().catch((reason: unknown) => {
        if (record.cancelled) return
        const err = reason as { name?: string; message?: string }
        const isEncrypted = err?.name === 'PasswordException'
        record.state = {
          doc: null,
          pageCount: 0,
          error: isEncrypted
            ? 'This PDF is password-protected. Unlock it first before organizing its pages.'
            : err?.message || 'Could not open this PDF.',
          isEncrypted,
          loading: false,
        }
        emitSnapshot()
      })
    }

    if (changed) emitSnapshot()
  }, [entries])

  useEffect(() => {
    const cache = cacheRef.current
    return () => {
      for (const entry of cache.values()) {
        entry.cancelled = true
        void entry.loadingTask?.destroy()
      }
      cache.clear()
    }
  }, [])

  return snapshot
}
