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
})
