import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const panelMocks = vi.hoisted(() => ({
  push: vi.fn(),
  submitJob: vi.fn(),
  encryptedNames: new Set<string>(),
  usePdfEncryptedFilesSpy: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: panelMocks.push }),
  usePathname: () => '/compress',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: panelMocks.submitJob }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfEncryptedFiles: (files: ReadonlyArray<File>, enabled = true) => {
    panelMocks.usePdfEncryptedFilesSpy(files, enabled)
    if (!enabled) return new Set<File>()
    return new Set(files.filter((file) => panelMocks.encryptedNames.has(file.name)))
  },
}))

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
    replaceFile: vi.fn(),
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
  beforeEach(() => {
    vi.clearAllMocks()
    panelMocks.encryptedNames = new Set()
  })

  it('renders BatchToolbar, alerts, LiveStatusRegion addMessage, and BatchItemRow items', () => {
    const clearZipError = vi.fn()
    const onDismissChainError = vi.fn()
    const onDismissRecoveryError = vi.fn()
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
        recoveryError="Unlock failed."
        onDismissRecoveryError={onDismissRecoveryError}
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
    expect(onDismissRecoveryError).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha.pdf' }))
    expect(onRemove).toHaveBeenCalledWith('item-1')
  })

  it('keeps recoveryError non-dismissible when onDismissRecoveryError is omitted', () => {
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
        recoveryError="Unlock handoff failed."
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

  it('pre-scans encrypted PDFs when inlineUnlockEnabled, unlocks in place without retrying queued items, and skips pre-scan on /unlock', async () => {
    panelMocks.encryptedNames = new Set(['beta.pdf'])
    panelMocks.submitJob.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
      json: async () => ({}),
    })

    const replaceFile = vi.fn()
    const retryItem = vi.fn().mockResolvedValue(undefined)
    const batchJob = createBatchJob({ replaceFile, retryItem })

    const { rerender } = render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="compress_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="compress_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/compress"
        inlineUnlockEnabled
        unlockActionVerb="compressing"
      />,
    )

    expect(panelMocks.usePdfEncryptedFilesSpy).toHaveBeenCalledWith(
      batchJob.items.map((item) => item.file),
      true,
    )
    expect(screen.getByText('Password-protected')).toBeInTheDocument()
    expect(screen.getByText('Queued')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Unlock beta\.pdf/i }))
    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'unlock-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() => expect(replaceFile).toHaveBeenCalledTimes(1))
    expect(replaceFile.mock.calls[0][0]).toBe('item-2')
    expect((replaceFile.mock.calls[0][1] as File).name).toBe('beta.pdf')
    expect(retryItem).not.toHaveBeenCalled()

    // On /unlock, encryption pre-scan is disabled even if inlineUnlockEnabled is passed.
    panelMocks.usePdfEncryptedFilesSpy.mockClear()
    rerender(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="unlock_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="unlock_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/unlock"
        inlineUnlockEnabled
      />,
    )
    expect(panelMocks.usePdfEncryptedFilesSpy).toHaveBeenCalledWith(
      batchJob.items.map((item) => item.file),
      false,
    )
    expect(screen.queryByText('Password-protected')).toBeNull()
  })

  it('holds an inline unlock result while a batch is running and applies it after the run finishes', async () => {
    panelMocks.encryptedNames = new Set(['beta.pdf'])
    let resolveUnlock!: (value: unknown) => void
    panelMocks.submitJob.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUnlock = resolve
      }),
    )
    const lockedFile = new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' })
    const replaceFile = vi.fn()
    const retryItem = vi.fn().mockResolvedValue(undefined)
    const makeJob = (isRunning: boolean) =>
      createBatchJob({
        items: [{ id: 'item-2', file: lockedFile, status: 'queued' }],
        isRunning,
        replaceFile,
        retryItem,
      })

    const { rerender } = render(
      <BatchQueuePanel
        batchJob={makeJob(false)}
        canStart
        zipStem="compress_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="compress_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/compress"
        inlineUnlockEnabled
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Unlock beta\.pdf/i }))
    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    const startButton = screen.getByRole('button', { name: /Process 1 file/i })
    await waitFor(() => expect(startButton).toBeDisabled())

    // The batch starts while unlock is still pending; the unlocked file must not be dropped.
    rerender(
      <BatchQueuePanel
        batchJob={makeJob(true)}
        canStart
        zipStem="compress_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="compress_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/compress"
        inlineUnlockEnabled
      />,
    )
    resolveUnlock({
      ok: true,
      status: 200,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
      json: async () => ({}),
    })
    await waitFor(() => expect(panelMocks.submitJob).toHaveBeenCalled())
    expect(replaceFile).not.toHaveBeenCalled()

    rerender(
      <BatchQueuePanel
        batchJob={makeJob(false)}
        canStart
        zipStem="compress_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="compress_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/compress"
        inlineUnlockEnabled
      />,
    )
    await waitFor(() => expect(replaceFile).toHaveBeenCalledTimes(1))
    expect(replaceFile.mock.calls[0][0]).toBe('item-2')
    expect((replaceFile.mock.calls[0][1] as File).name).toBe('beta.pdf')
  })

  it('auto-retries an ENCRYPTED_PDF failed row after inline unlock when idle and canStart is true', async () => {
    panelMocks.submitJob.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
      json: async () => ({}),
    })

    const replaceFile = vi.fn()
    const retryItem = vi.fn().mockResolvedValue(undefined)
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const batchJob = createBatchJob({
      items: [
        {
          id: 'item-err',
          file: lockedFile,
          status: 'error',
          error: 'This PDF is password-protected.',
          errorCode: 'ENCRYPTED_PDF',
        },
      ],
      replaceFile,
      retryItem,
    })

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="workflow_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="workflow_batch.zip"
        onClear={vi.fn()}
        onRemove={vi.fn()}
        route="/workflows"
        inlineUnlockEnabled
        unlockActionVerb="running this workflow"
      />,
    )

    expect(screen.getByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'unlock-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() => expect(replaceFile).toHaveBeenCalledTimes(1))
    expect(retryItem).toHaveBeenCalledWith('item-err')
  })

  it('defaults onRemove to batchJob.removeFile when multiple items exist and ignores processing rows', () => {
    const fileA = new File(['%PDF-1.4'], 'running.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4'], 'queued.pdf', { type: 'application/pdf' })
    const removeFile = vi.fn()
    const onClear = vi.fn()
    const batchJob = createBatchJob({
      items: [
        { id: 'item-1', file: fileA, status: 'processing' },
        { id: 'item-2', file: fileB, status: 'queued' },
      ],
      removeFile,
    })

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="workflow_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="workflow_batch.zip"
        onClear={onClear}
        route="/workflows"
      />,
    )

    const runningRemoveBtn = screen.getByRole('button', { name: 'Remove running.pdf' })
    expect(runningRemoveBtn).toBeDisabled()
    fireEvent.click(runningRemoveBtn)
    expect(removeFile).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()

    // Non-processing row can still be removed even while another row is processing.
    fireEvent.click(screen.getByRole('button', { name: 'Remove queued.pdf' }))
    expect(removeFile).toHaveBeenCalledWith('item-2')
    expect(onClear).not.toHaveBeenCalled()
  })

  it('routes removing the sole remaining item through onClear instead of batchJob.removeFile', () => {
    const fileA = new File(['%PDF-1.4'], 'only.pdf', { type: 'application/pdf' })
    const removeFile = vi.fn()
    const onClear = vi.fn()
    const batchJob = createBatchJob({
      items: [
        {
          id: 'item-1',
          file: fileA,
          status: 'done',
          resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          downloadName: 'workflow_only.pdf',
        },
      ],
      undownloadedDoneCount: 1,
      hasUnprotectedResults: true,
      removeFile,
    })

    render(
      <BatchQueuePanel
        batchJob={batchJob}
        canStart
        zipStem="workflow_batch"
        onZipStemChange={vi.fn()}
        resolvedZipName="workflow_batch.zip"
        onClear={onClear}
        route="/workflows"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Remove only.pdf' }))
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(removeFile).not.toHaveBeenCalled()
  })
})
