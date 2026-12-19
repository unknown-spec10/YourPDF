import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const batchPartsMocks = vi.hoisted(() => ({
  push: vi.fn(),
  submitJob: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: batchPartsMocks.push }),
  usePathname: () => '/compress',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: batchPartsMocks.submitJob }
})

import { BatchItemRow, BatchToolbar } from '../BatchParts'
import type { BatchItem } from '@/hooks/useBatchJob'
import { getBatchChainableTools } from '@/lib/tools'

function renderToolbar(overrides: Partial<Parameters<typeof BatchToolbar>[0]> = {}) {
  return render(
    <BatchToolbar
      summary={{ total: 2, done: 2, failed: 0, queued: 0, processing: 0, cancelled: 0 }}
      isRunning={false}
      isZipping={false}
      canStart
      onStart={vi.fn()}
      onCancel={vi.fn()}
      onRetryFailed={vi.fn()}
      onDownloadAll={vi.fn()}
      onClear={vi.fn()}
      {...overrides}
    />,
  )
}

describe('BatchToolbar', () => {
  it('renders an enabled Download All (.zip) button when not zipping', () => {
    renderToolbar({ isZipping: false })

    const button = screen.getByRole('button', { name: 'Download All (.zip)' })
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'false')
  })

  it('disables the download button, sets aria-busy, and renders Creating ZIP... while isZipping is true', () => {
    renderToolbar({ isZipping: true })

    const button = screen.getByRole('button', { name: 'Creating ZIP...' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByRole('button', { name: 'Download All (.zip)' })).toBeNull()
  })

  it('renders Continue all with searchable popover when summary.done > 0 and tools exist', () => {
    const onChainAll = vi.fn()
    const chainableTools = getBatchChainableTools({
      route: '/compress',
      files: [
        { mimeType: 'application/pdf', fileName: 'a.pdf' },
        { mimeType: 'application/pdf', fileName: 'b.pdf' },
      ],
    }).all

    renderToolbar({ chainableTools, onChainAll })

    const trigger = screen.getByRole('button', { name: /Continue all with/i })
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: 'Continue all with' })
    expect(dialog).toHaveAttribute('data-chain-popover', 'open')
    expect(screen.getByText('Organize')).toBeInTheDocument()
    expect(screen.getByText('Security')).toBeInTheDocument()

    const search = screen.getByRole('searchbox', { name: 'Search compatible tools' })
    fireEvent.change(search, { target: { value: 'page numbers' } })
    expect(screen.getByRole('button', { name: 'Add Page Numbers' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Merge PDF' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    expect(onChainAll).toHaveBeenCalledWith('/add-page-numbers')
    expect(screen.queryByRole('dialog', { name: 'Continue all with' })).toBeNull()
  })

  it('guards Continue all with when failed, queued, or cancelled items remain and lets the user stay or continue', () => {
    const onChainAll = vi.fn()
    const chainableTools = getBatchChainableTools({
      route: '/compress',
      files: [
        { mimeType: 'application/pdf', fileName: 'a.pdf' },
        { mimeType: 'application/pdf', fileName: 'b.pdf' },
      ],
    }).all

    renderToolbar({
      summary: { total: 4, done: 2, failed: 1, queued: 1, processing: 0, cancelled: 0 },
      chainableTools,
      onChainAll,
    })

    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))

    expect(onChainAll).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        /Only 2 finished files will continue to Add Page Numbers\. 1 failed and 1 queued file will be left behind\. Continue anyway\?/i,
      ),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()
    expect(onChainAll).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue with 2 finished' }))

    expect(onChainAll).toHaveBeenCalledWith('/add-page-numbers')
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()
  })

  it('formats singular finished count and all three left-behind categories accurately', () => {
    const onChainAll = vi.fn()
    const chainableTools = getBatchChainableTools({
      route: '/compress',
      files: [{ mimeType: 'application/pdf', fileName: 'a.pdf' }],
    }).all

    renderToolbar({
      summary: { total: 5, done: 1, failed: 1, queued: 1, processing: 0, cancelled: 2 },
      chainableTools,
      onChainAll,
    })

    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))

    expect(
      screen.getByText(
        /Only 1 finished file will continue to Add Page Numbers\. 1 failed, 1 queued, and 2 cancelled files will be left behind\. Continue anyway\?/i,
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with 1 finished' })).toBeInTheDocument()
  })

  it('clears pending bulk-chain confirmation when the batch starts running, resets, or finishes remaining items', () => {
    const onChainAll = vi.fn()
    const chainableTools = getBatchChainableTools({
      route: '/compress',
      files: [
        { mimeType: 'application/pdf', fileName: 'a.pdf' },
        { mimeType: 'application/pdf', fileName: 'b.pdf' },
      ],
    }).all

    const baseProps = {
      isRunning: false,
      isZipping: false,
      canStart: true,
      chainableTools,
      onChainAll,
      onStart: vi.fn(),
      onCancel: vi.fn(),
      onRetryFailed: vi.fn(),
      onDownloadAll: vi.fn(),
      onClear: vi.fn(),
    }

    const { rerender } = render(
      <BatchToolbar
        {...baseProps}
        summary={{ total: 3, done: 2, failed: 1, queued: 0, processing: 0, cancelled: 0 }}
      />,
    )

    // 1. Trigger confirmation, then start running -> clears and stays cleared if retry fails again
    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    expect(screen.getByRole('button', { name: 'Continue with 2 finished' })).toBeInTheDocument()

    rerender(
      <BatchToolbar
        {...baseProps}
        isRunning
        summary={{ total: 3, done: 2, failed: 0, queued: 0, processing: 1, cancelled: 0 }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()

    rerender(
      <BatchToolbar
        {...baseProps}
        isRunning={false}
        summary={{ total: 3, done: 2, failed: 1, queued: 0, processing: 0, cancelled: 0 }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()

    // 2. Trigger confirmation, then all remaining items finish/are removed -> clears
    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    expect(screen.getByRole('button', { name: 'Continue with 2 finished' })).toBeInTheDocument()

    rerender(
      <BatchToolbar
        {...baseProps}
        summary={{ total: 2, done: 2, failed: 0, queued: 0, processing: 0, cancelled: 0 }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()

    // 3. Trigger confirmation, then reset (total: 0) -> clears
    rerender(
      <BatchToolbar
        {...baseProps}
        summary={{ total: 3, done: 2, failed: 0, queued: 1, processing: 0, cancelled: 0 }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    expect(screen.getByRole('button', { name: 'Continue with 2 finished' })).toBeInTheDocument()

    rerender(
      <BatchToolbar
        {...baseProps}
        summary={{ total: 0, done: 0, failed: 0, queued: 0, processing: 0, cancelled: 0 }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()
  })
})

describe('BatchItemRow unlock handoff', () => {
  const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })

  const baseErrorItem: BatchItem = {
    id: 'row-1',
    file: lockedFile,
    status: 'error',
    error: 'Unlock this PDF before compressing it.',
    errorCode: 'ENCRYPTED_PDF',
  }

  it('renders an Unlock PDF action button for ENCRYPTED_PDF rows and invokes onRecover', () => {
    const onRecover = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          onRemove={vi.fn()}
          onRecover={onRecover}
        />
      </ul>,
    )

    const button = screen.getByRole('button', { name: /Unlock PDF/i })
    fireEvent.click(button)
    expect(onRecover).toHaveBeenCalledWith(baseErrorItem, 'ENCRYPTED_PDF')
  })

  it('hides the Unlock PDF button on /unlock or for non-encrypted errors', () => {
    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/unlock"
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: /Unlock PDF/i })).toBeNull()

    rerender(
      <ul>
        <BatchItemRow
          item={{ ...baseErrorItem, errorCode: 'CORRUPT_PDF' }}
          route="/compress"
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: /Unlock PDF/i })).toBeNull()
  })

  it('sets data-chain-popover="open" on the row while the Continue popover is open and closes on Escape', () => {
    const doneItem: BatchItem = {
      id: 'row-done',
      file: lockedFile,
      status: 'done',
      downloadUrl: 'blob:done',
      downloadName: 'compressed_locked.pdf',
      resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }
    render(
      <ul>
        <BatchItemRow
          item={doneItem}
          route="/compress"
          onRemove={vi.fn()}
          onChain={vi.fn()}
        />
      </ul>,
    )

    const row = screen.getByRole('listitem')
    expect(row).not.toHaveAttribute('data-chain-popover')

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_locked\.pdf with another tool/i }))
    expect(row).toHaveAttribute('data-chain-popover', 'open')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(row).not.toHaveAttribute('data-chain-popover')
  })

  it('shows an inline confirmation strip when undownloaded finished items remain', () => {
    const onRecover = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          undownloadedDoneCount={2}
          onRemove={vi.fn()}
          onRecover={onRecover}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/i }))
    expect(onRecover).not.toHaveBeenCalled()
    expect(
      screen.getByText(/2 finished files have not been downloaded yet\. Leave this queue to unlock\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Open Unlock PDF' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    expect(onRecover).toHaveBeenCalledWith(baseErrorItem, 'ENCRYPTED_PDF')
  })

  it('notifies onDownload when clicking an individual done item download link', () => {
    const onDownload = vi.fn()
    const doneItem: BatchItem = {
      id: 'done-1',
      file: lockedFile,
      status: 'done',
      downloadUrl: 'blob:done-1',
      downloadName: 'compressed_locked.pdf',
      resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }
    render(
      <ul>
        <BatchItemRow item={doneItem} route="/compress" onDownload={onDownload} onRemove={vi.fn()} />
      </ul>,
    )

    fireEvent.click(screen.getByRole('link', { name: /Download compressed_locked\.pdf/i }))
    expect(onDownload).toHaveBeenCalledWith('done-1')
  })

  it('guards single-row Continue with an inline confirmation strip when other finished files are undownloaded', () => {
    const onChain = vi.fn()
    const doneItem: BatchItem = {
      id: 'done-2',
      file: lockedFile,
      status: 'done',
      downloadUrl: 'blob:done-2',
      downloadName: 'compressed_q2.pdf',
      resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }

    render(
      <ul>
        <BatchItemRow
          item={doneItem}
          route="/compress"
          undownloadedDoneCount={4}
          isDownloaded={false}
          onRemove={vi.fn()}
          onChain={onChain}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_q2\.pdf with another tool/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    expect(onChain).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        /3 other finished files have not been downloaded yet\. Leave this queue to open Sign PDF\?/i,
      ),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_q2\.pdf with another tool/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    expect(onChain).toHaveBeenCalledWith(doneItem, '/sign')
  })

  it('does not subtract a downloaded row from undownloadedDoneCount and skips guard when none remain', () => {
    const onChain = vi.fn()
    const doneItem: BatchItem = {
      id: 'done-3',
      file: lockedFile,
      status: 'done',
      downloadUrl: 'blob:done-3',
      downloadName: 'compressed_a.pdf',
      resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }

    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={doneItem}
          route="/compress"
          undownloadedDoneCount={1}
          isDownloaded
          onRemove={vi.fn()}
          onChain={onChain}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_a\.pdf with another tool/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    expect(onChain).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        /1 other finished file has not been downloaded yet\. Leave this queue to open Sign PDF\?/i,
      ),
    ).toBeInTheDocument()

    // Once all finished files are downloaded, Continue navigates immediately
    rerender(
      <ul>
        <BatchItemRow
          item={doneItem}
          route="/compress"
          undownloadedDoneCount={0}
          isDownloaded
          onRemove={vi.fn()}
          onChain={onChain}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_a\.pdf with another tool/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    expect(onChain).toHaveBeenCalledWith(doneItem, '/sign')
  })

  it('renders an inline Retry button on failed rows alongside Unlock PDF and respects retryDisabled', () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          onRetry={onRetry}
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )

    const retryButton = screen.getByRole('button', { name: 'Retry' })
    expect(retryButton).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /Unlock PDF/i })).toBeInTheDocument()

    fireEvent.click(retryButton)
    expect(onRetry).toHaveBeenCalledWith(baseErrorItem.id)

    rerender(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          retryDisabled
          onRetry={onRetry}
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
  })
})

describe('BatchItemRow repair handoff', () => {
  const damagedFile = new File(['%PDF-1.4\nbroken'], 'damaged.pdf', { type: 'application/pdf' })

  const corruptErrorItem: BatchItem = {
    id: 'row-corrupt-1',
    file: damagedFile,
    status: 'error',
    error: 'This file could not be read as a PDF. It may be corrupt or truncated.',
    errorCode: 'CORRUPT_PDF',
  }

  it('renders a Repair PDF button (not Unlock PDF) for CORRUPT_PDF rows and invokes onRecover', () => {
    const onRecover = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={corruptErrorItem}
          route="/compress"
          onRemove={vi.fn()}
          onRecover={onRecover}
        />
      </ul>,
    )

    expect(screen.queryByRole('button', { name: /Unlock PDF/i })).toBeNull()
    const repairButton = screen.getByRole('button', { name: /Repair PDF/i })
    fireEvent.click(repairButton)
    expect(onRecover).toHaveBeenCalledWith(corruptErrorItem, 'CORRUPT_PDF')
  })

  it('triggers unified onRecover with CORRUPT_PDF and confirms when undownloaded results remain', () => {
    const onRecover = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={corruptErrorItem}
          route="/flatten"
          undownloadedDoneCount={1}
          onRemove={vi.fn()}
          onRecover={onRecover}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(onRecover).not.toHaveBeenCalled()
    expect(
      screen.getByText(/1 finished file has not been downloaded yet\. Leave this queue to repair\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Open Repair PDF' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Repair PDF' }))
    expect(onRecover).toHaveBeenCalledWith(corruptErrorItem, 'CORRUPT_PDF')
  })

  it('hides Repair PDF when the current route normalizes to /repair and disables while running', () => {
    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={corruptErrorItem}
          route="/repair/"
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: /Repair PDF/i })).toBeNull()

    rerender(
      <ul>
        <BatchItemRow
          item={corruptErrorItem}
          route="/compress"
          recoveryDisabled
          onRemove={vi.fn()}
          onRecover={vi.fn()}
        />
      </ul>,
    )
    expect(screen.getByRole('button', { name: /Repair PDF/i })).toBeDisabled()
  })
})

describe('BatchItemRow OCR handoff', () => {
  const scannedFile = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
  const scannedDoneItem: BatchItem = {
    id: 'row-ocr',
    file: scannedFile,
    status: 'done',
    downloadUrl: 'blob:scan',
    downloadName: 'converted_scan.xlsx',
    resultBlob: new Blob(['x'], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    notice:
      'This PDF appears to be scanned and contains no selectable tables. Run OCR PDF first, then convert to Excel.',
    noticeCode: 'SCANNED_NO_TABLES',
  }

  it('renders a Run OCR PDF action for SCANNED_NO_TABLES rows and invokes onOcr', () => {
    const onOcr = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={scannedDoneItem}
          route="/pdf-to-xlsx"
          onRemove={vi.fn()}
          onOcr={onOcr}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Run OCR PDF/i }))
    expect(onOcr).toHaveBeenCalledWith(scannedDoneItem)
  })

  it('hides the Run OCR PDF action on /ocr or for other notices and respects ocrDisabled', () => {
    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={scannedDoneItem}
          route="/ocr"
          onRemove={vi.fn()}
          onOcr={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: /Run OCR PDF/i })).toBeNull()

    rerender(
      <ul>
        <BatchItemRow
          item={{ ...scannedDoneItem, noticeCode: 'NO_TABLES_FOUND' }}
          route="/pdf-to-xlsx"
          onRemove={vi.fn()}
          onOcr={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: /Run OCR PDF/i })).toBeNull()

    rerender(
      <ul>
        <BatchItemRow
          item={scannedDoneItem}
          route="/pdf-to-xlsx"
          ocrDisabled
          onRemove={vi.fn()}
          onOcr={vi.fn()}
        />
      </ul>,
    )
    expect(screen.getByRole('button', { name: /Run OCR PDF/i })).toBeDisabled()
  })

  it('confirms before leaving the queue when other finished items are undownloaded', () => {
    const onOcr = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={scannedDoneItem}
          route="/pdf-to-xlsx"
          undownloadedDoneCount={2}
          onRemove={vi.fn()}
          onOcr={onOcr}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Run OCR PDF/i }))
    expect(onOcr).not.toHaveBeenCalled()
    expect(
      screen.getByText(/2 finished files have not been downloaded yet\. Leave this queue to run OCR\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Open OCR PDF' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Run OCR PDF/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Open OCR PDF' }))
    expect(onOcr).toHaveBeenCalledWith(scannedDoneItem)
  })
})

describe('BatchItemRow inline unlock', () => {
  const lockedFile = new File(['%PDF-1.4 locked'], 'Payroll_Confidential.pdf', {
    type: 'application/pdf',
  })

  it('shows Password-protected badge and collapsed Unlock toggle upfront, expands inline card, and calls onInlineUnlock', async () => {
    batchPartsMocks.submitJob.mockReset()
    batchPartsMocks.submitJob.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
      json: async () => ({}),
    })

    const onInlineUnlock = vi.fn()
    const onRemove = vi.fn()
    const queuedItem: BatchItem = {
      id: 'row-locked-1',
      file: lockedFile,
      status: 'queued',
    }

    render(
      <ul>
        <BatchItemRow
          item={queuedItem}
          route="/compress"
          isEncrypted
          unlockActionVerb="compressing"
          onRemove={onRemove}
          onInlineUnlock={onInlineUnlock}
        />
      </ul>,
    )

    // Collapsed by default: single-line density with Password-protected badge and Unlock toggle.
    expect(screen.getByText('Password-protected')).toBeInTheDocument()
    expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()

    const toggle = screen.getByRole('button', { name: /Unlock Payroll_Confidential\.pdf/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(
      screen.getByText(/Enter the password to unlock and continue compressing in place\./i),
    ).toBeInTheDocument()

    const input = screen.getByLabelText('PDF password')
    fireEvent.change(input, { target: { value: 'unlock-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() => expect(onInlineUnlock).toHaveBeenCalledTimes(1))
    const [calledItem, unlockedFile] = onInlineUnlock.mock.calls[0] as [BatchItem, File]
    expect(calledItem).toBe(queuedItem)
    expect(unlockedFile.name).toBe('Payroll_Confidential.pdf')
  })

  it('auto-opens InlinePdfUnlockCard on ENCRYPTED_PDF error, guards Open Unlock PDF fallback, and supports Remove file', () => {
    const onRecover = vi.fn()
    const onRemove = vi.fn()
    const errorItem: BatchItem = {
      id: 'row-locked-err',
      file: lockedFile,
      status: 'error',
      error: 'Unlock this PDF before compressing it.',
      errorCode: 'ENCRYPTED_PDF',
    }

    render(
      <ul>
        <BatchItemRow
          item={errorItem}
          route="/compress"
          undownloadedDoneCount={2}
          unlockActionVerb="compressing"
          onRemove={onRemove}
          onRecover={onRecover}
          onInlineUnlock={vi.fn()}
        />
      </ul>,
    )

    expect(screen.getByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    // Secondary Open Unlock PDF fallback is guarded by the undownloaded results warning.
    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    expect(onRecover).not.toHaveBeenCalled()
    expect(
      screen.getByText(/2 finished files have not been downloaded yet\. Leave this queue to unlock\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(
      screen.queryByText(/2 finished files have not been downloaded yet/i),
    ).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    expect(onRecover).toHaveBeenCalledWith(errorItem, 'ENCRYPTED_PDF')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(onRemove).toHaveBeenCalledWith('row-locked-err')
  })

  it('disables inline unlock controls while batch is running and hides inline unlock on /unlock', () => {
    const errorItem: BatchItem = {
      id: 'row-locked-running',
      file: lockedFile,
      status: 'error',
      error: 'Unlock this PDF before compressing it.',
      errorCode: 'ENCRYPTED_PDF',
    }

    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={errorItem}
          route="/compress"
          recoveryDisabled
          onRemove={vi.fn()}
          onInlineUnlock={vi.fn()}
        />
      </ul>,
    )

    expect(screen.getByLabelText('PDF password')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Unlock & continue/i })).toBeDisabled()

    rerender(
      <ul>
        <BatchItemRow
          item={errorItem}
          route="/unlock"
          isEncrypted
          onRemove={vi.fn()}
          onInlineUnlock={vi.fn()}
        />
      </ul>,
    )
    expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()
    expect(screen.queryByText('Password-protected')).toBeNull()
  })
})
