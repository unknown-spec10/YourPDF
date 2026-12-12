import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/split',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div data-testid="pdf-modal" /> }))
vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page, title }: { page: number; title: string }) => (
    <div data-testid={`pdf-page-${page}`}>{title}</div>
  ),
}))
vi.mock('@/components/tool/ZoomDialog', () => ({
  default: ({ open, title }: { open: boolean; title: string }) =>
    open ? <div role="dialog">{title}</div> : null,
}))

import SplitPage from '../split/page'

describe('Split PDF workspace', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.pdfPageCount.mockReset()
    mocks.pdfPageCount.mockResolvedValue(6)
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/zip'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="split_report.zip"'
              : null,
      },
      blob: async () => new Blob(['PK'], { type: 'application/zip' }),
      json: async () => ({}),
    })
  })

  function upload(name = 'report.pdf') {
    const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
    const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
    fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  }

  it('shows source thumbnails immediately after upload and caps at PREVIEW_TILE_LIMIT', async () => {
    mocks.pdfPageCount.mockResolvedValue(16)
    render(<SplitPage />)
    upload()

    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-12')).toBeInTheDocument()
    expect(screen.queryByTestId('pdf-page-13')).not.toBeInTheDocument()
    expect(screen.getByText('+4')).toBeInTheDocument()
  })

  it('synchronizes scissor split and cut dividers with custom range cards and submits ranges', async () => {
    render(<SplitPage />)
    upload()

    const splitAfter2 = await screen.findByRole('button', {
      name: /Split between page 2 and page 3/i,
    })
    fireEvent.click(splitAfter2)

    expect(screen.getByText('Range 1')).toBeInTheDocument()
    expect(screen.getByText('Range 2')).toBeInTheDocument()
    expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(2)
    expect(screen.getByLabelText('From', { selector: '#range-2-from' })).toHaveValue(3)

    // Click Submit -> sends mode=ranges, merge_ranges=false
    const submitBtn = screen.getByRole('button', { name: /Split PDF \(2 files\)/i })
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/split')
    expect(form.get('mode')).toBe('ranges')
    expect(form.get('merge_ranges')).toBe('false')
    expect(JSON.parse(String(form.get('ranges_json')))).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 6 },
    ])
  })

  it('merges adjacent ranges when the scissor Cut divider is clicked', async () => {
    render(<SplitPage />)
    upload()

    fireEvent.click(
      await screen.findByRole('button', { name: /Split between page 3 and page 4/i }),
    )
    expect(screen.getByText('Range 2')).toBeInTheDocument()

    const cutBtn = screen.getByRole('button', {
      name: /Remove split cut between page 3 and page 4/i,
    })
    fireEvent.click(cutBtn)

    expect(screen.queryByText('Range 2')).not.toBeInTheDocument()
    expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(6)
  })

  it('validates open-ended ranges like 3- in Pages tab and separates zoom from selection', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('tab', { name: 'Pages' }))

    const input = screen.getByLabelText(/Pages to extract/i)
    fireEvent.change(input, { target: { value: '3-' } })

    // Zoom button on page 1 should open ZoomDialog WITHOUT toggling page 1 into the selection
    const zoomBtn = screen.getByRole('button', { name: 'Zoom Page 1' })
    fireEvent.click(zoomBtn)
    expect(screen.getByRole('dialog')).toHaveTextContent('Page 1 preview')
    expect(input).toHaveValue('3-')

    // Submit should succeed with mode=custom and pages_spec=3-
    const submitBtn = screen.getByRole('button', { name: /Extract 4 pages/i })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect(form.get('mode')).toBe('custom')
    expect(form.get('pages_spec')).toBe('3-')
  })

  it('submits fixed interval and size-bounded splits', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Fixed ranges' }))
    fireEvent.click(screen.getByRole('button', { name: '5 pgs' }))
    fireEvent.click(screen.getByRole('button', { name: /Split PDF \(2 files\)/i }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, fixedForm] = mocks.submitJob.mock.calls[0]
    expect(fixedForm.get('mode')).toBe('fixed')
    expect(fixedForm.get('fixed_interval')).toBe('5')
  })

  it('submits size-bounded split in MB converted to KB', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('tab', { name: 'Size' }))
    fireEvent.click(screen.getByRole('button', { name: '2 MB' }))
    fireEvent.click(screen.getByRole('button', { name: /Split by size/i }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, sizeForm] = mocks.submitJob.mock.calls[0]
    expect(sizeForm.get('mode')).toBe('size')
    expect(sizeForm.get('max_size_kb')).toBe('2048')
  })
})
