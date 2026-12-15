import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import BatchQueuePanel from '../BatchQueuePanel'
import type { BatchItem, BatchJob } from '@/hooks/useBatchJob'

function createBatchJob(overrides: Partial<BatchJob> = {}): BatchJob {
  const fileA = new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' })
  const fileB = new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' })
  const items: BatchItem[] = overrides.items ?? [
    { id: 'item-1', file: fileA, status: 'queued' },
    { id: 'item-2', file: fileB, status: 'queued' },
  ]
  return {
    items,
    summary: {
      total: items.length,
      queued: items.filter((item) => item.status === 'queued').length,
      processing: items.filter((item) => item.status === 'processing').length,
      done: items.filter((item) => item.status === 'done').length,
      failed: items.filter((item) => item.status === 'error').length,
      cancelled: items.filter((item) => item.status === 'cancelled').length,
    },
    isRunning: false,
    isZipping: false,
    zipError: null,
    clearZipError: vi.fn(),
    addMessage: null,
    downloadedIds: new Set<string>(),
    undownloadedDoneCount: 0,
    hasUnprotectedResults: false,
    addFiles: vi.fn(),
    removeFile: vi.fn(),
    start: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn(),
    retryItem: vi.fn().mockResolvedValue(undefined),
    retryFailed: vi.fn().mockResolvedValue(undefined),
    rerunAll: vi.fn().mockResolvedValue(undefined),
    downloadAllZip: vi.fn().mockResolvedValue(undefined),
    markDownloaded: vi.fn(),
    reset: vi.fn(),
    ...overrides,
  }
}

describe('BatchQueuePanel', () => {
  it('renders BatchToolbar, alerts, LiveStatusRegion addMessage, and BatchItemRow items', () => {
    const clearZipError = vi.fn()
    const onDismissChainError = vi.fn()
    const onDismissUnlockError = vi.fn()
    const onRemove = vi.fn()
    const batchJob = createBatchJob({
      zipError: 'ZIP creation failed.',
      clearZipError,
      addMessage: 'Skipped 1 non-PDF file.',
    })

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="workflow_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="workflow_batch.zip"
        onClear={vi.fn()}
        onRemove={onRemove}
        route="/workflows"
        validationError="Check required options."
        fileNotice="Ignored 1 oversized file."
        chainError="Chain failed."
        onDismissChainError={onDismissChainError}
        unlockError="Unlock failed."
        onDismissUnlockError={onDismissUnlockError}
      />,
    )

    expect(screen.getByText('Batch queue')).toBeInTheDocument()
    expect(screen.getByText('2 files')).toBeInTheDocument()
    expect(screen.getByText('alpha.pdf')).toBeInTheDocument()
    expect(screen.getByText('beta.pdf')).toBeInTheDocument()
    expect(screen.getByText('Check required options.')).toBeInTheDocument()
    expect(screen.getByText('Ignored 1 oversized file.')).toBeInTheDocument()
    expect(screen.getByText('ZIP creation failed.')).toBeInTheDocument()
    expect(screen.getByText('Chain failed.')).toBeInTheDocument()
    expect(screen.getByText('Unlock failed.')).toBeInTheDocument()
    expect(screen.getByText('Skipped 1 non-PDF file.')).toBeInTheDocument()

    const dismissButtons = screen.getAllByRole('button', { name: 'Dismiss alert' })
    expect(dismissButtons).toHaveLength(3)
    fireEvent.click(dismissButtons[0])
    fireEvent.click(dismissButtons[1])
    fireEvent.click(dismissButtons[2])
    expect(clearZipError).toHaveBeenCalledTimes(1)
    expect(onDismissChainError).toHaveBeenCalledTimes(1)
    expect(onDismissUnlockError).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha.pdf' }))
    expect(onRemove).toHaveBeenCalledWith('item-1')
  })

  it('keeps unlockError non-dismissible when onDismissUnlockError is omitted', () => {
    const batchJob = createBatchJob()

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="batch_files"
        onZipStemChange={vi.fn()}
        resolvedZipName="batch_files.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        unlockError="Unlock handoff failed."
      />,
    )

    expect(screen.getByText('Unlock handoff failed.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Dismiss alert' })).toBeNull()
  })

  it('supports optional sidebar, queueHeader, and queueFooter slots', () => {
    const batchJob = createBatchJob()

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="custom_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="custom_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        sidebar={<aside data-testid="settings-sidebar">Settings</aside>}
        queueHeader={<div data-testid="custom-header">Custom queue header</div>}
        queueFooter={<div data-testid="custom-footer">Custom queue footer</div>}
      />,
    )

    expect(screen.getByTestId('settings-sidebar')).toBeInTheDocument()
    expect(screen.getByTestId('custom-header')).toBeInTheDocument()
    expect(screen.getByTestId('custom-footer')).toBeInTheDocument()
    expect(screen.getByTestId('batch-queue')).toBeInTheDocument()
  })
})
