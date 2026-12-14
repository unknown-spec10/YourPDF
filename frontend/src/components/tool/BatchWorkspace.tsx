'use client'

import { useMemo, useState } from 'react'
import { AlertTriangle, Plus } from 'lucide-react'

import FilePickerButton from '@/components/FilePickerButton'
import AlertBanner from '@/components/tool/AlertBanner'
import { BatchItemRow, BatchToolbar } from '@/components/tool/BatchParts'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import { buildEditedFileName, splitFileName } from '@/lib/filenames'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'
import { getBatchChainableTools } from '@/lib/tools'
import type { BatchItem, BatchJob } from '@/hooks/useBatchJob'

interface BatchWorkspaceProps {
  batchJob: BatchJob
  /** The tool's own controls, shared by every file in the queue. */
  settings: React.ReactNode
  validationError?: string | null
  fileNotice?: string | null
  submitDisabled: boolean
  submitHint?: string
  accept?: string
  zipName: string
  route?: string
  busyChainKey?: string | null
  busyUnlockItemId?: string | null
  chainError?: string | null
  onDismissChainError?: () => void
  unlockError?: string | null
  onChainItem?: (item: BatchItem, href: string) => void
  onChainAll?: (items: BatchItem[], href: string) => void
  onUnlockItem?: (item: BatchItem) => void
  onClear: () => void
}

/**
 * Batch mode: settings on the left, the per-file queue on the right.
 *
 * Extracted from `ToolShell` so the shell does not carry a second layout system. Every file is
 * its own request (`useBatchJob`), never one aggregate upload.
 */
export default function BatchWorkspace({
  batchJob,
  settings,
  validationError,
  fileNotice = null,
  submitDisabled,
  submitHint,
  accept,
  zipName,
  route = '',
  busyChainKey = null,
  busyUnlockItemId = null,
  chainError = null,
  onDismissChainError,
  unlockError = null,
  onChainItem,
  onChainAll,
  onUnlockItem,
  onClear,
}: BatchWorkspaceProps) {
  const noticeCount = batchJob.items.filter((item) => Boolean(item.notice)).length
  const { stem: defaultZipStem } = splitFileName(zipName, 'batch_files', '.zip')
  const [customZipStem, setCustomZipStem] = useState<{ key: string; value: string } | null>(null)
  const [zipError, setZipError] = useState<string | null>(null)
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(() => new Set())
  const currentZipStem =
    customZipStem && customZipStem.key === zipName ? customZipStem.value : defaultZipStem
  const resolvedZipName = buildEditedFileName(currentZipStem, '.zip', defaultZipStem)

  const markItemsDownloaded = (ids: string[]) => {
    if (ids.length === 0) return
    setDownloadedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }

  const handleDownloadAll = async () => {
    if (batchJob.isZipping) return
    setZipError(null)
    const doneIds = batchJob.items
      .filter((item) => item.status === 'done' && Boolean(item.resultBlob))
      .map((item) => item.id)
    const ok = await batchJob.downloadAllZip(resolvedZipName)
    if (ok) {
      markItemsDownloaded(doneIds)
    } else {
      setZipError(
        'Could not create the ZIP archive in your browser. Download each finished file below instead.',
      )
    }
  }

  const handleRemoveFile = (id: string) => {
    setDownloadedIds((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    batchJob.removeFile(id)
  }

  const undownloadedDoneCount = batchJob.items.filter(
    (item) => item.status === 'done' && !downloadedIds.has(item.id),
  ).length

  const doneItems = useMemo(
    () => batchJob.items.filter((item) => item.status === 'done' && Boolean(item.resultBlob)),
    [batchJob.items],
  )
  const batchChainTools = useMemo(() => {
    if (
      !onChainAll ||
      doneItems.length === 0 ||
      doneItems.length > MAX_BATCH_FILES ||
      doneItems.some((item) => (item.resultBlob?.size ?? 0) > MAX_FILE_SIZE_BYTES)
    ) {
      return []
    }
    return getBatchChainableTools({
      route,
      files: doneItems.map((item) => ({
        mimeType: item.resultBlob?.type,
        fileName: item.downloadName ?? item.file.name,
      })),
    }).all
  }, [doneItems, onChainAll, route])
  const busyChainAllTarget =
    busyChainKey && busyChainKey.startsWith('all:') ? busyChainKey.slice('all:'.length) : null

  return (
    <>
      <BatchToolbar
        summary={batchJob.summary}
        noticeCount={noticeCount}
        isRunning={batchJob.isRunning}
        isZipping={batchJob.isZipping}
        canStart={!submitDisabled}
        disabledReason={
          submitDisabled
            ? submitHint ?? 'Complete the required options before starting the batch.'
            : null
        }
        zipStem={currentZipStem}
        onZipStemChange={(value) => setCustomZipStem({ key: zipName, value })}
        chainableTools={batchChainTools}
        busyChainTarget={busyChainAllTarget}
        onChainAll={onChainAll ? (href) => onChainAll(doneItems, href) : undefined}
        onStart={() => {
          setZipError(null)
          void batchJob.start()
        }}
        onCancel={batchJob.cancel}
        onRetryFailed={() => {
          setZipError(null)
          void batchJob.retryFailed()
        }}
        onRerunAll={() => {
          setZipError(null)
          setDownloadedIds(new Set())
          void batchJob.rerunAll()
        }}
        onDownloadAll={() => void handleDownloadAll()}
        onClear={() => {
          setZipError(null)
          setDownloadedIds(new Set())
          onClear()
        }}
      />

      {validationError ? <AlertBanner>{validationError}</AlertBanner> : null}
      {fileNotice ? <AlertBanner>{fileNotice}</AlertBanner> : null}
      {zipError ? (
        <AlertBanner onDismiss={() => setZipError(null)}>{zipError}</AlertBanner>
      ) : null}
      {chainError ? (
        <AlertBanner onDismiss={onDismissChainError}>{chainError}</AlertBanner>
      ) : null}
      {unlockError ? <AlertBanner>{unlockError}</AlertBanner> : null}

      <LiveStatusRegion politeness="polite" visuallyHidden={!batchJob.addMessage}>
        {batchJob.addMessage ? (
          <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[11px] text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{batchJob.addMessage}</span>
          </p>
        ) : null}
      </LiveStatusRegion>

      <div className="grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
        <div className="order-1 flex min-w-0 flex-col gap-4 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-var(--navbar-h)-var(--workspace-chrome-h))] lg:overflow-y-auto lg:pr-1">
          {settings}
          <FilePickerButton
            accept={accept}
            multiple
            disabled={batchJob.isRunning}
            className={`inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-3 text-[12px] font-semibold transition-colors ${
              batchJob.isRunning
                ? 'cursor-not-allowed opacity-50'
                : 'cursor-pointer hover:bg-surface-2'
            }`}
            onFilesSelected={(next) => batchJob.addFiles(next)}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add more files
          </FilePickerButton>
          <p className="text-center text-[10px] leading-relaxed text-muted">
            Settings apply to every file. {MAX_BATCH_FILES} files max, {MAX_FILE_SIZE_MB} MB each.
          </p>
        </div>

        <div className="order-2 min-w-0 overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm">
          <div className="flex items-center justify-between gap-3 border-b border-border px-3.5 py-3">
            <span className="text-[13px] font-semibold">Batch queue</span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
              {batchJob.summary.total} file{batchJob.summary.total === 1 ? '' : 's'}
            </span>
          </div>
          <ul data-testid="batch-queue" className="flex max-h-[62vh] flex-col gap-2 overflow-y-auto p-3">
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
                  isUnlocking={busyUnlockItemId === item.id}
                  unlockDisabled={batchJob.isRunning}
                  undownloadedDoneCount={undownloadedDoneCount}
                  isDownloaded={downloadedIds.has(item.id)}
                  onDownload={(id) => markItemsDownloaded([id])}
                  onRemove={handleRemoveFile}
                  onChain={onChainItem}
                  onUnlock={onUnlockItem}
                />
              )
            })}
          </ul>
        </div>
      </div>
    </>
  )
}
