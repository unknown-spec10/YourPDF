import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { orderSheetCells, type NupOrder } from '@/lib/nupLayout'

const mockSubmitJob = vi.fn()
const mockThumbMount = vi.fn()
const mockThumbUnmount = vi.fn()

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

const mockDoc = {
  numPages: 12,
  getPage: vi.fn().mockResolvedValue({
    getViewport: () => ({ width: 842, height: 595 }),
  }),
}

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => ({
    doc: source ? mockDoc : null,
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
  default: function MockPdfThumbnailCanvas({ page }: { page: number }) {
    useEffect(() => {
      mockThumbMount(page)
      return () => {
        mockThumbUnmount(page)
      }
    }, [page])
    return <div data-testid={`mock-thumb-${page}`}>Thumb {page}</div>
  },
}))

import NupPage from '@/app/nup/page'

function makePdfFile(name = 'slides.pdf'): File {
  return new File(['%PDF-1.4 sample'], name, { type: 'application/pdf' })
}

describe('NupPage (/nup)', () => {
  beforeEach(() => {
    mockSubmitJob.mockReset()
    mockThumbMount.mockReset()
    mockThumbUnmount.mockReset()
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

  it('removes geometry transitions on nup-sheet-preview and preserves mounted canvases when toggling reading order', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('handout.pdf')] } })

    await waitFor(() => {
      expect(screen.getByText('Sheet 1 of 3')).toBeInTheDocument()
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Requirement 1: nup-sheet-preview must not animate geometry with transition-all.
    const sheetPreview = screen.getByTestId('nup-sheet-preview')
    expect(sheetPreview.className).not.toContain('transition-all')

    // 4-up sheet 1 mounts pages 1..4 once.
    expect(mockThumbMount).toHaveBeenCalledTimes(4)
    expect(mockThumbUnmount).toHaveBeenCalledTimes(0)

    const initialNodes = [1, 2, 3, 4].map((p) => screen.getByTestId(`nup-cell-page-${p}`))

    const assertGridMatchesOrder = (order: NupOrder) => {
      const expected = orderSheetCells([1, 2, 3, 4], 2, 2, order)
      expected.forEach((pageNum, idx) => {
        if (pageNum === null) return
        const cell = screen.getByTestId(`nup-cell-page-${pageNum}`)
        const expectedCol = (idx % 2) + 1
        const expectedRow = Math.floor(idx / 2) + 1
        expect(cell.style.gridColumn).toBe(String(expectedCol))
        expect(cell.style.gridRow).toBe(String(expectedRow))
      })
    }

    assertGridMatchesOrder('ltr')

    // Switch ltr -> rtl -> ttb -> ltr without unmounting or remounting any PdfThumbnailCanvas.
    fireEvent.click(screen.getByRole('button', { name: 'Right to left' }))
    assertGridMatchesOrder('rtl')
    expect(mockThumbMount).toHaveBeenCalledTimes(4)
    expect(mockThumbUnmount).toHaveBeenCalledTimes(0)

    fireEvent.click(screen.getByRole('button', { name: 'Top to bottom' }))
    assertGridMatchesOrder('ttb')
    expect(mockThumbMount).toHaveBeenCalledTimes(4)
    expect(mockThumbUnmount).toHaveBeenCalledTimes(0)

    fireEvent.click(screen.getByRole('button', { name: 'Left to right' }))
    assertGridMatchesOrder('ltr')
    expect(mockThumbMount).toHaveBeenCalledTimes(4)
    expect(mockThumbUnmount).toHaveBeenCalledTimes(0)

    // The exact DOM nodes for pages 1..4 were preserved across all order toggles.
    ;[1, 2, 3, 4].forEach((p, i) => {
      expect(screen.getByTestId(`nup-cell-page-${p}`)).toBe(initialNodes[i])
    })
  })

  it('handles duplicate page numbers safely without remounting on reading-order toggle', async () => {
    const { container } = render(<NupPage />)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('dup.pdf')] } })

    await waitFor(() => {
      expect(screen.getByText('Sheet 1 of 3')).toBeInTheDocument()
    })
    await act(async () => {
      await Promise.resolve()
    })

    const pagesInput = screen.getByLabelText('Pages')
    fireEvent.change(pagesInput, { target: { value: '1, 1, 2' } })

    await waitFor(() => {
      expect(screen.getAllByTestId('nup-cell-page-1')).toHaveLength(2)
    })
    expect(screen.getByTestId('nup-cell-page-2')).toBeInTheDocument()
    expect(screen.getByTestId('nup-cell-empty-3')).toBeInTheDocument()

    mockThumbMount.mockClear()
    mockThumbUnmount.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Right to left' }))
    expect(mockThumbMount).not.toHaveBeenCalled()
    expect(mockThumbUnmount).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('nup-cell-page-1')).toHaveLength(2)
    expect(screen.getByTestId('nup-cell-empty-2')).toBeInTheDocument()
  })
})
