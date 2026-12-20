'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'

import { usePdfEncryptedFiles } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import { BatchItemRow, BatchToolbar } from '@/components/tool/BatchParts'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import type { BatchItem, BatchJob } from '@/hooks/useBatchJob'
import type { RecoveryCode } from '@/hooks/useToolHandoffs'
import { normalizeToolRoute } from '@/lib/toolRoutes'
import type { Tool } from '@/lib/tools'

export interface BatchQueuePanelProps {
  batchJob: BatchJob
  canStart: boolean
  disabledReason?: string | null
  zipStem: string
  onZipStemChange: (value: string) => void
  resolvedZipName: string
  onClear: () => void
  onRemove?: (id: string) => void
  route?: string
  /** Enable client-side encryption pre-scan and per-row inline unlock drawer. */
  inlineUnlockEnabled?: boolean
  /** Verb inserted into InlinePdfUnlockCard ("unlock and continue <verb> in place"). */
  unlockActionVerb?: string
  /** Optional batch-wide chaining targets for `BatchToolbar`. */
  chainableTools?: Tool[]
  busyChainAllTarget?: string | null
  onChainAll?: (href: string) => void
  /** Per-row chaining/recovery state. */
  busyChainKey?: string | null
  busyRecoveryItemId?: string | null
  busyOcrItemId?: string | null
  onChainItem?: (item: BatchItem, href: string) => void
  onRecoverItem?: (item: BatchItem, code: RecoveryCode) => void
  onOcrItem?: (item: BatchItem) => void
  /** Alert banners rendered between the toolbar and queue card. */
  validationError?: string | null
  fileNotice?: string | null
  chainError?: string | null
  onDismissChainError?: () => void
  recoveryError?: string | null
  onDismissRecoveryError?: () => void
  ocrError?: string | null
  onDismissOcrError?: () => void
  /** Optional callback reporting whether any row has an inline PDF unlock in flight. */
  onUnlockInFlightChange?: (busy: boolean) => void
  /** Optional left sidebar column; when provided, renders the two-column grid layout. */
  sidebar?: ReactNode
  /** Optional custom queue card header; defaults to "Batch queue" + file count. */
  queueHeader?: ReactNode
  /** Optional queue card footer rendered below the item list. */
  queueFooter?: ReactNode
  /** Override className for the scrollable `<ul data-testid="batch-queue">` element. */
  listClassName?: string
}

/**
 * Composable batch queue UI shared by `BatchWorkspace` and Custom Workflows.
 *
 * Owns `BatchToolbar`, alert banners, the `LiveStatusRegion` for `batchJob.addMessage`,
 * and the `BatchItemRow` queue card, with optional `sidebar`, `queueHeader`, and
 * `queueFooter` slots so each caller preserves its exact layout.
 */
export default function BatchQueuePanel({
  batchJob,
  canStart,
  disabledReason = null,
  zipStem,
  onZipStemChange,
  resolvedZipName,
  onClear,
  onRemove,
  route = '',
  inlineUnlockEnabled = false,
  unlockActionVerb,
  chainableTools,
  busyChainAllTarget = null,
  onChainAll,
  busyChainKey = null,
  busyRecoveryItemId = null,
  busyOcrItemId = null,
  onChainItem,
  onRecoverItem,
  onOcrItem,
  validationError = null,
  fileNotice = null,
  chainError = null,
  onDismissChainError,
  recoveryError = null,
  onDismissRecoveryError,
  ocrError = null,
  onDismissOcrError,
  onUnlockInFlightChange,
  sidebar,
  queueHeader,
  queueFooter,
  listClassName = 'flex max-h-[62vh] flex-col gap-2 overflow-y-auto p-3',
}: BatchQueuePanelProps) {
  const noticeCount = batchJob.items.filter((item) => Boolean(item.notice)).length
  const canInlineUnlock = inlineUnlockEnabled && normalizeToolRoute(route) !== '/unlock'
  const [stableQueueFiles, setStableQueueFiles] = useState<File[]>(() =>
    batchJob.items.map((item) => item.file),
  )
  const queueFilesMatch =
    stableQueueFiles.length === batchJob.items.length &&
    batchJob.items.every((item, index) => item.file === stableQueueFiles[index])
  const queueFiles = queueFilesMatch
    ? stableQueueFiles
    : batchJob.items.map((item) => item.file)

  useEffect(() => {
    if (!queueFilesMatch) {
      setStableQueueFiles(queueFiles)
    }
  }, [queueFiles, queueFilesMatch])

  const encryptedFiles = usePdfEncryptedFiles(queueFiles, canInlineUnlock)

  const [unlockingIds, setUnlockingIds] = useState<Set<string>>(() => new Set())
  const pendingUnlocksRef = useRef<
    Map<string, { file: File; shouldAutoRetry: boolean }>
  >(new Map())
  const unlockInFlight = unlockingIds.size > 0

  useEffect(() => {
    onUnlockInFlightChange?.(unlockInFlight)
  }, [unlockInFlight, onUnlockInFlightChange])

  useEffect(() => {
    return () => {
      onUnlockInFlightChange?.(false)
    }
  }, [onUnlockInFlightChange])

  const handleUnlockBusyChange = useCallback((itemId: string, busy: boolean) => {
    setUnlockingIds((prev) => {
      if (busy ? prev.has(itemId) : !prev.has(itemId)) return prev
      const next = new Set(prev)
      if (busy) next.add(itemId)
      else next.delete(itemId)
      return next
    })
  }, [])

  const handleInlineUnlock = useCallback(
    (item: BatchItem, unlockedFile: File) => {
      const currentItem = batchJob.items.find((candidate) => candidate.id === item.id)
      if (!currentItem) return

      if (currentItem.status === 'queued') {
        if (batchJob.replaceFile(currentItem.id, unlockedFile)) {
          pendingUnlocksRef.current.delete(currentItem.id)
          return
        }
        // The row moved on to processing before this replacement landed; defer below.
      }

      const shouldAutoRetry =
        currentItem.status === 'error' &&
        currentItem.errorCode === 'ENCRYPTED_PDF' &&
        canStart

      if (
        currentItem.status === 'processing' ||
        currentItem.status === 'queued' ||
        batchJob.isRunning
      ) {
        const previous = pendingUnlocksRef.current.get(currentItem.id)
        pendingUnlocksRef.current.set(currentItem.id, {
          file: unlockedFile,
          shouldAutoRetry: Boolean(previous?.shouldAutoRetry) || shouldAutoRetry,
        })
        return
      }

      batchJob.replaceFile(currentItem.id, unlockedFile)
      if (shouldAutoRetry) {
        void batchJob.retryItem(currentItem.id)
      }
    },
    [batchJob, canStart],
  )

  useEffect(() => {
    if (pendingUnlocksRef.current.size === 0) return
    const activeIds = new Set(batchJob.items.map((item) => item.id))
    for (const itemId of pendingUnlocksRef.current.keys()) {
      if (!activeIds.has(itemId)) {
        pendingUnlocksRef.current.delete(itemId)
      }
    }
  }, [batchJob.items])

  useEffect(() => {
    if (batchJob.isRunning || pendingUnlocksRef.current.size === 0) return
    const pending = Array.from(pendingUnlocksRef.current.entries())
    pendingUnlocksRef.current.clear()
    const itemsById = new Map(batchJob.items.map((item) => [item.id, item]))
    const retryIds: string[] = []

    for (const [itemId, entry] of pending) {
      const current = itemsById.get(itemId)
      if (!current) continue
      if (!batchJob.replaceFile(itemId, entry.file)) {
        const previous = pendingUnlocksRef.current.get(itemId)
        pendingUnlocksRef.current.set(itemId, {
          file: entry.file,
          shouldAutoRetry: Boolean(previous?.shouldAutoRetry) || entry.shouldAutoRetry,
        })
        continue
      }
      const isEncryptedError =
        current.status === 'error' && current.errorCode === 'ENCRYPTED_PDF'
      if (
        canStart &&
        current.status !== 'cancelled' &&
        (isEncryptedError || entry.shouldAutoRetry)
      ) {
        retryIds.push(itemId)
      }
    }

    if (retryIds.length > 0) {
      void batchJob.retryItems(retryIds)
    }
  }, [batchJob, canStart])

  const handleRemove = useCallback(
    (id: string) => {
      const target = batchJob.items.find((item) => item.id === id)
      if (!target || target.status === 'processing') return
      if (batchJob.items.length === 1) {
        // Last item: route through the guarded clear (onClear) instead of deleting the
        // sole row, so a cancelled confirmation leaves the queue intact.
        onClear()
        return
      }
      if (onRemove) {
        onRemove(id)
        return
      }
      batchJob.removeFile(id)
    },
    [batchJob, onClear, onRemove],
  )

  const queueCard = (
    <div
      className={`${
        sidebar ? 'order-2 min-w-0 ' : ''
      }overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm`}
    >
      {queueHeader ?? (
        <div className="flex items-center justify-between gap-3 border-b border-border px-3.5 py-3">
          <span className="text-[13px] font-semibold">Batch queue</span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
            {batchJob.summary.total} file{batchJob.summary.total === 1 ? '' : 's'}
          </span>
        </div>
      )}
      <ul data-testid="batch-queue" className={listClassName}>
        {batchJob.items.map((item) => {
          const prefix = `${item.id}:`
          const busyTarget =
            busyChainKey && busyChainKey.startsWith(prefix)
              ? busyChainKey.slice(prefix.length)
              : null
          return (
            <BatchItemRow
              key={item.id}
              item={item}
              route={route}
              busyChainTarget={busyTarget}
              isRecovering={busyRecoveryItemId === item.id}
              isOcrBusy={busyOcrItemId === item.id}
              retryDisabled={batchJob.isRunning}
              recoveryDisabled={batchJob.isRunning}
              ocrDisabled={batchJob.isRunning}
              undownloadedDoneCount={batchJob.undownloadedDoneCount}
              isDownloaded={batchJob.downloadedIds.has(item.id)}
              isEncrypted={canInlineUnlock && encryptedFiles.has(item.file)}
              unlockActionVerb={unlockActionVerb}
              onDownload={(id) => batchJob.markDownloaded([id])}
              onRetry={(id) => void batchJob.retryItem(id)}
              onRemove={handleRemove}
              onChain={onChainItem}
              onRecover={onRecoverItem}
              onInlineUnlock={canInlineUnlock ? handleInlineUnlock : undefined}
              onInlineUnlockBusyChange={handleUnlockBusyChange}
              onOcr={onOcrItem}
            />
          )
        })}
      </ul>
      {queueFooter}
    </div>
  )

  return (
    <>
      <BatchToolbar
        summary={batchJob.summary}
        noticeCount={noticeCount}
        isRunning={batchJob.isRunning}
        isZipping={batchJob.isZipping}
        canStart={canStart && !unlockInFlight}
        disabledReason={
          disabledReason ??
          (unlockInFlight ? 'Wait for the unlocked file to finish before starting the batch.' : null)
        }
        zipStem={zipStem}
        onZipStemChange={onZipStemChange}
        chainableTools={chainableTools}
        busyChainTarget={busyChainAllTarget}
        onChainAll={onChainAll}
        onStart={() => void batchJob.start()}
        onCancel={batchJob.cancel}
        onRetryFailed={() => void batchJob.retryFailed()}
        onRerunAll={() => void batchJob.rerunAll()}
        onDownloadAll={() => void batchJob.downloadAllZip(resolvedZipName)}
        onClear={onClear}
      />

      {validationError ? <AlertBanner>{validationError}</AlertBanner> : null}
      {fileNotice ? <AlertBanner>{fileNotice}</AlertBanner> : null}
      {batchJob.zipError ? (
        <AlertBanner onDismiss={batchJob.clearZipError}>{batchJob.zipError}</AlertBanner>
      ) : null}
      {chainError ? (
        <AlertBanner onDismiss={onDismissChainError}>{chainError}</AlertBanner>
      ) : null}
      {recoveryError ? (
        <AlertBanner onDismiss={onDismissRecoveryError}>{recoveryError}</AlertBanner>
      ) : null}
      {ocrError ? <AlertBanner onDismiss={onDismissOcrError}>{ocrError}</AlertBanner> : null}

      <LiveStatusRegion politeness="polite" visuallyHidden={!batchJob.addMessage}>
        {batchJob.addMessage ? (
          <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[11px] text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{batchJob.addMessage}</span>
          </p>
        ) : null}
      </LiveStatusRegion>

      {sidebar ? (
        <div className="grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
          {sidebar}
          {queueCard}
        </div>
      ) : (
        queueCard
      )}
    </>
  )
}
