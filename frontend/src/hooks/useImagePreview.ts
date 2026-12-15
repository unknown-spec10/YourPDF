'use client'

import { useCallback, useEffect, useState } from 'react'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { API_URL, apiKeyHeaders, withBusyRetry } from '@/lib/api'

export interface ImageDimensions {
  width: number
  height: number
}

export interface UseImagePreviewOptions {
  /** Allow falling back to `POST /api/v1/image/preview` when native `<img>` decode fails. */
  enableServerFallback?: boolean
}

export type ImagePreviewStatus =
  | 'idle'
  | 'loading-native'
  | 'loading-server'
  | 'ready'
  | 'unavailable'

export interface UseImagePreviewResult {
  /** Explicit preview lifecycle state. */
  status: ImagePreviewStatus
  /** Object URL ready for `<img src>`, or `null` while loading / unavailable. */
  src: string | null
  /** True while creating an object URL or fetching a server-rendered preview. */
  isLoading: boolean
  /** True when both native rendering and server preview fallback failed. */
  isFallbackUnavailable: boolean
  /** True if the active preview came from the server fallback endpoint. */
  isServerPreview: boolean
  /** Original EXIF-oriented dimensions reported by the server preview endpoint, if used. */
  originalDimensions: ImageDimensions | null
  /** Human-readable format label (e.g. `HEIC`, `AVIF`) for fallback badges. */
  formatLabel: string
  /** Optional diagnostic reason when `status === 'unavailable'`. */
  errorReason?: string
  /** Attach to `<img onError={handleImageError} />`. */
  handleImageError: () => void
  /** Re-trigger `/api/v1/image/preview` for the active file without re-selecting it. */
  retry: () => void
  /** False when retry is a no-op (server fallback disabled or no active file). */
  canRetry: boolean
}

interface ServerPreviewState {
  forFile: Blob | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  url: string | null
  originalDimensions: ImageDimensions | null
  errorReason?: string
}

const MIME_TO_FALLBACK_FILENAME: Record<string, string> = {
  'image/heic': 'preview.heic',
  'image/heic-sequence': 'preview.heic',
  'image/x-heic': 'preview.heic',
  'image/heif': 'preview.heif',
  'image/heif-sequence': 'preview.heif',
  'image/x-heif': 'preview.heif',
  'image/avif': 'preview.avif',
  'image/tiff': 'preview.tiff',
  'image/bmp': 'preview.bmp',
  'image/webp': 'preview.webp',
  'image/png': 'preview.png',
  'image/jpeg': 'preview.jpg',
  'image/gif': 'preview.gif',
}

function filenameForBlob(blob: Blob): string {
  if ('name' in blob && typeof (blob as File).name === 'string' && (blob as File).name) {
    return (blob as File).name
  }
  const mime = (blob.type || '').split(';')[0].trim().toLowerCase()
  return MIME_TO_FALLBACK_FILENAME[mime] ?? 'preview.heic'
}

export function formatLabelForBlob(blob: Blob | null | undefined): string {
  if (!blob) return 'IMAGE'
  if ('name' in blob && typeof (blob as File).name === 'string') {
    const ext = (blob as File).name.split('.').pop()?.trim().toUpperCase()
    if (ext && ext.length <= 5) return ext
  }
  const mime = (blob.type || '').split(';')[0].trim().toLowerCase()
  if (mime.includes('heic')) return 'HEIC'
  if (mime.includes('heif')) return 'HEIF'
  if (mime.includes('avif')) return 'AVIF'
  if (mime.includes('tiff')) return 'TIFF'
  return 'IMAGE'
}

function parseHeaderPositiveInt(value: string | null): number | null {
  if (!value) return null
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * Browser-safe image preview hook.
 *
 * Uses a local object URL first (zero network overhead for Safari HEIC and standard formats).
 * When a browser cannot natively decode the image (e.g. Chrome/Firefox/Edge on HEIC/HEIF),
 * `handleImageError` triggers a bounded server preview fetch (`POST /api/v1/image/preview`)
 * that returns a <=1600 px JPEG/PNG plus `X-Original-Width` / `X-Original-Height` headers.
 */
export function useImagePreview(
  file: Blob | null | undefined,
  options: UseImagePreviewOptions = {},
): UseImagePreviewResult {
  const { enableServerFallback = true } = options
  const nativeUrl = useObjectUrl(file)
  const [fallbackFor, setFallbackFor] = useState<Blob | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [serverState, setServerState] = useState<ServerPreviewState>({
    forFile: null,
    status: 'idle',
    url: null,
    originalDimensions: null,
    errorReason: undefined,
  })

  const needsServerFallback = Boolean(file && fallbackFor === file)
  const activeServer: ServerPreviewState =
    serverState.forFile === file
      ? serverState
      : { forFile: null, status: 'idle', url: null, originalDimensions: null, errorReason: undefined }

  const handleImageError = useCallback(() => {
    if (!file) return
    if (activeServer.status === 'ready') {
      // Even the server preview image failed to load — surface fallback card.
      setServerState((prev) =>
        prev.forFile === file
          ? {
              ...prev,
              status: 'error',
              url: null,
              errorReason: 'Browser could not render server preview',
            }
          : prev,
      )
      return
    }
    setFallbackFor(file)
  }, [file, activeServer.status])

  const canRetry = enableServerFallback && Boolean(file)

  const retry = useCallback(() => {
    if (!file || !enableServerFallback) return
    setFallbackFor(file)
    setServerState({
      forFile: file,
      status: 'loading',
      url: null,
      originalDimensions: null,
      errorReason: undefined,
    })
    setRetryCount((count) => count + 1)
  }, [file, enableServerFallback])

  useEffect(() => {
    if (!file || !needsServerFallback) return

    if (!enableServerFallback) {
      return
    }

    const controller = new AbortController()
    let createdUrl: string | null = null

    const run = async () => {
      setServerState({
        forFile: file,
        status: 'loading',
        url: null,
        originalDimensions: null,
        errorReason: undefined,
      })
      try {
        const response = await withBusyRetry(() => {
          const form = new FormData()
          form.append('file', file, filenameForBlob(file))
          return fetch(`${API_URL}/api/v1/image/preview`, {
            method: 'POST',
            body: form,
            signal: controller.signal,
            headers: apiKeyHeaders(),
          })
        }, controller.signal)

        if (!response.ok) {
          throw new Error(`Preview failed with status ${response.status}`)
        }

        const origW = parseHeaderPositiveInt(response.headers.get('X-Original-Width'))
        const origH = parseHeaderPositiveInt(response.headers.get('X-Original-Height'))
        const blob = await response.blob()
        if (controller.signal.aborted) return

        createdUrl = URL.createObjectURL(blob)
        setServerState({
          forFile: file,
          status: 'ready',
          url: createdUrl,
          originalDimensions: origW && origH ? { width: origW, height: origH } : null,
          errorReason: undefined,
        })
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return
        }
        const errorReason = err instanceof Error ? err.message : 'Preview request failed'
        setServerState({
          forFile: file,
          status: 'error',
          url: null,
          originalDimensions: null,
          errorReason,
        })
      }
    }

    void run()

    return () => {
      controller.abort()
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [file, needsServerFallback, enableServerFallback, retryCount])

  const formatLabel = formatLabelForBlob(file)

  if (!file) {
    return {
      status: 'idle',
      src: null,
      isLoading: false,
      isFallbackUnavailable: false,
      isServerPreview: false,
      originalDimensions: null,
      formatLabel,
      errorReason: undefined,
      handleImageError,
      retry,
      canRetry,
    }
  }

  if (needsServerFallback) {
    if (!enableServerFallback || activeServer.status === 'error') {
      return {
        status: 'unavailable',
        src: null,
        isLoading: false,
        isFallbackUnavailable: true,
        isServerPreview: false,
        originalDimensions: null,
        formatLabel,
        errorReason: !enableServerFallback
          ? 'Server preview fallback is disabled'
          : activeServer.errorReason,
        handleImageError,
        retry,
      canRetry,
      }
    }
    if (activeServer.status === 'ready' && activeServer.url) {
      return {
        status: 'ready',
        src: activeServer.url,
        isLoading: false,
        isFallbackUnavailable: false,
        isServerPreview: true,
        originalDimensions: activeServer.originalDimensions,
        formatLabel,
        errorReason: undefined,
        handleImageError,
        retry,
      canRetry,
      }
    }
    return {
      status: 'loading-server',
      src: null,
      isLoading: true,
      isFallbackUnavailable: false,
      isServerPreview: false,
      originalDimensions: null,
      formatLabel,
      errorReason: undefined,
      handleImageError,
      retry,
      canRetry,
    }
  }

  return {
    status: nativeUrl ? 'ready' : 'loading-native',
    src: nativeUrl,
    isLoading: !nativeUrl,
    isFallbackUnavailable: false,
    isServerPreview: false,
    originalDimensions: null,
    formatLabel,
    errorReason: undefined,
    handleImageError,
    retry,
    canRetry,
  }
}
