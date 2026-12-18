'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileArchive,
  FileText,
  Loader2,
  Lock,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Unlock,
  Wrench,
  X,
} from 'lucide-react'
import type { ReactNode } from 'react'

import InlinePdfUnlockCard from '@/components/pdf/InlinePdfUnlockCard'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import type { BatchItem, BatchItemStatus, BatchSummary } from '@/hooks/useBatchJob'
import { isRecoveryCode, type RecoveryCode } from '@/hooks/useToolHandoffs'
import { formatBytes } from '@/lib/format'
import { MAX_FILE_SIZE_BYTES } from '@/lib/limits'
import {
  getChainableTools,
  groupToolsByTone,
  normalizeToolRoute,
  searchTools,
  type Tool,
} from '@/lib/tools'

/**
 * Batch queue chrome — the status pill, one row, and the toolbar.
 *
 * Split out of `ToolShell` so the shell is layout and state, not four hundred lines of queue
 * markup.
 */

const STATUS_COPY: Record<BatchItemStatus, string> = {
  queued: 'Queued',
  processing: 'Processing',
  done: 'Done',
  error: 'Error',
  cancelled: 'Cancelled',
}

const STATUS_STYLES: Record<BatchItemStatus, string> = {
  queued: 'border-border bg-surface-2 text-muted',
  processing: 'border-accent/40 bg-accent-subtle text-accent-text',
  done: 'border-success/40 bg-success-subtle text-success',
  error: 'border-danger/40 bg-danger-subtle text-danger',
  cancelled: 'border-border bg-background text-muted',
}

function BatchStatusPill({ status }: { status: BatchItemStatus }) {
  return (
    <span
      className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${STATUS_STYLES[status]}`}
    >
      {STATUS_COPY[status]}
    </span>
  )
}

const RECOVERY_ACTION_META: Record<
  RecoveryCode,
  {
    excludedRoute: '/unlock' | '/repair'
    buttonLabel: string
    confirmVerb: string
    confirmButtonLabel: string
    disabledTooltip: string
    Icon: typeof Unlock
  }
> = {
  ENCRYPTED_PDF: {
    excludedRoute: '/unlock',
    buttonLabel: 'Unlock PDF',
    confirmVerb: 'unlock',
    confirmButtonLabel: 'Open Unlock PDF',
    disabledTooltip: 'Wait for the current batch to finish before unlocking',
    Icon: Unlock,
  },
  CORRUPT_PDF: {
    excludedRoute: '/repair',
    buttonLabel: 'Repair PDF',
    confirmVerb: 'repair',
    confirmButtonLabel: 'Open Repair PDF',
    disabledTooltip: 'Wait for the current batch to finish before repairing',
    Icon: Wrench,
  },
}

export function BatchItemRow({
  item,
  route = '',
  busyChainTarget = null,
  isRecovering = false,
  isUnlocking = false,
  isOcrBusy = false,
  retryDisabled = false,
  recoveryDisabled = false,
  unlockDisabled = false,
  ocrDisabled = false,
  undownloadedDoneCount = 0,
  isDownloaded = false,
  isEncrypted = false,
  unlockActionVerb,
  onDownload,
  onRetry,
  onRemove,
  onChain,
  onRecover,
  onUnlock,
  onInlineUnlock,
  onInlineUnlockBusyChange,
  onRepair,
  onOcr,
}: {
  item: BatchItem
  route?: string
  busyChainTarget?: string | null
  isRecovering?: boolean
  isUnlocking?: boolean
  isOcrBusy?: boolean
  /** Single-item retry is disabled while a batch run is already in flight. */
  retryDisabled?: boolean
  /** Recovery handoff navigates away and discards the queue; disabled while the batch is running. */
  recoveryDisabled?: boolean
  /** Legacy alias for `recoveryDisabled`. */
  unlockDisabled?: boolean
  /** Running OCR navigates away and discards the queue; disabled while the batch is running. */
  ocrDisabled?: boolean
  /** Finished items not yet downloaded; warns before leaving the queue. */
  undownloadedDoneCount?: number
  /** Whether this specific row's result has already been downloaded. */
  isDownloaded?: boolean
  /** True when client-side pre-scan detected this PDF is password-protected. */
  isEncrypted?: boolean
  /** Verb inserted into InlinePdfUnlockCard ("unlock and continue <verb> in place"). */
  unlockActionVerb?: string
  onDownload?: (id: string) => void
  onRetry?: (id: string) => void
  onRemove: (id: string) => void
  onChain?: (item: BatchItem, href: string) => void
  onRecover?: (item: BatchItem, code: RecoveryCode) => void
  onUnlock?: (item: BatchItem) => void
  onInlineUnlock?: (item: BatchItem, unlockedFile: File) => void
  onInlineUnlockBusyChange?: (itemId: string, busy: boolean) => void
  onRepair?: (item: BatchItem) => void
  onOcr?: (item: BatchItem) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [expandedUnlockFile, setExpandedUnlockFile] = useState<File | null>(null)
  const [confirmRecovery, setConfirmRecovery] = useState(false)
  const [confirmOcr, setConfirmOcr] = useState(false)
  const [pendingChainTool, setPendingChainTool] = useState<{ href: string; name: string } | null>(
    null,
  )
  const [query, setQuery] = useState('')
  const rowRef = useRef<HTMLLIElement>(null)

  const otherUndownloadedCount = Math.max(
    0,
    undownloadedDoneCount - (item.status === 'done' && !isDownloaded ? 1 : 0),
  )

  useEffect(() => {
    if (otherUndownloadedCount === 0) {
      setPendingChainTool(null)
    }
  }, [otherUndownloadedCount])

  const chainableTools = useMemo(() => {
    if (
      item.status !== 'done' ||
      !item.resultBlob ||
      item.resultBlob.size > MAX_FILE_SIZE_BYTES ||
      !onChain
    ) {
      return []
    }
    return getChainableTools({
      route,
      mimeType: item.resultBlob.type,
      fileName: item.downloadName ?? item.file.name,
    }).all
  }, [item.status, item.resultBlob, item.downloadName, item.file.name, onChain, route])

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return chainableTools
    return chainableTools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q) ||
        tool.tone.toLowerCase().includes(q),
    )
  }, [chainableTools, query])

  useEffect(() => {
    if (!menuOpen) return

    const onPointerDown = (event: MouseEvent) => {
      if (rowRef.current && !rowRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMenuOpen(false)
      }
    }

    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menuOpen])

  const displayName = item.downloadName ?? item.file.name
  const normalizedRoute = normalizeToolRoute(route)
  const canInlineUnlock = Boolean(onInlineUnlock) && normalizedRoute !== '/unlock'
  const isEncryptedError = item.status === 'error' && item.errorCode === 'ENCRYPTED_PDF'
  const isPreScanLocked =
    canInlineUnlock &&
    isEncrypted &&
    item.status !== 'done' &&
    item.status !== 'processing' &&
    !isEncryptedError
  const unlockOpen = expandedUnlockFile === item.file
  const showInlineUnlock =
    canInlineUnlock &&
    item.status !== 'done' &&
    item.status !== 'processing' &&
    (isEncryptedError || (isPreScanLocked && unlockOpen))
  const triggerUnlockFallback = useMemo(() => {
    if (normalizedRoute === '/unlock') return null
    if (onUnlock) return () => onUnlock(item)
    if (onRecover) return () => onRecover(item, 'ENCRYPTED_PDF')
    return null
  }, [item, normalizedRoute, onRecover, onUnlock])

  const recoveryCode: RecoveryCode | null =
    item.status === 'error' && isRecoveryCode(item.errorCode) ? item.errorCode : null
  const recoveryMeta = recoveryCode ? RECOVERY_ACTION_META[recoveryCode] : null
  const triggerRecovery = useMemo(() => {
    if (!recoveryCode) return null
    if (recoveryCode === 'ENCRYPTED_PDF') {
      if (onUnlock) return () => onUnlock(item)
      if (onRecover) return () => onRecover(item, 'ENCRYPTED_PDF')
      return null
    }
    if (onRepair) return () => onRepair(item)
    if (onRecover) return () => onRecover(item, 'CORRUPT_PDF')
    return null
  }, [item, onRecover, onRepair, onUnlock, recoveryCode])
  const canRecover =
    Boolean(recoveryMeta) &&
    normalizedRoute !== recoveryMeta?.excludedRoute &&
    Boolean(triggerRecovery) &&
    !(recoveryCode === 'ENCRYPTED_PDF' && canInlineUnlock)
  const effectiveIsRecovering = isRecovering || isUnlocking
  const effectiveRecoveryDisabled = recoveryDisabled || unlockDisabled
  const RecoveryIcon = recoveryMeta?.Icon ?? Unlock
  const unlockPanelId = `batch-unlock-${item.id}`
  const canOcr =
    item.status === 'done' &&
    item.noticeCode === 'SCANNED_NO_TABLES' &&
    normalizedRoute !== '/ocr' &&
    Boolean(onOcr)

  return (
    <li
      ref={rowRef}
      data-chain-popover={menuOpen ? 'open' : undefined}
      className="rounded-xl border border-border bg-background px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <FileText className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-semibold">{item.file.name}</span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted">
          {formatBytes(item.file.size)}
        </span>
        {isPreScanLocked ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-danger/40 bg-danger-subtle px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-danger">
            <Lock className="h-2.5 w-2.5" aria-hidden="true" />
            Password-protected
          </span>
        ) : (
          <BatchStatusPill status={item.status} />
        )}
        {isPreScanLocked ? (
          <button
            type="button"
            aria-expanded={unlockOpen}
            aria-controls={unlockPanelId}
            aria-label={`${unlockOpen ? 'Hide unlock form for' : 'Unlock'} ${item.file.name}`}
            onClick={() => {
              setConfirmRecovery(false)
              setExpandedUnlockFile((prev) => (prev === item.file ? null : item.file))
            }}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-semibold transition-colors cursor-pointer ${
              unlockOpen
                ? 'border-accent bg-accent-subtle text-accent-text'
                : 'border-border text-muted hover:border-accent/50 hover:bg-surface-2 hover:text-foreground'
            }`}
          >
            <Unlock className="h-3 w-3" aria-hidden="true" />
            <span>Unlock</span>
            {unlockOpen ? (
              <ChevronUp className="h-3 w-3" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            )}
          </button>
        ) : null}
        {chainableTools.length > 0 && onChain ? (
          <button
            type="button"
            aria-expanded={menuOpen}
            aria-label={`Continue ${displayName} with another tool`}
            onClick={() => {
              setMenuOpen((prev) => {
                const next = !prev
                if (!next) setQuery('')
                return next
              })
            }}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-semibold transition-colors cursor-pointer ${
              menuOpen
                ? 'border-accent bg-accent-subtle text-accent-text'
                : 'border-border text-muted hover:border-accent/50 hover:bg-surface-2 hover:text-foreground'
            }`}
          >
            <span>Continue</span>
            {menuOpen ? (
              <ChevronUp className="h-3 w-3" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            )}
          </button>
        ) : null}
        {item.status === 'done' && item.downloadUrl ? (
          <a
            href={item.downloadUrl}
            download={item.downloadName ?? undefined}
            aria-label={`Download ${displayName}`}
            onClick={() => onDownload?.(item.id)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border text-muted transition-colors hover:border-accent/50 hover:bg-surface-2 hover:text-accent"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          disabled={item.status === 'processing'}
          aria-label={`Remove ${item.file.name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border text-muted transition-colors hover:border-danger/40 hover:bg-danger-subtle hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
        >
          {item.status === 'processing' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {menuOpen && chainableTools.length > 0 && onChain ? (
        <div
          role="region"
          aria-label={`Continue ${displayName} with`}
          className="mt-2.5 rounded-lg border border-card-border bg-surface p-2.5"
        >
          {chainableTools.length > 6 ? (
            <div className="relative mb-2">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                aria-hidden="true"
              />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={`Search ${chainableTools.length} compatible tools...`}
                aria-label={`Search tools for ${displayName}`}
                className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-2.5 text-[11px] text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
              />
            </div>
          ) : null}
          {filteredTools.length === 0 ? (
            <p className="py-1.5 text-center text-[11px] text-muted">No matching tools.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {filteredTools.map((tool) => (
                <button
                  key={tool.href}
                  type="button"
                  disabled={busyChainTarget === tool.href}
                  onClick={() => {
                    setMenuOpen(false)
                    setQuery('')
                    if (otherUndownloadedCount > 0) {
                      setPendingChainTool({ href: tool.href, name: tool.name })
                    } else {
                      setPendingChainTool(null)
                      onChain(item, tool.href)
                    }
                  }}
                  className="inline-flex h-7 items-center rounded-full border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                >
                  {tool.name}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {pendingChainTool && onChain && otherUndownloadedCount > 0 ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px] text-foreground">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-muted">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <p className="min-w-0 flex-1">
              {otherUndownloadedCount} other finished{' '}
              {otherUndownloadedCount === 1 ? 'file has' : 'files have'} not been downloaded yet.
              Leave this queue to open {pendingChainTool.name}?
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busyChainTarget !== null}
              onClick={() => {
                const target = pendingChainTool.href
                setPendingChainTool(null)
                onChain(item, target)
              }}
              className="inline-flex h-6 items-center rounded-md bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
            >
              Continue anyway
            </button>
            <button
              type="button"
              onClick={() => setPendingChainTool(null)}
              className="inline-flex h-6 items-center rounded-md border border-border px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              Stay
            </button>
          </div>
        </div>
      ) : null}

      {item.error ? (
        <>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-subtle px-2 py-1.5 text-[11px] leading-relaxed text-danger">
            <p className="min-w-0 flex-1">{item.error}</p>
            {(item.status === 'error' && onRetry) || (canRecover && triggerRecovery) ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {item.status === 'error' && onRetry ? (
                  <button
                    type="button"
                    disabled={retryDisabled}
                    title={
                      retryDisabled
                        ? 'Wait for the current batch to finish before retrying'
                        : undefined
                    }
                    onClick={() => onRetry(item.id)}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                ) : null}
                {canRecover && recoveryMeta && triggerRecovery ? (
                  <button
                    type="button"
                    disabled={effectiveIsRecovering || effectiveRecoveryDisabled}
                    title={
                      effectiveRecoveryDisabled && !effectiveIsRecovering
                        ? recoveryMeta.disabledTooltip
                        : undefined
                    }
                    onClick={() => {
                      if (undownloadedDoneCount > 0) {
                        setConfirmRecovery(true)
                      } else {
                        setConfirmRecovery(false)
                        triggerRecovery()
                      }
                    }}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
                  >
                    <RecoveryIcon className="h-3 w-3" aria-hidden="true" />
                    <span>{effectiveIsRecovering ? 'Opening...' : recoveryMeta.buttonLabel}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {canRecover &&
          recoveryMeta &&
          triggerRecovery &&
          confirmRecovery &&
          undownloadedDoneCount > 0 &&
          !effectiveRecoveryDisabled ? (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px] text-foreground">
              <p className="min-w-0 flex-1 text-muted">
                {undownloadedDoneCount} finished{' '}
                {undownloadedDoneCount === 1 ? 'file has' : 'files have'} not been downloaded yet.
                Leave this queue to {recoveryMeta.confirmVerb}?
              </p>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={effectiveIsRecovering}
                  onClick={() => {
                    setConfirmRecovery(false)
                    triggerRecovery()
                  }}
                  className="inline-flex h-6 items-center rounded-md border border-border bg-surface-2 px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:border-accent/50 hover:bg-background disabled:opacity-50 cursor-pointer"
                >
                  {recoveryMeta.confirmButtonLabel}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRecovery(false)}
                  className="inline-flex h-6 items-center rounded-md border border-border px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
                >
                  Stay
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : item.notice || canOcr ? (
        <>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning-subtle px-2 py-1.5 text-[11px] leading-relaxed text-warning">
            {item.notice ? (
              <p className="min-w-0 flex-1">{item.notice}</p>
            ) : (
              <span className="min-w-0 flex-1">
                This PDF looks like a scanned image without selectable text.
              </span>
            )}
            {canOcr && onOcr ? (
              <button
                type="button"
                disabled={isOcrBusy || ocrDisabled}
                title={
                  ocrDisabled && !isOcrBusy
                    ? 'Wait for the current batch to finish before running OCR'
                    : undefined
                }
                onClick={() => {
                  if (undownloadedDoneCount > 0) {
                    setConfirmOcr(true)
                  } else {
                    setConfirmOcr(false)
                    onOcr(item)
                  }
                }}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                <Eye className="h-3 w-3" aria-hidden="true" />
                <span>{isOcrBusy ? 'Opening...' : 'Run OCR PDF'}</span>
              </button>
            ) : null}
          </div>
          {canOcr &&
          onOcr &&
          confirmOcr &&
          undownloadedDoneCount > 0 &&
          !ocrDisabled ? (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px] text-foreground">
              <p className="min-w-0 flex-1 text-muted">
                {undownloadedDoneCount} finished{' '}
                {undownloadedDoneCount === 1 ? 'file has' : 'files have'} not been downloaded yet.
                Leave this queue to run OCR?
              </p>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={isOcrBusy}
                  onClick={() => {
                    setConfirmOcr(false)
                    onOcr(item)
                  }}
                  className="inline-flex h-6 items-center rounded-md border border-border bg-surface-2 px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:border-accent/50 hover:bg-background disabled:opacity-50 cursor-pointer"
                >
                  Open OCR PDF
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmOcr(false)}
                  className="inline-flex h-6 items-center rounded-md border border-border px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
                >
                  Stay
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {showInlineUnlock && onInlineUnlock ? (
        <div id={unlockPanelId} className="mt-2.5">
          <InlinePdfUnlockCard
            file={item.file}
            route={route}
            actionVerb={unlockActionVerb}
            compact
            disabled={effectiveRecoveryDisabled || item.status === 'processing'}
            chooseAnotherLabel="Remove file"
            onChooseAnotherFile={() => onRemove(item.id)}
            onUnlockBusyChange={(busy) => onInlineUnlockBusyChange?.(item.id, busy)}
            onUnlocked={(unlockedFile) => {
              setExpandedUnlockFile(null)
              setConfirmRecovery(false)
              onInlineUnlock(item, unlockedFile)
            }}
            onOpenUnlockFallback={
              triggerUnlockFallback
                ? () => {
                    if (undownloadedDoneCount > 0) {
                      setConfirmRecovery(true)
                    } else {
                      setConfirmRecovery(false)
                      triggerUnlockFallback()
                    }
                  }
                : undefined
            }
            fallbackBusy={effectiveIsRecovering}
            hideFallbackButton={
              Boolean(triggerUnlockFallback) &&
              confirmRecovery &&
              undownloadedDoneCount > 0 &&
              !effectiveRecoveryDisabled
            }
          />
          {triggerUnlockFallback &&
          confirmRecovery &&
          undownloadedDoneCount > 0 &&
          !effectiveRecoveryDisabled ? (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-[11px] text-foreground">
              <p className="min-w-0 flex-1 text-muted">
                {undownloadedDoneCount} finished{' '}
                {undownloadedDoneCount === 1 ? 'file has' : 'files have'} not been downloaded yet.
                Leave this queue to unlock?
              </p>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={effectiveIsRecovering}
                  onClick={() => {
                    setConfirmRecovery(false)
                    triggerUnlockFallback()
                  }}
                  className="inline-flex h-6 items-center rounded-md border border-border bg-surface-2 px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:border-accent/50 hover:bg-background disabled:opacity-50 cursor-pointer"
                >
                  Open Unlock PDF
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRecovery(false)}
                  className="inline-flex h-6 items-center rounded-md border border-border px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
                >
                  Stay
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function formatLeftBehindBreakdown(failed: number, queued: number, cancelled: number): string {
  const parts: { count: number; label: string }[] = []
  if (failed > 0) parts.push({ count: failed, label: `${failed} failed` })
  if (queued > 0) parts.push({ count: queued, label: `${queued} queued` })
  if (cancelled > 0) parts.push({ count: cancelled, label: `${cancelled} cancelled` })
  if (parts.length === 0) return ''

  const noun = parts[parts.length - 1].count === 1 ? 'file' : 'files'
  if (parts.length === 1) return `${parts[0].label} ${noun}`
  if (parts.length === 2) return `${parts[0].label} and ${parts[1].label} ${noun}`
  return `${parts[0].label}, ${parts[1].label}, and ${parts[2].label} ${noun}`
}

export function BatchToolbar({
  summary,
  noticeCount = 0,
  isRunning,
  isZipping = false,
  canStart,
  disabledReason,
  zipStem,
  onZipStemChange,
  chainableTools = [],
  busyChainTarget = null,
  onChainAll,
  onStart,
  onCancel,
  onRetryFailed,
  onRerunAll,
  onDownloadAll,
  onClear,
}: {
  summary: BatchSummary
  noticeCount?: number
  isRunning: boolean
  isZipping?: boolean
  canStart: boolean
  disabledReason?: ReactNode
  zipStem?: string
  onZipStemChange?: (stem: string) => void
  chainableTools?: Tool[]
  busyChainTarget?: string | null
  onChainAll?: (href: string) => void
  onStart: () => void
  onCancel: () => void
  onRetryFailed: () => void
  onRerunAll?: () => void
  onDownloadAll: () => void
  onClear: () => void
}) {
  const [chainOpen, setChainOpen] = useState(false)
  const [chainQuery, setChainQuery] = useState('')
  const [pendingChainAllTool, setPendingChainAllTool] = useState<{
    href: string
    name: string
  } | null>(null)
  const chainContainerRef = useRef<HTMLDivElement>(null)
  const chainSearchRef = useRef<HTMLInputElement>(null)
  const chainToggleRef = useRef<HTMLButtonElement>(null)

  const leftBehindCount = summary.failed + summary.queued + summary.cancelled

  useEffect(() => {
    if (isRunning || summary.total === 0 || summary.done === 0 || leftBehindCount === 0) {
      setPendingChainAllTool(null)
    }
  }, [isRunning, summary.total, summary.done, leftBehindCount])

  const groupedChainTools = useMemo(
    () => groupToolsByTone(searchTools(chainQuery, chainableTools)),
    [chainQuery, chainableTools],
  )

  useEffect(() => {
    if (!chainOpen) return
    chainSearchRef.current?.focus()

    const onMouseDown = (event: MouseEvent) => {
      if (chainContainerRef.current && !chainContainerRef.current.contains(event.target as Node)) {
        setChainOpen(false)
        setChainQuery('')
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setChainOpen(false)
        setChainQuery('')
        chainToggleRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [chainOpen])

  const completed = summary.done + summary.failed
  const remaining = summary.total - completed
  const summaryAnnouncement = `${summary.done} of ${summary.total} files complete${
    summary.failed ? `, ${summary.failed} failed` : ''
  }${summary.cancelled ? `, ${summary.cancelled} cancelled` : ''}${
    noticeCount ? `, ${noticeCount} with notices` : ''
  }.`
  const hasRerunnable = summary.total > summary.queued + summary.processing
  const runnable = summary.queued + summary.cancelled
  const statusLabel =
    summary.processing > 0
      ? `${summary.processing} processing`
      : summary.cancelled > 0
        ? `${summary.cancelled} cancelled`
        : `${remaining} remaining`
  const actionLabel =
    runnable === 0
      ? 'Process'
      : `${summary.cancelled > 0 ? 'Resume' : 'Process'} ${runnable} file${runnable === 1 ? '' : 's'}`

  return (
    <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <p className="text-[13px] font-semibold">
              {completed} / {summary.total} completed
            </p>
            <span className="font-mono text-[10px] tabular-nums text-muted">
              {statusLabel}
            </span>
          </div>
          <progress
            value={completed}
            max={summary.total || 1}
            aria-label="Batch progress"
            className="mt-1.5 h-1.5 w-full accent-[var(--accent)]"
          />
          <LiveStatusRegion politeness="polite" message={summaryAnnouncement} />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isRunning ? (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex h-8 items-center rounded-lg border border-border px-2.5 text-[11px] font-semibold hover:bg-surface-2 cursor-pointer"
            >
              Cancel
            </button>
          ) : (
            <button
              type="button"
              onClick={onStart}
              disabled={!canStart || runnable === 0}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              {actionLabel}
            </button>
          )}

          {!isRunning && summary.failed > 0 ? (
            <button
              type="button"
              onClick={onRetryFailed}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold hover:bg-surface-2 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry failed
            </button>
          ) : null}

          {!isRunning && hasRerunnable && onRerunAll ? (
            <button
              type="button"
              onClick={onRerunAll}
              disabled={!canStart}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Re-run all
            </button>
          ) : null}

          {summary.done > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {onZipStemChange ? (
                <div className="inline-flex h-8 items-center rounded-lg border border-border bg-background px-2.5 focus-within:border-accent/60">
                  <Pencil className="mr-1.5 h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                  <input
                    type="text"
                    value={zipStem ?? ''}
                    onChange={(event) => onZipStemChange(event.target.value)}
                    aria-label="ZIP filename"
                    className="w-32 min-w-0 border-0 bg-transparent p-0 text-[11px] text-foreground placeholder:text-muted focus:outline-none focus:ring-0 sm:w-40"
                  />
                  <span className="ml-1.5 shrink-0 select-none rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                    .zip
                  </span>
                </div>
              ) : null}
              <button
                type="button"
                onClick={onDownloadAll}
                disabled={isZipping}
                aria-busy={isZipping}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-subtle px-2.5 text-[11px] font-semibold text-accent-text hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                {isZipping ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {isZipping ? 'Creating ZIP...' : 'Download All (.zip)'}
              </button>
              {chainableTools.length > 0 && onChainAll ? (
                <div ref={chainContainerRef} className="relative">
                  <button
                    ref={chainToggleRef}
                    type="button"
                    disabled={isRunning || busyChainTarget !== null}
                    aria-expanded={chainOpen}
                    aria-haspopup="dialog"
                    onClick={() => {
                      setChainOpen((prev) => {
                        if (prev) setChainQuery('')
                        return !prev
                      })
                    }}
                    className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer ${
                      chainOpen
                        ? 'border-accent bg-accent-subtle text-accent-text'
                        : 'border-accent/50 bg-surface text-foreground hover:border-accent hover:bg-surface-2'
                    }`}
                  >
                    <span>Continue all with</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform ${chainOpen ? 'rotate-180' : ''}`}
                      aria-hidden="true"
                    />
                  </button>

                  {chainOpen && (
                    <div
                      role="dialog"
                      aria-label="Continue all with"
                      data-chain-popover="open"
                      className="absolute right-0 z-40 mt-2 w-72 rounded-xl border border-card-border bg-surface p-2.5 text-left shadow-lg"
                    >
                      <div className="relative mb-2">
                        <Search
                          className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                          aria-hidden="true"
                        />
                        <input
                          ref={chainSearchRef}
                          type="search"
                          aria-label="Search compatible tools"
                          value={chainQuery}
                          onChange={(event) => setChainQuery(event.target.value)}
                          placeholder="Search compatible tools..."
                          className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
                        />
                      </div>

                      <div className="max-h-72 overflow-y-auto pr-0.5">
                        {groupedChainTools.length === 0 ? (
                          <p className="px-2 py-4 text-center text-xs text-muted">
                            No matching tools.
                          </p>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {groupedChainTools.map((group) => (
                              <div key={group.tone}>
                                <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
                                  {group.label}
                                </p>
                                <div className="flex flex-col gap-0.5">
                                  {group.tools.map((tool) => {
                                    const Icon = tool.icon
                                    return (
                                      <button
                                        key={tool.href}
                                        type="button"
                                        disabled={busyChainTarget !== null}
                                        onClick={() => {
                                          setChainOpen(false)
                                          setChainQuery('')
                                          if (leftBehindCount > 0) {
                                            setPendingChainAllTool({
                                              href: tool.href,
                                              name: tool.name,
                                            })
                                          } else {
                                            setPendingChainAllTool(null)
                                            onChainAll(tool.href)
                                          }
                                        }}
                                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                                      >
                                        <Icon
                                          className="h-3.5 w-3.5 shrink-0 text-accent"
                                          aria-hidden="true"
                                        />
                                        <span className="truncate">{tool.name}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            onClick={onClear}
            disabled={isRunning}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold text-muted hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Clear all
          </button>
        </div>
      </div>
      {pendingChainAllTool &&
      onChainAll &&
      !isRunning &&
      summary.done > 0 &&
      leftBehindCount > 0 ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/40 bg-accent-subtle px-3 py-2 text-[11px] text-foreground">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-accent-text" aria-hidden="true" />
            <p className="min-w-0 flex-1">
              Only {summary.done} finished {summary.done === 1 ? 'file' : 'files'} will continue to{' '}
              {pendingChainAllTool.name}.{' '}
              {formatLeftBehindBreakdown(summary.failed, summary.queued, summary.cancelled)} will be
              left behind. Continue anyway?
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busyChainTarget !== null}
              onClick={() => {
                const target = pendingChainAllTool.href
                setPendingChainAllTool(null)
                onChainAll(target)
              }}
              className="inline-flex h-6 items-center rounded-md bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
            >
              Continue with {summary.done} finished
            </button>
            <button
              type="button"
              onClick={() => setPendingChainAllTool(null)}
              className="inline-flex h-6 items-center rounded-md border border-border px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              Stay
            </button>
          </div>
        </div>
      ) : null}
      {disabledReason ? (
        <p className="mt-2 text-[11px] leading-relaxed text-warning">{disabledReason}</p>
      ) : null}
    </div>
  )
}
