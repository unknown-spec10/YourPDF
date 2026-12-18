import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSubmitJob = vi.fn()

vi.mock('next/navigation', () => ({
  usePathname: () => '/nup',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: (...args: unknown[]) => mockSubmitJob(...args),
  }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => ({
    doc: source
      ? {
          numPages: 12,
          getPage: vi.fn().mockResolvedValue({
            getViewport: () => ({ width: 842, height: 595 }),
          }),
        }
      : null,
    pageCount: source ? 12 : 0,
    error: null,
    isEncrypted: false,
    loading: false,
  }),
  usePdfPageCount: (source: unknown) => ({
    pageCount: source ? 12 : null,
    loading: false,
    error: null,
    isEncrypted: false,
  }),
}))

vi.mock('@/components/pdf/PdfThumbnailCanvas', () => ({
  default: ({ page }: { page: number }) => (
    <div data-testid={`mock-thumb-${page}`}>Thumb {page}</div>
  ),
}))

import NupPage from '@/app/nup/page'

function makePdfFile(name = 'slides.pdf'): File {
  return new File(['%PDF-1.4 sample'], name, { type: 'application/pdf' })
}

describe('NupPage (/nup)', () => {
  beforeEach(() => {
    mockSubmitJob.mockReset()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    if (!URL.createObjectURL) {
      URL.createObjectURL = vi.fn(() => 'blob:mock-pdf')
    }
    if (!URL.revokeObjectURL) {
      URL.revokeObjectURL = vi.fn()
    }
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('renders live sheet preview, updates on layout changes, and submits form fields to /api/v1/nup', async () => {
    mockSubmitJob.mockResolvedValue({
      blob: new Blob(['%PDF-1.4 out'], { type: 'application/pdf' }),
      fileName: 'nup_slides.pdf',
      notice: null,
    })

    const { container } = render(<NupPage />)
    expect(screen.getByRole('heading', { name: 'Multiple Pages per Sheet' })).toBeInTheDocument()

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput, { target: { files: [makePdfFile('Q3-Slides.pdf')] } })

    // 12 pages at 4-up -> 3 sheets, Sheet 1 of 3 showing pages 1..4
    await waitFor(() => {
      expect(screen.getByText('Sheet 1 of 3')).toBeInTheDocument()
    })
    expect(screen.getByTestId('nup-cell-page-1')).toBeInTheDocument()
    expect(screen.getByTestId('nup-cell-page-4')).toBeInTheDocument()

    // Step to Sheet 2 -> pages 5..8
    fireEvent.click(screen.getByRole('button', { name: 'Next sheet' }))
    expect(screen.getByText('Sheet 2 of 3')).toBeInTheDocument()
    expect(screen.getByTestId('nup-cell-page-5')).toBeInTheDocument()

    // Switch to 2-up -> 6 sheets, resets to Sheet 1 of 6
    fireEvent.click(screen.getByRole('button', { name: '2' }))
    expect(screen.getByText('Sheet 1 of 6')).toBeInTheDocument()

    // Toggle borders and pick blue color
    fireEvent.click(screen.getByRole('switch', { name: 'Draw page borders' }))
    fireEvent.click(screen.getByRole('button', { name: 'Blue border' }))

    // Switch reading order to Right to left
    fireEvent.click(screen.getByRole('button', { name: 'Right to left' }))

    // Submit
    fireEvent.click(screen.getByRole('button', { name: 'Create N-up PDF' }))
    await waitFor(() => {
      expect(mockSubmitJob).toHaveBeenCalledTimes(1)
    })

    const [endpoint, formData] = mockSubmitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/nup')
    expect(formData.get('pages_per_sheet')).toBe('2')
    expect(formData.get('paper_size')).toBe('a4')
    expect(formData.get('order')).toBe('rtl')
    expect(formData.get('border')).toBe('true')
    expect(formData.get('border_color')).toBe('blue')
    expect(formData.get('pages')).toBe('all')
  })

  it('positions cells with exact point-proportional percentages and renders synchronized SVG overlay', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('report.pdf')] } })

    await waitFor(() => {
      expect(screen.getByTestId('nup-cell-page-1')).toBeInTheDocument()
    })

    // Force portrait A4 with large margins (180 pt) and large spacing (80 pt)
    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))
    fireEvent.change(screen.getByLabelText('Margins (pt)'), { target: { value: '180' } })
    fireEvent.change(screen.getByLabelText('Spacing (pt)'), { target: { value: '80' } })

    // A4 portrait: 595.276 x 841.89, 2x2 grid
    // availW = 595.276 - 360 - 80 = 155.276 -> cellW = 77.638
    // availH = 841.89 - 360 - 80 = 401.89 -> cellH = 200.945
    const cell1 = screen.getByTestId('nup-cell-page-1')
    expect(parseFloat(cell1.style.left)).toBeCloseTo((180 / 595.276) * 100, 3)
    expect(parseFloat(cell1.style.top)).toBeCloseTo((180 / 841.89) * 100, 3)
    expect(parseFloat(cell1.style.width)).toBeCloseTo((77.638 / 595.276) * 100, 3)
    expect(parseFloat(cell1.style.height)).toBeCloseTo((200.945 / 841.89) * 100, 3)

    const cell4 = screen.getByTestId('nup-cell-page-4')
    expect(parseFloat(cell4.style.left)).toBeCloseTo(((180 + 77.638 + 80) / 595.276) * 100, 3)
    expect(parseFloat(cell4.style.top)).toBeCloseTo(((180 + 200.945 + 80) / 841.89) * 100, 3)

    const overlay = screen.getByTestId('nup-sheet-overlay')
    expect(overlay).toHaveAttribute('viewBox', '0 0 595.276 841.89')
    expect(screen.getByTestId('nup-margin-guide')).toHaveAttribute('x', '180')
  })

  it('renders dedicated invalid-geometry state and disables submit when margins and spacing leave zero cell area', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('report.pdf')] } })

    await waitFor(() => {
      expect(screen.getByTestId('nup-cell-page-1')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByLabelText('Margins (pt)'), { target: { value: '250' } })
    fireEvent.change(screen.getByLabelText('Spacing (pt)'), { target: { value: '100' } })

    expect(screen.getByTestId('nup-invalid-geometry')).toBeInTheDocument()
    expect(screen.queryByTestId('nup-cell-page-1')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create N-up PDF' })).toBeDisabled()
  })

  it('allows Page order buttons to wrap cleanly without whitespace-nowrap', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('report.pdf')] } })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Left to right' })).toBeInTheDocument()
    })

    for (const label of ['Left to right', 'Right to left', 'Top to bottom']) {
      const btn = screen.getByRole('button', { name: label })
      expect(btn.innerHTML).not.toContain('whitespace-nowrap')
    }
  })

  it('resets pagesInput to all and clears single-file state on reset and batch escalation', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('first.pdf')] } })

    await waitFor(() => {
      expect(screen.getByLabelText('Pages')).toBeInTheDocument()
    })

    // Enter custom page range then reset (confirming the unsaved-changes guard)
    fireEvent.change(screen.getByLabelText('Pages'), { target: { value: '1-4' } })
    expect(screen.getByLabelText('Pages')).toHaveValue('1-4')

    fireEvent.click(screen.getByRole('button', { name: /Remove/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and remove' }))

    // Re-upload a file and confirm pagesInput was reset to 'all'
    await waitFor(() => {
      expect(container.querySelector('input[type="file"]')).not.toBeNull()
    })
    const nextFileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(nextFileInput, { target: { files: [makePdfFile('second.pdf')] } })
    await waitFor(() => {
      expect(screen.getByLabelText('Pages')).toHaveValue('all')
    })

    // Escalate to batch by adding another file via the batch escalation input
    const addMoreInput = container.querySelector(
      'input[type="file"][multiple]',
    ) as HTMLInputElement | null
    expect(addMoreInput).not.toBeNull()
    fireEvent.change(addMoreInput!, { target: { files: [makePdfFile('third.pdf')] } })
    await waitFor(() => {
      expect(screen.getByText(/second\.pdf/i)).toBeInTheDocument()
      expect(screen.getByText(/third\.pdf/i)).toBeInTheDocument()
    })
    const batchSubmit = screen.getByRole('button', { name: /Run 2 files|Process 2 files|Start batch/i })
    expect(batchSubmit).not.toBeDisabled()
  })
})
