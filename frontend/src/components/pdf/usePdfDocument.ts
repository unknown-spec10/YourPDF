'use client'

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { getBlobForObjectUrl, getObjectUrlForBlob } from '@/hooks/useObjectUrl'
import { fetchServerPdfPageCount } from '@/lib/api'
import { probePdfEncryptionSlice } from '@/lib/pdfEncryptionProbe'
import { loadPdfjs, type PdfjsModule } from '@/lib/pdfjs'
import { setCachedPdfMetadata, type PdfMetadataRecord } from '@/lib/pdfMetadataCache'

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
  isEncrypted: boolean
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

function resolveBlobForSource(source: NonNullPdfSource): Blob | null {
  if (typeof source === 'string') {
    return getBlobForObjectUrl(source) ?? null
  }
  return source
}

function recordSourceMetadata(source: NonNullPdfSource, record: PdfMetadataRecord): void {
  const blob = resolveBlobForSource(source)
  if (blob) {
    setCachedPdfMetadata(blob, record)
  }
}

function getCachedEntry(source: NonNullPdfSource): CacheEntry | undefined {
  if (typeof source === 'string') {
    const direct = urlCache.get(source)
    if (direct) return direct
    const blob = getBlobForObjectUrl(source)
    return blob ? blobCache.get(blob) : undefined
  }
  const direct = blobCache.get(source)
  if (direct) return direct
  const url = getObjectUrlForBlob(source)
  return url ? urlCache.get(url) : undefined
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
    try {
      const loaded = await loadingTask.promise
      if (entry.disposed) {
        destroyTask(entry)
        throw new Error('Cancelled')
      }
      entry.doc = loaded
      recordSourceMetadata(source, {
        pageCount: normalizePageCount(loaded?.numPages),
        isEncrypted: false,
      })
      return loaded
    } catch (reason) {
      const err = reason as { name?: string } | undefined
      if (!entry.disposed && err?.name === 'PasswordException') {
        recordSourceMetadata(source, { pageCount: null, isEncrypted: true })
      }
      throw reason
    }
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
  reloadKey = 0,
): PdfDocumentState {
  const [stateSource, setStateSource] = useState<PdfSource>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [isEncrypted, setIsEncrypted] = useState(false)
  const [loading, setLoading] = useState(false)
  const loadedCallback = useRef(onDocumentLoaded)

  useEffect(() => {
    loadedCallback.current = onDocumentLoaded
  }, [onDocumentLoaded])

  useEffect(() => {
    if (!source) {
      setStateSource(null)
      setDoc(null)
      setPageCount(0)
      setError(null)
      setIsEncrypted(false)
      setLoading(false)
      return
    }

    let cancelled = false
    const entry = acquireDocument(source)

    if (entry.doc) {
      setStateSource(source)
      setDoc(entry.doc)
      setPageCount(entry.doc.numPages)
      setError(null)
      setIsEncrypted(false)
      setLoading(false)
      loadedCallback.current?.(entry.doc.numPages)
    } else {
      setStateSource(source)
      setLoading(true)
      setError(null)
      setIsEncrypted(false)
      setDoc(null)
      setPageCount(0)

      entry.promise.then(
        (loaded) => {
          if (cancelled) return
          setDoc(loaded)
          setPageCount(loaded.numPages)
          setIsEncrypted(false)
          loadedCallback.current?.(loaded.numPages)
          setLoading(false)
        },
        (reason) => {
          if (cancelled) return
          const err = reason as { name?: string; message?: string }
          const encrypted = err?.name === 'PasswordException'
          setIsEncrypted(encrypted)
          setError(
            encrypted
              ? 'This PDF is password-protected. Unlock it first before continuing.'
              : err?.message || 'Could not open this PDF.',
          )
          setLoading(false)
        },
      )
    }

    return () => {
      cancelled = true
      releaseDocument(entry)
    }
  }, [source, reloadKey])

  if (source !== stateSource) {
    return {
      doc: null,
      pageCount: 0,
      error: null,
      isEncrypted: false,
      loading: Boolean(source),
    }
  }

  return { doc, pageCount, error, isEncrypted, loading }
}

export interface PdfPageCountState {
  pageCount: number | null
  loading: boolean
  error: string | null
  isEncrypted: boolean
}

function normalizePageCount(numPages: unknown): number | null {
  const count = Number(numPages)
  return Number.isFinite(count) && count > 0 ? count : null
}

/**
 * Read a PDF's page count through the shared ref-counted document cache.
 *
 * Passing the same object URL key used by `PdfFirstPage` / `PdfPagePreview` ensures `pdfjs-dist`
 * parses the file once into `urlCache` instead of once for counting and once for rendering.
 * When local parsing fails (e.g. malformed PDF), falls back once to
 * `/api/v1/pdf-info` via `fetchServerPdfPageCount` and aborts the request on change or unmount.
 * Password-protected PDFs (`PasswordException`) set `isEncrypted` and skip the server fallback.
 */
export function usePdfPageCount(
  source: PdfSource,
  fallbackFile?: File | Blob | null,
): PdfPageCountState {
  const [pageCount, setPageCount] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isEncrypted, setIsEncrypted] = useState(false)
  const fallbackFileRef = useRef(fallbackFile)

  // Synced in a preceding effect so a 1-render lag in `useObjectUrl(file)` during file
  // replacement does not re-acquire the outgoing revoked URL before `source` updates.
  useEffect(() => {
    fallbackFileRef.current = fallbackFile
  })

  useEffect(() => {
    if (!source) {
      setPageCount(null)
      setLoading(false)
      setError(null)
      setIsEncrypted(false)
      return
    }

    let cancelled = false
    const fallbackController = new AbortController()
    const entry = acquireDocument(source)

    const resolveFallback = (message: string) => {
      const targetFile = fallbackFileRef.current ?? (source instanceof Blob ? source : null)
      if (!targetFile) {
        setPageCount(null)
        setError(message)
        setLoading(false)
        return
      }
      void fetchServerPdfPageCount(targetFile, fallbackController.signal).then((count) => {
        if (cancelled || fallbackController.signal.aborted) return
        if (count !== null) {
          setPageCount(count)
          setError(null)
        } else {
          setPageCount(null)
          setError(message)
        }
        setLoading(false)
      })
    }

    if (entry.doc) {
      const count = normalizePageCount(entry.doc.numPages)
      if (count !== null) {
        setPageCount(count)
        setError(null)
        setIsEncrypted(false)
        setLoading(false)
      } else {
        setPageCount(null)
        setError(null)
        setIsEncrypted(false)
        setLoading(true)
        resolveFallback('Could not open this PDF.')
      }
    } else {
      setPageCount(null)
      setError(null)
      setIsEncrypted(false)
      setLoading(true)

      entry.promise.then(
        (loaded) => {
          if (cancelled) return
          const count = normalizePageCount(loaded?.numPages)
          if (count !== null) {
            setPageCount(count)
            setError(null)
            setIsEncrypted(false)
            setLoading(false)
          } else {
            resolveFallback('Could not open this PDF.')
          }
        },
        (reason) => {
          if (cancelled) return
          const err = reason as { name?: string; message?: string } | undefined
          if (err?.name === 'PasswordException') {
            setPageCount(null)
            setIsEncrypted(true)
            setError('This PDF is password-protected. Unlock it first before continuing.')
            setLoading(false)
            return
          }
          const message = err?.message || 'Could not open this PDF.'
          resolveFallback(message)
        },
      )
    }

    return () => {
      cancelled = true
      fallbackController.abort()
      releaseDocument(entry)
    }
  }, [source])

  return { pageCount, loading, error, isEncrypted }
}

export interface PdfPageCountEntry {
  key: string
  url: string | null | undefined
  file: File | Blob
}

interface ActivePageCountRecord {
  url: string
  cacheEntry: CacheEntry
  fallbackController: AbortController
  cancelled: boolean
}

export interface PdfPageCountsWithStatus {
  counts: Record<string, number>
  encryptedKeys: Record<string, boolean>
}

/**
 * Shared ref-counted page-count and encryption-status hook for multi-file workspaces (e.g. `/merge`).
 *
 * Each `{ key, url, file }` entry acquires one `urlCache` subscription keyed by `url` so page
 * counting and `PdfPagePreview` tiles share a single `PDFDocumentProxy` per file. Reordering
 * entries keeps surviving subscriptions alive without re-parsing; removing an entry or unmounting
 * releases the cached document and aborts any in-flight `/api/v1/pdf-info` fallback.
 * Password-protected PDFs (`PasswordException`) set `encryptedKeys[key] = true` and skip the
 * server fallback.
 */
export function usePdfPageCountsWithStatus(
  entries: ReadonlyArray<PdfPageCountEntry>,
): PdfPageCountsWithStatus {
  const activeRef = useRef<Map<string, ActivePageCountRecord>>(new Map())
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [encryptedKeys, setEncryptedKeys] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const active = activeRef.current
    const desiredByKey = new Map<string, { url: string; file: File | Blob }>()
    for (const entry of entries) {
      if (entry.url) {
        desiredByKey.set(entry.key, { url: entry.url, file: entry.file })
      }
    }

    const removedKeys: string[] = []
    for (const [key, record] of Array.from(active.entries())) {
      const desired = desiredByKey.get(key)
      if (!desired || desired.url !== record.url) {
        record.cancelled = true
        record.fallbackController.abort()
        releaseDocument(record.cacheEntry)
        active.delete(key)
        removedKeys.push(key)
      }
    }

    const immediateCounts: Record<string, number> = {}
    let hasImmediateCounts = false

    for (const [key, { url, file }] of desiredByKey.entries()) {
      if (active.has(key)) continue
      const cacheEntry = acquireDocument(url)
      const record: ActivePageCountRecord = {
        url,
        cacheEntry,
        fallbackController: new AbortController(),
        cancelled: false,
      }
      active.set(key, record)

      const runFallback = () => {
        void fetchServerPdfPageCount(file, record.fallbackController.signal).then((count) => {
          if (record.cancelled || record.fallbackController.signal.aborted) return
          if (count !== null) {
            setCounts((prev) => (prev[key] === count ? prev : { ...prev, [key]: count }))
          }
        })
      }

      if (cacheEntry.doc) {
        const count = normalizePageCount(cacheEntry.doc.numPages)
        if (count !== null) {
          immediateCounts[key] = count
          hasImmediateCounts = true
        } else {
          runFallback()
        }
      } else {
        cacheEntry.promise.then(
          (loaded) => {
            if (record.cancelled) return
            const count = normalizePageCount(loaded?.numPages)
            if (count !== null) {
              setCounts((prev) => (prev[key] === count ? prev : { ...prev, [key]: count }))
              setEncryptedKeys((prev) => {
                if (!prev[key]) return prev
                const next = { ...prev }
                delete next[key]
                return next
              })
            } else {
              runFallback()
            }
          },
          (reason) => {
            if (record.cancelled) return
            const err = reason as { name?: string } | undefined
            if (err?.name === 'PasswordException') {
              setEncryptedKeys((prev) => (prev[key] ? prev : { ...prev, [key]: true }))
              return
            }
            runFallback()
          },
        )
      }
    }

    if (removedKeys.length > 0 || hasImmediateCounts) {
      setCounts((prev) => {
        let next = prev
        for (const key of removedKeys) {
          if (key in next) {
            if (next === prev) next = { ...prev }
            delete next[key]
          }
        }
        if (hasImmediateCounts) {
          for (const [key, count] of Object.entries(immediateCounts)) {
            if (next[key] !== count) {
              if (next === prev) next = { ...prev }
              next[key] = count
            }
          }
        }
        return next
      })
      setEncryptedKeys((prev) => {
        let next = prev
        for (const key of removedKeys) {
          if (key in next) {
            if (next === prev) next = { ...prev }
            delete next[key]
          }
        }
        if (hasImmediateCounts) {
          for (const key of Object.keys(immediateCounts)) {
            if (key in next) {
              if (next === prev) next = { ...prev }
              delete next[key]
            }
          }
        }
        return next
      })
    }
  }, [entries])

  useEffect(() => {
    const active = activeRef.current
    return () => {
      for (const record of active.values()) {
        record.cancelled = true
        record.fallbackController.abort()
        releaseDocument(record.cacheEntry)
      }
      active.clear()
    }
  }, [])

  return { counts, encryptedKeys }
}

export interface CachedPdfDocument {
  doc: PDFDocumentProxy | null
  pageCount: number
  error: string | null
  isEncrypted: boolean
  loading: boolean
}

interface MultiFileCacheEntry {
  file: File
  loadingTask: ReturnType<PdfjsModule['getDocument']> | null
  cancelled: boolean
  state: CachedPdfDocument
}

/**
 * Shared PDF.js document cache for multi-file and multi-page workspaces.
 *
 * Parses each uploaded `File` once and keeps its `PDFDocumentProxy` alive until that file
 * entry is removed, replaced with a new `File` instance (e.g. after inline unlock), or the
 * caller unmounts, so rendering dozens of page thumbnails never re-parses the PDF bytes.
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
    const activeFilesById = new Map<string, File>()
    for (const entry of entries) {
      activeFilesById.set(entry.id, entry.file)
    }
    let changed = false

    // Destroy documents for removed or replaced files.
    for (const [id, entry] of Array.from(cache.entries())) {
      const nextFile = activeFilesById.get(id)
      if (!nextFile || nextFile !== entry.file) {
        entry.cancelled = true
        void entry.loadingTask?.destroy()
        cache.delete(id)
        changed = true
      }
    }

    // Parse newly added or replaced files once.
    for (const { id, file } of entries) {
      if (cache.has(id)) continue
      const record: MultiFileCacheEntry = {
        file,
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

interface ActiveEncryptionRecord {
  encrypted: boolean
}

interface InFlightEncryptionProbe {
  file: File
  refCount: number
  cancelled: boolean
  started: boolean
  cacheEntry: CacheEntry | null
  promise: Promise<boolean>
  resolve: (encrypted: boolean) => void
}

interface HookProbeSubscription {
  cancelled: boolean
  unsubscribe: () => void
}

export const ENCRYPTION_PROBE_CONCURRENCY = 2
const encryptionResultCache = new WeakMap<File, Promise<boolean>>()
const inFlightEncryptionProbes = new WeakMap<File, InFlightEncryptionProbe>()
const encryptionProbeQueue: InFlightEncryptionProbe[] = []
let activeEncryptionProbeWorkers = 0

function settleEncryptionProbe(probe: InFlightEncryptionProbe, encrypted: boolean): void {
  if (inFlightEncryptionProbes.get(probe.file) === probe) {
    inFlightEncryptionProbes.delete(probe.file)
  }
  encryptionResultCache.set(probe.file, Promise.resolve(encrypted))
  probe.resolve(encrypted)
}

async function runEncryptionProbe(probe: InFlightEncryptionProbe): Promise<void> {
  if (probe.cancelled) return
  const sliceOutcome = await probePdfEncryptionSlice(probe.file)
  if (probe.cancelled) return
  if (sliceOutcome === 'unencrypted') {
    settleEncryptionProbe(probe, false)
    return
  }

  const cacheEntry = acquireDocument(probe.file)
  probe.cacheEntry = cacheEntry
  try {
    if (!cacheEntry.doc) await cacheEntry.promise
    if (!probe.cancelled) {
      settleEncryptionProbe(probe, false)
    }
  } catch (reason) {
    if (!probe.cancelled) {
      const err = reason as { name?: string } | undefined
      settleEncryptionProbe(probe, err?.name === 'PasswordException')
    }
  } finally {
    if (probe.cacheEntry === cacheEntry) {
      probe.cacheEntry = null
      releaseDocument(cacheEntry)
    }
  }
}

function pumpEncryptionProbeQueue(): void {
  while (
    activeEncryptionProbeWorkers < ENCRYPTION_PROBE_CONCURRENCY &&
    encryptionProbeQueue.length > 0
  ) {
    const nextProbe = encryptionProbeQueue.shift()
    if (!nextProbe || nextProbe.cancelled) continue
    nextProbe.started = true
    activeEncryptionProbeWorkers += 1
    void runEncryptionProbe(nextProbe)
      .catch(() => {
        if (!nextProbe.cancelled) {
          settleEncryptionProbe(nextProbe, false)
        }
      })
      .finally(() => {
        activeEncryptionProbeWorkers -= 1
        pumpEncryptionProbeQueue()
      })
  }
}

function subscribeEncryptionProbe(file: File): {
  promise: Promise<boolean>
  unsubscribe: () => void
} {
  const cached = encryptionResultCache.get(file)
  if (cached) {
    return { promise: cached, unsubscribe: () => {} }
  }

  let probe = inFlightEncryptionProbes.get(file)
  if (!probe || probe.cancelled) {
    let resolveProbe!: (encrypted: boolean) => void
    const promise = new Promise<boolean>((resolve) => {
      resolveProbe = resolve
    })
    probe = {
      file,
      refCount: 0,
      cancelled: false,
      started: false,
      cacheEntry: null,
      promise,
      resolve: resolveProbe,
    }
    inFlightEncryptionProbes.set(file, probe)
    encryptionProbeQueue.push(probe)
    pumpEncryptionProbeQueue()
  }

  probe.refCount += 1
  let released = false
  const activeProbe = probe
  return {
    promise: activeProbe.promise,
    unsubscribe: () => {
      if (released) return
      released = true
      activeProbe.refCount = Math.max(0, activeProbe.refCount - 1)
      if (activeProbe.refCount > 0 || activeProbe.cancelled) {
        return
      }
      activeProbe.cancelled = true
      if (inFlightEncryptionProbes.get(activeProbe.file) === activeProbe) {
        inFlightEncryptionProbes.delete(activeProbe.file)
      }
      if (!activeProbe.started) {
        const idx = encryptionProbeQueue.indexOf(activeProbe)
        if (idx !== -1) {
          encryptionProbeQueue.splice(idx, 1)
        }
      }
      if (activeProbe.cacheEntry) {
        const entry = activeProbe.cacheEntry
        activeProbe.cacheEntry = null
        releaseDocument(entry)
      }
    },
  }
}

/**
 * Shared encryption detector for multi-file workspaces (e.g. `/workflows`, batch queue).
 * Probes bounded head/tail PDF byte slices first to classify unencrypted PDFs without
 * loading `pdfjs-dist`, falls back to the shared PDF.js document cache when `/Encrypt`
 * is present or trailer/xref structure cannot be confirmed, keeps active probes alive
 * across `files` array reference updates, and shares settled results via a module-level
 * `WeakMap<File, Promise<boolean>>`.
 */
function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
}

export function usePdfEncryptedFiles(
  files: ReadonlyArray<File>,
  enabled = true,
): ReadonlySet<File> {
  const [encryptedFiles, setEncryptedFiles] = useState<Set<File>>(() => new Set())
  const classifiedRef = useRef<Map<File, ActiveEncryptionRecord>>(new Map())
  const activeProbesRef = useRef<Map<File, HookProbeSubscription>>(new Map())

  useEffect(() => {
    const classified = classifiedRef.current
    const activeProbes = activeProbesRef.current
    const targetFiles = enabled ? new Set(files.filter(isPdfFile)) : new Set<File>()

    for (const [file, sub] of Array.from(activeProbes.entries())) {
      if (!targetFiles.has(file)) {
        sub.cancelled = true
        sub.unsubscribe()
        activeProbes.delete(file)
      }
    }

    let removedAny = false
    for (const file of Array.from(classified.keys())) {
      if (!targetFiles.has(file)) {
        classified.delete(file)
        removedAny = true
      }
    }
    if (removedAny || !enabled) {
      setEncryptedFiles((prev) => {
        if (prev.size === 0) return prev
        let changed = false
        const next = new Set<File>()
        for (const file of prev) {
          if (targetFiles.has(file) && classified.get(file)?.encrypted) {
            next.add(file)
          } else {
            changed = true
          }
        }
        return changed ? next : prev
      })
    }

    if (!enabled) return

    for (const file of targetFiles) {
      if (classified.has(file) || activeProbes.has(file)) continue
      const { promise, unsubscribe } = subscribeEncryptionProbe(file)
      const subscription: HookProbeSubscription = {
        cancelled: false,
        unsubscribe,
      }
      activeProbes.set(file, subscription)

      void promise.then((encrypted) => {
        if (subscription.cancelled) return
        if (activeProbes.get(file) === subscription) {
          activeProbes.delete(file)
        }
        classified.set(file, { encrypted })
        if (encrypted) {
          setEncryptedFiles((prev) => {
            if (prev.has(file)) return prev
            const next = new Set(prev)
            next.add(file)
            return next
          })
        }
      })
    }
  }, [enabled, files])

  useEffect(() => {
    const activeProbes = activeProbesRef.current
    return () => {
      for (const sub of activeProbes.values()) {
        sub.cancelled = true
        sub.unsubscribe()
      }
      activeProbes.clear()
    }
  }, [])

  return encryptedFiles
}
