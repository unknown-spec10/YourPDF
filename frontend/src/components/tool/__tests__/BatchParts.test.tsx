import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BatchItemRow, BatchToolbar } from '../BatchParts'
import type { BatchItem } from '@/hooks/useBatchJob'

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
})
