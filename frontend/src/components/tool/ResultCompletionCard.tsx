'use client'

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { Check, Download, Eye, Pencil, Share2, SlidersHorizontal } from 'lucide-react'

import AlertBanner from '@/components/tool/AlertBanner'
import ChainBar, { type ZipChainState } from '@/components/tool/ChainBar'
import { blobToFile } from '@/lib/chainHandoff'
import { buildEditedFileName, splitFileName } from '@/lib/filenames'
import { MAX_FILE_SIZE_BYTES } from '@/lib/limits'

const BLOB_MIME_EXTENSIONS: Record<string, string> = {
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
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
}

function inferExtensionFromMime(mime?: string | null): string {
  const normalized = (mime ?? '').split(';')[0].trim().toLowerCase()
  return BLOB_MIME_EXTENSIONS[normalized] ?? ''
}

export interface UseEditableFileNameOptions {
  downloadUrl: string | null | undefined
  fileName: string | null | undefined
  mimeType?: string | null
  fallbackStem?: string
  fallbackExtension?: string
}

export interface UseEditableFileNameResult {
  currentStem: string
  extension: string
  resolvedFileName: string
  setStem: (value: string) => void
  resetStem: () => void
}

/**
 * Tracks a user-editable output filename stem keyed to the active result URL + server filename,
 * preserving the locked extension via `splitFileName` and `buildEditedFileName`.
 */
export function useEditableFileName({
  downloadUrl,
  fileName,
  mimeType,
  fallbackStem = 'yourpdf-result',
  fallbackExtension,
}: UseEditableFileNameOptions): UseEditableFileNameResult {
  const [customStem, setCustomStem] = useState<{ key: string; value: string } | null>(null)
  const fileKey = `${downloadUrl ?? ''}|${fileName ?? ''}`
  const { stem: defaultStem, extension } = useMemo(
    () =>
      splitFileName(
        fileName,
        fallbackStem,
        fallbackExtension ?? (inferExtensionFromMime(mimeType) || '.pdf'),
      ),
    [fileName, fallbackStem, fallbackExtension, mimeType],
  )
  const currentStem = customStem && customStem.key === fileKey ? customStem.value : defaultStem
  const resolvedFileName = useMemo(
    () => buildEditedFileName(currentStem, extension, defaultStem),
    [currentStem, extension, defaultStem],
  )

  const setStem = useCallback(
    (value: string) => {
      setCustomStem({ key: fileKey, value })
    },
    [fileKey],
  )

  const resetStem = useCallback(() => {
    setCustomStem(null)
  }, [])

  return { currentStem, extension, resolvedFileName, setStem, resetStem }
}

export interface ResultCompletionCardProps {
  /** Current route so ChainBar excludes the tool that produced the file. */
  route: string
  title: string
  body?: ReactNode
  headingRef?: RefObject<HTMLHeadingElement | null>
  downloadUrl: string
  downloadLabel?: string
  resultBlob: Blob | null | undefined
  stem: string
  extension: string
  resolvedFileName: string
  onStemChange: (value: string) => void
  notice?: string | null
  media?: ReactNode
  compare?: ReactNode
  extraActions?: ReactNode
  onPreview?: () => void
  previewLabel?: string
  onAdjustSettings?: () => void
  secondaryActions?: ReactNode
  /** Optional external status text (e.g. ToolShell chaining feedback) shown in the status line. */
  statusMessage?: string | null
  onClearStatusMessage?: () => void
  /** Optional unpacked ZIP archive metadata supplied by ToolShell for ZIP results. */
  zipChain?: ZipChainState | null
  isZipResult?: boolean
  busyChainTarget: string | null
  onChain: (href: string) => void
  footer?: ReactNode
  className?: string
}

/**
 * Shared single-file completion card used by both `ToolShell` and Custom Workflows.
 *
 * Provides the editable output filename input, Download CTA, feature-detected Web Share
 * with status feedback, Preview action, Adjust settings, secondary reset controls, and
 * priority-sorted `ChainBar`.
 */
const EMPTY_SUBSCRIBE = () => () => {}

export default function ResultCompletionCard({
  route,
  title,
  body,
  headingRef,
  downloadUrl,
  downloadLabel = 'Download',
  resultBlob,
  stem,
  extension,
  resolvedFileName,
  onStemChange,
  notice = null,
  media = null,
  compare = null,
  extraActions = null,
  onPreview,
  previewLabel = 'Preview PDF',
  onAdjustSettings,
  secondaryActions = null,
  statusMessage = null,
  onClearStatusMessage,
  zipChain = null,
  isZipResult = false,
  busyChainTarget,
  onChain,
  footer = null,
  className = 'flex w-full flex-col items-center gap-4 min-w-0',
}: ResultCompletionCardProps) {
  const isClient = useSyncExternalStore(
    EMPTY_SUBSCRIBE,
    () => true,
    () => false,
  )
  const [shareStatus, setShareStatus] = useState<string | null>(null)

  // Clear local share feedback when the result URL changes.
  useEffect(() => {
    setShareStatus(null)
  }, [downloadUrl])

  const canShareFile = useMemo(() => {
    if (
      !isClient ||
      !resultBlob ||
      typeof navigator === 'undefined' ||
      typeof navigator.canShare !== 'function' ||
      typeof navigator.share !== 'function'
    ) {
      return false
    }
    try {
      const probe = blobToFile(resultBlob, resolvedFileName)
      return probe ? navigator.canShare({ files: [probe] }) : false
    } catch {
      return false
    }
  }, [isClient, resultBlob, resolvedFileName])

  const shareResult = async () => {
    const file = blobToFile(resultBlob, resolvedFileName)
    if (!file) return
    setShareStatus(null)
    onClearStatusMessage?.()
    try {
      await navigator.share({ files: [file], title: resolvedFileName })
      setShareStatus('Shared successfully.')
    } catch (error) {
      // A native share sheet can be cancelled by the user. Desktop browsers that expose
      // canShare() but cannot actually share leave the user with no feedback otherwise.
      setShareStatus(
        error instanceof DOMException && error.name === 'AbortError'
          ? 'Sharing cancelled.'
          : 'Sharing is unavailable here — use Download instead.',
      )
    }
  }

  const effectiveStatus = statusMessage ?? shareStatus
  const showChainBar = Boolean(
    resultBlob && (isZipResult || resultBlob.size <= MAX_FILE_SIZE_BYTES),
  )

  return (
    <div className={className}>
      <div className="mb-1 flex h-14 w-14 items-center justify-center rounded-full border border-success/20 bg-success-subtle text-success">
        <Check className="h-7 w-7" aria-hidden="true" />
      </div>
      {media}
      <h2 ref={headingRef} tabIndex={-1} className="text-2xl font-bold focus:outline-none">
        {title}
      </h2>
      {body && <p className="text-sm text-muted -mt-3">{body}</p>}
      {notice && (
        <AlertBanner tone="warning" className="mt-1">
          {notice}
        </AlertBanner>
      )}
      {compare}
      <div className="w-full max-w-md mt-1">
        <label className="sr-only" htmlFor="output-filename-input">
          Output filename
        </label>
        <div className="flex items-center rounded-full border border-border bg-surface px-4 py-2 transition-colors focus-within:border-accent/60">
          <Pencil className="mr-2.5 h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <input
            id="output-filename-input"
            type="text"
            value={stem}
            onChange={(event) => onStemChange(event.target.value)}
            aria-label="Output filename"
            className="w-full min-w-0 border-0 bg-transparent p-0 text-sm text-foreground placeholder:text-muted focus:outline-none focus:ring-0"
          />
          {extension && (
            <span className="ml-2 shrink-0 select-none rounded-full bg-surface-2 px-2 py-0.5 font-mono text-xs text-muted">
              {extension}
            </span>
          )}
        </div>
      </div>
      <div className="flex flex-col sm:flex-row flex-wrap gap-2.5 sm:gap-3 mt-1 w-full max-w-full justify-center items-stretch sm:items-center">
        <a
          href={downloadUrl}
          download={resolvedFileName}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover transition-colors"
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          <span>{downloadLabel}</span>
        </a>
        {canShareFile && (
          <button
            type="button"
            onClick={() => void shareResult()}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
          >
            <Share2 className="h-4 w-4" aria-hidden="true" />
            <span>Share</span>
          </button>
        )}
        {extraActions}
        {onPreview && (
          <button
            type="button"
            onClick={onPreview}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border px-6 text-sm font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
          >
            <Eye className="h-4 w-4" aria-hidden="true" />
            <span>{previewLabel}</span>
          </button>
        )}
        {onAdjustSettings && (
          <button
            type="button"
            onClick={() => {
              setShareStatus(null)
              onAdjustSettings()
            }}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
          >
            <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
            <span>Adjust settings</span>
          </button>
        )}
        {secondaryActions}
      </div>
      {effectiveStatus && (
        <p role="status" className="mt-1 text-center text-xs text-muted">
          {effectiveStatus}
        </p>
      )}
      {showChainBar && resultBlob && (
        <ChainBar
          route={route}
          mimeType={resultBlob.type}
          fileName={resolvedFileName}
          zipChain={isZipResult ? zipChain : null}
          busyTarget={busyChainTarget}
          onChain={(href) => {
            setShareStatus(null)
            onChain(href)
          }}
        />
      )}
      {footer}
    </div>
  )
}
