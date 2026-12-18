'use client'

import { useMemo } from 'react'
import { Plus } from 'lucide-react'

import FilePickerButton from '@/components/FilePickerButton'
import BatchQueuePanel from '@/components/tool/BatchQueuePanel'
import { useBatchZipStem } from '@/hooks/useBatchZipStem'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'
import { getBatchChainableTools } from '@/lib/tools'
import type { BatchItem, BatchJob } from '@/hooks/useBatchJob'
import type { RecoveryCode } from '@/hooks/useToolHandoffs'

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
  inlineUnlockEnabled?: boolean
  unlockActionVerb?: string
  busyChainKey?: string | null
  busyRecoveryItemId?: string | null
  busyUnlockItemId?: string | null
  busyOcrItemId?: string | null
  chainError?: string | null
  onDismissChainError?: () => void
  recoveryError?: string | null
  onDismissRecoveryError?: () => void
  unlockError?: string | null
  ocrError?: string | null
  onDismissOcrError?: () => void
  onChainItem?: (item: BatchItem, href: string) => void
  onChainAll?: (items: BatchItem[], href: string) => void
  onRecoverItem?: (item: BatchItem, code: RecoveryCode) => void
  onUnlockItem?: (item: BatchItem) => void
  onOcrItem?: (item: BatchItem) => void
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
  inlineUnlockEnabled = false,
  unlockActionVerb,
  busyChainKey = null,
  busyRecoveryItemId = null,
  busyUnlockItemId = null,
  busyOcrItemId = null,
  chainError = null,
  onDismissChainError,
  recoveryError = null,
  onDismissRecoveryError,
  unlockError = null,
  ocrError = null,
  onDismissOcrError,
  onChainItem,
  onChainAll,
  onRecoverItem,
  onUnlockItem,
  onOcrItem,
  onClear,
}: BatchWorkspaceProps) {
  const { zipStem, resolvedZipName, setZipStem } = useBatchZipStem({
    zipName,
    fallbackStem: 'batch_files',
  })

  const handleRemoveFile = (id: string) => {
    const target = batchJob.items.find((item) => item.id === id)
    if (!target || target.status === 'processing') return
    if (batchJob.items.length === 1) {
      // Last item: route through the guarded clear (onClear) instead of deleting the
      // sole row, so a cancelled confirmation leaves the queue intact.
      onClear()
      return
    }
    batchJob.removeFile(id)
  }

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
      totalBytes: doneItems.reduce((sum, item) => sum + (item.resultBlob?.size ?? 0), 0),
    }).all
  }, [doneItems, onChainAll, route])
  const busyChainAllTarget =
    busyChainKey && busyChainKey.startsWith('all:') ? busyChainKey.slice('all:'.length) : null

  return (
    <BatchQueuePanel
      batchJob={batchJob}
      canStart={!submitDisabled}
      disabledReason={
        submitDisabled
          ? submitHint ?? 'Complete the required options before starting the batch.'
          : null
      }
      zipStem={zipStem}
      onZipStemChange={setZipStem}
      resolvedZipName={resolvedZipName}
      onClear={onClear}
      onRemove={handleRemoveFile}
      route={route}
      inlineUnlockEnabled={inlineUnlockEnabled}
      unlockActionVerb={unlockActionVerb}
      chainableTools={batchChainTools}
      busyChainAllTarget={busyChainAllTarget}
      onChainAll={onChainAll ? (href) => onChainAll(doneItems, href) : undefined}
      busyChainKey={busyChainKey}
      busyRecoveryItemId={busyRecoveryItemId}
      busyUnlockItemId={busyUnlockItemId}
      busyOcrItemId={busyOcrItemId}
      onChainItem={onChainItem}
      onRecoverItem={onRecoverItem}
      onUnlockItem={onUnlockItem}
      onOcrItem={onOcrItem}
      validationError={validationError}
      fileNotice={fileNotice}
      chainError={chainError}
      onDismissChainError={onDismissChainError}
      recoveryError={recoveryError}
      onDismissRecoveryError={onDismissRecoveryError}
      unlockError={unlockError}
      ocrError={ocrError}
      onDismissOcrError={onDismissOcrError}
      sidebar={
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
      }
    />
  )
}
