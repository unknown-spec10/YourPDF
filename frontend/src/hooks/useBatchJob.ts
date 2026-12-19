'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AsyncZippable, Zippable } from 'fflate'

import {
  API_URL,
  apiKeyHeaders,
  parseFilenameFromDisposition,
  withBusyRetry,
} from '@/lib/api'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'
import { outputFileName } from '@/lib/filenames'
import {
  BATCH_CONCURRENCY,
  MAX_BATCH_FILES,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
} from '@/lib/limits'

export type BatchItemStatus = 'queued' | 'processing' | 'done' | 'error' | 'cancelled'

export interface BatchItem {
  id: string
  file: File
  status: BatchItemStatus
  resultBlob?: Blob
  /** Text result for JSON endpoints such as PDF→Markdown without images. */
  resultText?: string
  downloadName?: string
  /** Object URL for the individual download button. Revoked on remove/reset. */
  downloadUrl?: string
  notice?: string
  /** Stable code for `notice` (`X-Job-Code`); branch on this, never on the prose. */
  noticeCode?: string | null
  error?: string
  /** Machine-readable error code from the server (e.g. `ENCRYPTED_PDF`), if any. */
  errorCode?: string | null
}

type BatchAccept = Record<string, readonly string[]>

export interface BatchFormContext {
  /** Position of this file in the ordered batch queue. */
  index: number
  /** Ordered files in the queue when this item began processing. */
  files: readonly File[]
  /** Aborted when the batch or this item is cancelled. */
  signal: AbortSignal
}

export interface BatchConfig {
  endpoint: string
  buildFormData: (file: File, context: BatchFormContext) => FormData | Promise<FormData>
  /** Defaults to BATCH_CONCURRENCY. Light tools pass LIGHT_BATCH_CONCURRENCY. */
  concurrency?: number
  /** Name for a JSON result (PDF→Markdown). Falls back to `<operation>_<stem>.md`. */
  jsonName?: (file: File) => string
  /** Operation prefix used only when a response has no Content-Disposition. */
  operation?: string
  /** Optional MIME/extension allow-list (same shape as react-dropzone `Accept`). */
  accept?: BatchAccept
}

/**
 * The resolved config for one run. `start()` copies `BatchConfig` into this once, so a setting
 * changed while files are still queued cannot leak into the rest of that run.
 */
interface RunConfig {
  endpoint: string
  buildFormData: (file: File, context: BatchFormContext) => FormData | Promise<FormData>
  concurrency: number
  jsonName?: (file: File) => string
  operation: string
  accept?: BatchAccept
}

export interface BatchSummary {
  total: number
  done: number
  failed: number
  queued: number
  processing: number
  cancelled: number
}

interface AddFilesResult {
  added: number
  rejected: number
  message: string | null
}

/** What `useBatchJob` returns — the shape the batch workspace and the shell share. */
export interface BatchJob {
  items: BatchItem[]
  isRunning: boolean
  isZipping: boolean
  summary: BatchSummary
  downloadedIds: ReadonlySet<string>
  markDownloaded: (ids: string[]) => void
  undownloadedDoneCount: number
  hasUnprotectedResults: boolean
  zipError: string | null
  clearZipError: () => void
  addFiles: (incoming: File[]) => AddFilesResult
  removeFile: (id: string) => void
  replaceFile: (id: string, file: File) => void
  start: () => Promise<void>
  retryFailed: () => Promise<void>
  retryItems: (ids: string[]) => Promise<void>
  retryItem: (id: string) => Promise<void>
  rerunAll: () => Promise<void>
  cancel: () => void
  downloadAllZip: (zipName: string) => Promise<boolean>
  reset: () => void
  addMessage: string | null
}

const ZIP_ERROR_MESSAGE =
  'Could not create the ZIP archive in your browser. Download each finished file below instead.'

function matchesBatchAccept(file: File, accept: BatchAccept): boolean {
  const dot = file.name.lastIndexOf('.')
  const extension = dot > 0 ? file.name.slice(dot).toLowerCase() : ''
  return Object.entries(accept).some(([mime, patterns]) => {
    const list: readonly string[] = Array.isArray(patterns) ? patterns : [patterns]
    if (extension && list.some((pattern) => pattern.toLowerCase() === extension)) return true
    if (mime.endsWith('/*')) return file.type.startsWith(mime.slice(0, -1))
    return file.type === mime
  })
}

function formatAcceptedTypes(accept: BatchAccept): string {
  const values = Object.values(accept).flat()
  const extensions = values.filter((value) => value.startsWith('.'))
  return (extensions.length ? extensions : values).join(', ').toUpperCase()
}

const MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
}

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function signature(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError'
}

export class BatchItemError extends Error {
  readonly code: string | null

  constructor(message: string, code: string | null) {
    super(message)
    this.code = code
  }
}

function extensionFor(contentType: string): string {
  return MIME_EXTENSIONS[contentType.split(';')[0].trim().toLowerCase()] ?? '.bin'
}

const COMPRESSIBLE_EXTENSIONS = ['.md', '.txt', '.json', '.svg', '.xml', '.html', '.htm'] as const

/**
 * Store already-compressed outputs (PDF, Office, raster images, ZIP) at level 0 and deflate
 * compressible text outputs (.md, .txt, .json, .svg, .xml, .html, text/*, application/json)
 * at level 6. SVG is XML text (image/svg+xml is not text/*), so it needs the extension check.
 */
export function zipLevelForFilename(name: string, mimeType: string): 0 | 6 {
  const lowerName = name.trim().toLowerCase()
  if (COMPRESSIBLE_EXTENSIONS.some((ext) => lowerName.endsWith(ext))) {
    return 6
  }
  const normalizedMime = mimeType.split(';')[0].trim().toLowerCase()
  if (normalizedMime.startsWith('text/') || normalizedMime === 'application/json') {
    return 6
  }
  return 0
}

/** `report.pdf`, `report.pdf` → `report.pdf`, `report (1).pdf`. */
export function dedupeFilename(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name)
    return name
  }
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  let index = 1
  let candidate = `${stem} (${index})${extension}`
  while (used.has(candidate)) {
    index += 1
    candidate = `${stem} (${index})${extension}`
  }
  used.add(candidate)
  return candidate
}

export function useBatchJob({
  endpoint,
  buildFormData,
  concurrency = BATCH_CONCURRENCY,
  jsonName,
  operation = 'batch',
  accept,
}: BatchConfig): BatchJob {
  const [items, setItems] = useState<BatchItem[]>([])
  const [isRunning, setIsRunning] = useState(false)
  const [isZipping, setIsZipping] = useState(false)
  const [addMessage, setAddMessage] = useState<string | null>(null)
  const [zipError, setZipError] = useState<string | null>(null)
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(() => new Set())
  const itemsRef = useRef<BatchItem[]>(items)
  const runningRef = useRef(false)
  const zippingRef = useRef(false)
  const cancelledRef = useRef(false)
  const runTokenRef = useRef(0)
  const controllersRef = useRef(new Map<string, AbortController>())
  // Latest render's config, so `start` can stay identity-stable. It is read exactly once, when a
  // run begins (see `start`); `processItem` uses that run's snapshot, never this ref.
  const configRef = useRef<RunConfig>({
    endpoint,
    buildFormData,
    concurrency,
    jsonName,
    operation,
    accept,
  })

  useEffect(() => {
    configRef.current = { endpoint, buildFormData, concurrency, jsonName, operation, accept }
  }, [endpoint, buildFormData, concurrency, jsonName, operation, accept])

  const markDownloaded = useCallback((ids: string[]) => {
    if (ids.length === 0) return
    setDownloadedIds((prev) => {
      let changed = false
      for (const id of ids) {
        if (!prev.has(id)) {
          changed = true
          break
        }
      }
      if (!changed) return prev
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }, [])

  const clearZipError = useCallback(() => {
    setZipError(null)
  }, [])

  const commit = useCallback((updater: (current: BatchItem[]) => BatchItem[]) => {
    const next = updater(itemsRef.current)
    itemsRef.current = next
    setItems(next)
  }, [])

  const revoke = useCallback((item: BatchItem) => {
    if (!item.downloadUrl) return
    try {
      URL.revokeObjectURL(item.downloadUrl)
    } catch {
      /* object URLs may already be gone after a test reset */
    }
  }, [])

  useEffect(() => {
    const controllers = controllersRef.current
    return () => {
      runTokenRef.current += 1
      cancelledRef.current = true
      controllers.forEach((controller) => controller.abort())
      controllers.clear()
      itemsRef.current.forEach((item) => {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl)
      })
    }
  }, [])

  const addFiles = useCallback(
    (incoming: File[]): AddFilesResult => {
      if (runningRef.current) {
        const message = 'Wait for the current batch to finish, or cancel it before adding files.'
        setAddMessage(message)
        return { added: 0, rejected: incoming.length, message }
      }

      const activeAccept = configRef.current.accept
      const current = itemsRef.current
      const seen = new Set(current.map((item) => signature(item.file)))
      const next = [...current]
      let added = 0
      let invalidType = 0
      let firstInvalidName: string | null = null
      let overCap = 0
      let tooLarge = 0
      let duplicates = 0

      for (const file of incoming) {
        if (activeAccept && !matchesBatchAccept(file, activeAccept)) {
          invalidType += 1
          if (firstInvalidName === null) firstInvalidName = file.name
          continue
        }
        const fileSignature = signature(file)
        if (seen.has(fileSignature)) {
          duplicates += 1
          continue
        }
        if (next.length >= MAX_BATCH_FILES) {
          overCap += 1
          continue
        }
        if (file.size > MAX_FILE_SIZE_BYTES) {
          tooLarge += 1
          continue
        }
        seen.add(fileSignature)
        next.push({ id: newId(), file, status: 'queued' })
        added += 1
      }

      if (added > 0) commit(() => next)

      const parts: string[] = []
      if (added > 0) parts.push(`Added ${added} file${added === 1 ? '' : 's'}.`)
      if (invalidType > 0 && activeAccept) {
        const supported = formatAcceptedTypes(activeAccept)
        parts.push(
          `${invalidType} file${invalidType === 1 ? '' : 's'} not added${
            invalidType === 1 && firstInvalidName ? ` (${firstInvalidName})` : ''
          } — only ${supported} files are supported.`,
        )
      }
      if (overCap > 0) {
        parts.push(
          `Only ${MAX_BATCH_FILES} files fit in one batch; ${overCap === 1 ? '1 was' : `${overCap} were`} not added.`,
        )
      }
      if (tooLarge > 0) {
        parts.push(
          `${tooLarge} file${tooLarge === 1 ? ' is' : 's are'} over the ${MAX_FILE_SIZE_MB} MB per-file limit.`,
        )
      }
      if (duplicates > 0) {
        parts.push(`${duplicates} duplicate file${duplicates === 1 ? '' : 's'} ignored.`)
      }
      const message = parts.length ? parts.join(' ') : null
      setAddMessage(message)
      return { added, rejected: invalidType + overCap + tooLarge, message }
    },
    [commit],
  )

  const removeFile = useCallback(
    (id: string) => {
      const target = itemsRef.current.find((item) => item.id === id)
      if (!target || target.status === 'processing') return
      revoke(target)
      setDownloadedIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      commit((current) => current.filter((item) => item.id !== id))
    },
    [commit, revoke],
  )

  const replaceFile = useCallback(
    (id: string, nextFile: File) => {
      const target = itemsRef.current.find((item) => item.id === id)
      if (!target || target.status === 'processing') return
      if (runningRef.current && target.status !== 'queued') return
      revoke(target)
      setDownloadedIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      setZipError(null)
      setAddMessage(null)
      commit((current) =>
        current.map((item) =>
          item.id === id ? { id: item.id, file: nextFile, status: 'queued' } : item,
        ),
      )
    },
    [commit, revoke],
  )

  const processItem = useCallback(
    async (id: string, token: number, config: RunConfig) => {
      const item = itemsRef.current.find((candidate) => candidate.id === id)
      if (!item || item.status !== 'queued' || token !== runTokenRef.current) return

      const controller = new AbortController()
      controllersRef.current.set(id, controller)

      const markCancelled = () => {
        if (controllersRef.current.get(id) !== controller) return
        commit((current) =>
          current.map((candidate) =>
            candidate.id === id
              ? { ...candidate, status: 'cancelled', error: undefined, errorCode: null }
              : candidate,
          ),
        )
      }
      commit((current) =>
        current.map((candidate) =>
          candidate.id === id
            ? {
                ...candidate,
                status: 'processing',
                error: undefined,
                errorCode: null,
                notice: undefined,
                noticeCode: null,
                resultBlob: undefined,
                resultText: undefined,
                downloadName: undefined,
                downloadUrl: undefined,
              }
            : candidate,
        ),
      )

      try {
        const queueSnapshot = itemsRef.current
        const queueFiles = queueSnapshot.map((candidate) => candidate.file)
        const queueIndex = Math.max(
          0,
          queueSnapshot.findIndex((candidate) => candidate.id === id),
        )
        const response = await withBusyRetry(async () => {
          const body = await config.buildFormData(item.file, {
            index: queueIndex,
            files: queueFiles,
            signal: controller.signal,
          })
          if (controller.signal.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError')
          }
          return fetch(`${API_URL}${config.endpoint}`, {
            method: 'POST',
            body,
            signal: controller.signal,
            headers: { ...apiKeyHeaders(), 'X-Batch-Job': 'true' },
          })
        }, controller.signal)

        if (!response.ok) {
          const { message, code } = await parseJobError(response)
          throw new BatchItemError(message, code)
        }

        if (token !== runTokenRef.current) return

        const notice = response.headers.get('x-job-notice') ?? undefined
        const noticeCode = response.headers.get('x-job-code')
        const contentType = response.headers.get('content-type') ?? ''
        let resultBlob: Blob
        let resultText: string | undefined
        let downloadName: string

        if (contentType.includes('application/json')) {
          const data = (await response.json()) as Record<string, unknown>
          const isMarkdown = typeof data.markdown === 'string'
          const isText = !isMarkdown && typeof data.text === 'string'
          resultText = isMarkdown
            ? (data.markdown as string)
            : isText
              ? (data.text as string)
              : JSON.stringify(data, null, 2)
          resultBlob = new Blob([resultText], {
            type: isMarkdown
              ? 'text/markdown;charset=utf-8'
              : isText
                ? 'text/plain;charset=utf-8'
                : 'application/json;charset=utf-8',
          })
          downloadName =
            config.jsonName?.(item.file) ??
            outputFileName(
              config.operation,
              item.file.name,
              isMarkdown ? '.md' : isText ? '.txt' : '.json',
            )
        } else {
          resultBlob = await response.blob()
          downloadName =
            parseFilenameFromDisposition(response.headers.get('content-disposition')) ??
            outputFileName(config.operation, item.file.name, extensionFor(contentType))
        }

        if (controller.signal.aborted || token !== runTokenRef.current) {
          markCancelled()
          return
        }

        const downloadUrl = URL.createObjectURL(resultBlob)
        commit((current) =>
          current.map((candidate) =>
            candidate.id === id
              ? {
                  ...candidate,
                  status: 'done',
                  resultBlob,
                  resultText,
                  downloadName,
                  downloadUrl,
                  notice,
                  noticeCode,
                }
              : candidate,
          ),
        )
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) {
          markCancelled()
        } else if (token === runTokenRef.current) {
          const message =
            error instanceof BatchItemError
              ? error.message || 'This file could not be processed.'
              : networkErrorMessage()
          const errorCode = error instanceof BatchItemError ? error.code : null
          commit((current) =>
            current.map((candidate) =>
              candidate.id === id
                ? { ...candidate, status: 'error', error: message, errorCode }
                : candidate,
            ),
          )
        }
      } finally {
        if (controllersRef.current.get(id) === controller) {
          controllersRef.current.delete(id)
        }
      }
    },
    [commit],
  )

  const start = useCallback(async () => {
    if (runningRef.current) return
    const runnable = itemsRef.current.filter(
      (item) => item.status === 'queued' || item.status === 'cancelled',
    )
    if (runnable.length === 0) return

    if (runnable.some((item) => item.status === 'cancelled')) {
      commit((current) =>
        current.map((item) =>
          item.status === 'cancelled'
            ? {
                ...item,
                status: 'queued',
                error: undefined,
                errorCode: null,
                notice: undefined,
                noticeCode: null,
              }
            : item,
        ),
      )
    }

    // Settings snapshot for this run. Pages rebuild `buildFormData` from live state on every
    // render, so without this copy a slider moved mid-batch would change the files that have not
    // started yet, despite the UI promising "settings apply to every file".
    const run: RunConfig = { ...configRef.current }

    const token = ++runTokenRef.current
    cancelledRef.current = false
    runningRef.current = true
    setIsRunning(true)
    setAddMessage(null)
    setZipError(null)

    const workerCount = Math.max(1, Math.min(run.concurrency, runnable.length))
    const worker = async () => {
      while (!cancelledRef.current && token === runTokenRef.current) {
        const next = itemsRef.current.find((item) => item.status === 'queued')
        if (!next) return
        await processItem(next.id, token, run)
      }
    }

    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    } finally {
      if (token === runTokenRef.current) {
        runningRef.current = false
        setIsRunning(false)
      }
    }
  }, [commit, processItem])

  const retryFailed = useCallback(async () => {
    if (runningRef.current) return
    if (!itemsRef.current.some((item) => item.status === 'error')) return
    setZipError(null)
    commit((current) =>
      current.map((item) =>
        item.status === 'error'
          ? {
              ...item,
              status: 'queued',
              error: undefined,
              errorCode: null,
              notice: undefined,
              noticeCode: null,
            }
          : item,
      ),
    )
    await start()
  }, [commit, start])

  const retryItems = useCallback(
    async (ids: string[]) => {
      if (runningRef.current) return
      const requestedIds = new Set(ids)
      if (requestedIds.size === 0) return

      const targetIds = itemsRef.current
        .filter(
          (item) =>
            requestedIds.has(item.id) &&
            (item.status === 'error' || item.status === 'queued'),
        )
        .map((item) => item.id)
      if (targetIds.length === 0) return

      const targetSet = new Set(targetIds)

      setZipError(null)
      setAddMessage(null)
      setDownloadedIds((prev) => {
        let changed = false
        for (const id of targetIds) {
          if (prev.has(id)) {
            changed = true
            break
          }
        }
        if (!changed) return prev
        const next = new Set(prev)
        for (const id of targetIds) next.delete(id)
        return next
      })
      commit((current) =>
        current.map((item) =>
          targetSet.has(item.id)
            ? {
                ...item,
                status: 'queued',
                error: undefined,
                errorCode: null,
                notice: undefined,
                noticeCode: null,
              }
            : item,
        ),
      )

      const run: RunConfig = { ...configRef.current }
      // Safe only because the runningRef guard above returns while a run is active:
      // this bump silently invalidates any prior run token.
      const token = ++runTokenRef.current
      cancelledRef.current = false
      runningRef.current = true
      setIsRunning(true)

      let cursor = 0
      const workerCount = Math.max(1, Math.min(run.concurrency, targetIds.length))
      const worker = async () => {
        while (!cancelledRef.current && token === runTokenRef.current) {
          const nextId = targetIds[cursor]
          if (nextId === undefined) return
          cursor += 1
          await processItem(nextId, token, run)
        }
      }

      try {
        await Promise.all(Array.from({ length: workerCount }, () => worker()))
      } finally {
        if (token === runTokenRef.current) {
          runningRef.current = false
          setIsRunning(false)
        }
      }
    },
    [commit, processItem],
  )

  const retryItem = useCallback(
    async (id: string) => {
      await retryItems([id])
    },
    [retryItems],
  )

  const rerunAll = useCallback(async () => {
    if (runningRef.current) return
    const rerunnable = itemsRef.current.some(
      (item) => item.status === 'done' || item.status === 'error' || item.status === 'cancelled',
    )
    if (!rerunnable) return
    setZipError(null)
    setDownloadedIds(new Set())
    commit((current) =>
      current.map((item) => {
        if (item.status === 'done' || item.status === 'error' || item.status === 'cancelled') {
          revoke(item)
          return { id: item.id, file: item.file, status: 'queued' }
        }
        return item
      }),
    )
    await start()
  }, [commit, revoke, start])

  const cancel = useCallback(() => {
    cancelledRef.current = true
    runTokenRef.current += 1
    controllersRef.current.forEach((controller) => controller.abort())
    controllersRef.current.clear()
    commit((current) =>
      current.map((item) =>
        item.status === 'queued' || item.status === 'processing'
          ? { ...item, status: 'cancelled', error: undefined, errorCode: null }
          : item,
      ),
    )
    runningRef.current = false
    setIsRunning(false)
  }, [commit])

  const downloadAllZip = useCallback(
    async (zipName: string) => {
      if (zippingRef.current) return false
      const done = itemsRef.current.filter(
        (item) => item.status === 'done' && item.resultBlob,
      )
      if (done.length === 0) return false

      zippingRef.current = true
      setIsZipping(true)
      setZipError(null)
      try {
        const entries: AsyncZippable = {}
        const used = new Set<string>()
        for (const item of done) {
          const resultBlob = item.resultBlob!
          const original =
            item.downloadName ??
            outputFileName('batch', item.file.name, extensionFor(resultBlob.type))
          const name = dedupeFilename(original, used)
          const bytes = new Uint8Array(await resultBlob.arrayBuffer())
          entries[name] = [bytes, { level: zipLevelForFilename(name, resultBlob.type) }]
        }

        // Async worker zip first; if workers are unavailable/blocked (older Safari,
        // strict CSP worker-src, spawn failure) fall back to synchronous zip on the
        // main thread rather than failing the download silently — it may block
        // briefly, but zipSync always worked. If even that fails, report failure
        // via the existing boolean contract instead of rejecting into the toolbar.
        let archive: Uint8Array<ArrayBuffer>
        try {
          const fflate = await import('fflate')
          try {
            archive = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
              fflate.zip(entries, (err, data) => {
                if (err) reject(err)
                else resolve(data as Uint8Array<ArrayBuffer>)
              })
            })
          } catch {
            // Entries only ever hold [bytes, { level }] tuples (see above), which
            // is exactly the sync Zippable shape at runtime.
            archive = fflate.zipSync(entries as unknown as Zippable)
          }
        } catch {
          setZipError(ZIP_ERROR_MESSAGE)
          return false
        }

        const blob = new Blob([archive], { type: 'application/zip' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = zipName
        link.style.display = 'none'
        document.body.appendChild(link)
        link.click()
        link.remove()
        // Revoke after the click has been dispatched; revoking synchronously can race Safari.
        window.setTimeout(() => URL.revokeObjectURL(url), 0)
        markDownloaded(done.map((item) => item.id))
        return true
      } catch {
        setZipError(ZIP_ERROR_MESSAGE)
        return false
      } finally {
        zippingRef.current = false
        setIsZipping(false)
      }
    },
    [markDownloaded],
  )

  const reset = useCallback(() => {
    runTokenRef.current += 1
    cancelledRef.current = true
    controllersRef.current.forEach((controller) => controller.abort())
    controllersRef.current.clear()
    itemsRef.current.forEach(revoke)
    commit(() => [])
    setAddMessage(null)
    setZipError(null)
    setDownloadedIds(new Set())
    runningRef.current = false
    setIsRunning(false)
  }, [commit, revoke])

  const summary = useMemo<BatchSummary>(() => {
    let done = 0
    let failed = 0
    let queued = 0
    let processing = 0
    let cancelled = 0
    for (const item of items) {
      if (item.status === 'done') done += 1
      else if (item.status === 'error') failed += 1
      else if (item.status === 'queued') queued += 1
      else if (item.status === 'processing') processing += 1
      else if (item.status === 'cancelled') cancelled += 1
    }
    return { total: items.length, done, failed, queued, processing, cancelled }
  }, [items])

  const undownloadedDoneCount = useMemo(
    () => items.filter((item) => item.status === 'done' && !downloadedIds.has(item.id)).length,
    [items, downloadedIds],
  )

  const hasUnprotectedResults = isRunning || undownloadedDoneCount > 0

  return useMemo<BatchJob>(
    () => ({
      items,
      isRunning,
      isZipping,
      summary,
      downloadedIds,
      markDownloaded,
      undownloadedDoneCount,
      hasUnprotectedResults,
      zipError,
      clearZipError,
      addFiles,
      removeFile,
      replaceFile,
      start,
      retryFailed,
      retryItems,
      retryItem,
      rerunAll,
      cancel,
      downloadAllZip,
      reset,
      addMessage,
    }),
    [
      items,
      isRunning,
      isZipping,
      summary,
      downloadedIds,
      markDownloaded,
      undownloadedDoneCount,
      hasUnprotectedResults,
      zipError,
      clearZipError,
      addFiles,
      removeFile,
      replaceFile,
      start,
      retryFailed,
      retryItems,
      retryItem,
      rerunAll,
      cancel,
      downloadAllZip,
      reset,
      addMessage,
    ],
  )
}
