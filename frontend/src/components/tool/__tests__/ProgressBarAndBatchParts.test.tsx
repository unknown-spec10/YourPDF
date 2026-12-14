import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as api from '@/lib/api'
import ProgressBar from '@/components/ProgressBar'
import { BatchItemRow, BatchToolbar } from '@/components/tool/BatchParts'
import type { BatchItem } from '@/hooks/useBatchJob'

describe('ProgressBar accessibility', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes a labelled progressbar, hides elapsed seconds, and delegates live announcements to its parent', () => {
    vi.useFakeTimers()
    const { container } = render(<ProgressBar message="Rotating PDF..." />)

    const progressbar = screen.getByRole('progressbar', { name: 'Rotating PDF...' })
    expect(progressbar).toBeInTheDocument()
    expect(screen.getByText('Rotating PDF...')).toBeInTheDocument()

    // ProgressBar itself must not mount a live region (avoids duplicate announcements with ToolShell/workflows).
    expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(0)

    act(() => {
      vi.advanceTimersByTime(6000)
    })

    const elapsed = screen.getByText(/\ds$/)
    expect(elapsed).toHaveAttribute('aria-hidden', 'true')
  })

  it('calls custom onCancel when provided and falls back to cancelActiveJob when omitted', () => {
    const cancelSpy = vi.spyOn(api, 'cancelActiveJob').mockResolvedValue(undefined)
    const onCancel = vi.fn()

    const { rerender } = render(<ProgressBar message="Comparing PDFs…" onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(cancelSpy).not.toHaveBeenCalled()

    rerender(<ProgressBar message="Rotating PDF..." />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }))
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    cancelSpy.mockRestore()
  })
})

describe('BatchParts accessibility', () => {
  const baseFile = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })

  it('renders per-item errors and notices as static text without mounting live regions', () => {
    const errorItem: BatchItem = {
      id: '1',
      file: baseFile,
      status: 'error',
      error: 'File is encrypted and cannot be compressed.',
    }
    const noticeItem: BatchItem = {
      id: '2',
      file: new File(['%PDF-1.4'], 'other.pdf', { type: 'application/pdf' }),
      status: 'done',
      notice: 'Already compressed; returned original bytes.',
      downloadUrl: 'blob:other',
      downloadName: 'compressed_other.pdf',
      resultBlob: new Blob(['%PDF-1.4']),
    }

    const { container } = render(
      <ul>
        <BatchItemRow item={errorItem} onRemove={vi.fn()} />
        <BatchItemRow item={noticeItem} onRemove={vi.fn()} />
      </ul>,
    )

    expect(screen.getByText('File is encrypted and cannot be compressed.')).toBeInTheDocument()
    expect(screen.getByText('Already compressed; returned original bytes.')).toBeInTheDocument()
    expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(0)
  })

  it('summarizes batch completion, failures, and notices in a single persistent polite live region', () => {
    const { container, rerender } = render(
      <BatchToolbar
        summary={{ total: 3, done: 0, failed: 0, queued: 3, processing: 0, cancelled: 0 }}
        noticeCount={0}
        isRunning={false}
        canStart
        onStart={vi.fn()}
        onCancel={vi.fn()}
        onRetryFailed={vi.fn()}
        onDownloadAll={vi.fn()}
        onClear={vi.fn()}
      />,
    )

    const liveRegions = container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')
    expect(liveRegions).toHaveLength(1)
    expect(liveRegions[0]).toHaveAttribute('role', 'status')
    expect(liveRegions[0]).toHaveAttribute('aria-live', 'polite')
    expect(liveRegions[0]).toHaveTextContent('0 of 3 files complete.')

    rerender(
      <BatchToolbar
        summary={{ total: 3, done: 1, failed: 2, queued: 0, processing: 0, cancelled: 0 }}
        noticeCount={1}
        isRunning={false}
        canStart
        onStart={vi.fn()}
        onCancel={vi.fn()}
        onRetryFailed={vi.fn()}
        onDownloadAll={vi.fn()}
        onClear={vi.fn()}
      />,
    )

    const updatedRegions = container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')
    expect(updatedRegions).toHaveLength(1)
    expect(updatedRegions[0]).toBe(liveRegions[0])
    expect(updatedRegions[0]).toHaveTextContent('1 of 3 files complete, 2 failed, 1 with notices.')
  })
})
