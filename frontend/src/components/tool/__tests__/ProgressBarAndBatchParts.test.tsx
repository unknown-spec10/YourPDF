import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ProgressBar from '@/components/ProgressBar'
import { BatchItemRow } from '@/components/tool/BatchParts'
import type { BatchItem } from '@/hooks/useBatchJob'

describe('ProgressBar accessibility', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes the status message via role="status" and aria-live="polite" while hiding elapsed seconds', () => {
    vi.useFakeTimers()
    render(<ProgressBar message="Rotating PDF..." />)

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('Rotating PDF...')

    act(() => {
      vi.advanceTimersByTime(6000)
    })

    const elapsed = screen.getByText(/\ds$/)
    expect(elapsed).toHaveAttribute('aria-hidden', 'true')
  })
})

describe('BatchItemRow accessibility', () => {
  const baseFile = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })

  it('renders item.error with role="alert"', () => {
    const item: BatchItem = {
      id: '1',
      file: baseFile,
      status: 'error',
      error: 'File is encrypted and cannot be compressed.',
    }

    render(
      <ul>
        <BatchItemRow item={item} onRemove={vi.fn()} />
      </ul>,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('File is encrypted and cannot be compressed.')
  })

  it('renders item.notice with role="status"', () => {
    const item: BatchItem = {
      id: '2',
      file: baseFile,
      status: 'done',
      notice: 'Already compressed; returned original bytes.',
      downloadUrl: 'blob:report',
      downloadName: 'compressed_report.pdf',
      resultBlob: new Blob(['%PDF-1.4']),
    }

    render(
      <ul>
        <BatchItemRow item={item} onRemove={vi.fn()} />
      </ul>,
    )

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('Already compressed; returned original bytes.')
  })
})
