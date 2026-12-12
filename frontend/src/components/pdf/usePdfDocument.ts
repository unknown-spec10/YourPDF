'use client'

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'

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

type PdfjsModule = typeof import('pdfjs-dist')

// PDF.js is ~440 KB. Pages import this hook at first paint (compare opens with two empty
// document handles), so the library is fetched only when a file actually has to be parsed.
// The promise is cached: two files, or two components, share one load.
let pdfjsPromise: Promise<PdfjsModule> | null = null

function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsPromise ??= import('pdfjs-dist').then((module) => {
    // Same worker URL as `lib/pdfjs`; set here so this chunk stays self-contained.
    module.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
    return module
  })
  return pdfjsPromise
}

/**
 * Load a PDF once and expose it to any number of page components.
 *
 * `PdfCanvasViewer` uses this for a single scroll view; the compare page uses the same
 * document handle to render two aligned columns without parsing either file twice.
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
    let loadingTask: ReturnType<PdfjsModule['getDocument']> | null = null
    setLoading(true)
    setError(null)
    setDoc(null)
    setPageCount(0)

    const load = async () => {
      const { getDocument } = await loadPdfjs()
      if (cancelled) return
      if (typeof source === 'string') {
        loadingTask = getDocument({ url: source })
      } else {
        const data = new Uint8Array(await source.arrayBuffer())
        if (cancelled) return
        loadingTask = getDocument({ data })
      }
      const loaded = await loadingTask.promise
      if (cancelled) return
      setDoc(loaded)
      setPageCount(loaded.numPages)
      loadedCallback.current?.(loaded.numPages)
      setLoading(false)
    }
    load().catch((reason) => {
      if (!cancelled) {
        setError((reason as Error)?.message || 'Could not open this PDF.')
        setLoading(false)
      }
    })

    return () => {
      cancelled = true
      void loadingTask?.destroy()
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

interface CacheEntry {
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
  const cacheRef = useRef<Map<string, CacheEntry>>(new Map())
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
      const record: CacheEntry = {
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
