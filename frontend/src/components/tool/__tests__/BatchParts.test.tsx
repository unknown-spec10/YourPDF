import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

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

  it('renders an Unlock PDF action button for ENCRYPTED_PDF rows and invokes onUnlock', () => {
    const onUnlock = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          onRemove={vi.fn()}
          onUnlock={onUnlock}
        />
      </ul>,
    )

    const button = screen.getByRole('button', { name: /Unlock PDF/i })
    fireEvent.click(button)
    expect(onUnlock).toHaveBeenCalledWith(baseErrorItem)
  })

  it('hides the Unlock PDF button on /unlock or for non-encrypted errors', () => {
    const { rerender } = render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/unlock"
          onRemove={vi.fn()}
          onUnlock={vi.fn()}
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
          onUnlock={vi.fn()}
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
    const onUnlock = vi.fn()
    render(
      <ul>
        <BatchItemRow
          item={baseErrorItem}
          route="/compress"
          undownloadedDoneCount={2}
          onRemove={vi.fn()}
          onUnlock={onUnlock}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/i }))
    expect(onUnlock).not.toHaveBeenCalled()
    expect(
      screen.getByText(/2 finished files have not been downloaded yet\. Leave this queue to unlock\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Open Unlock PDF' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    expect(onUnlock).toHaveBeenCalledWith(baseErrorItem)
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
      screen.getByText(/3 other finished files have not been downloaded yet\. Leave this queue\?/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Continue compressed_q2\.pdf with another tool/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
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
          onUnlock={vi.fn()}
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
          onUnlock={vi.fn()}
        />
      </ul>,
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
  })
})
