import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSubmitJob = vi.fn()

vi.mock('next/navigation', () => ({
  usePathname: () => '/resize-pdf',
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
          numPages: 6,
          getPage: vi.fn((pageNum: number) =>
            Promise.resolve({
              getViewport: () =>
                pageNum % 2 === 1
                  ? { width: 612, height: 792 } // Letter
                  : { width: 595.276, height: 841.89 }, // A4
            }),
          ),
        }
      : null,
    pageCount: source ? 6 : 0,
    error: null,
    isEncrypted: false,
    loading: false,
  }),
  usePdfPageCount: (source: unknown) => ({
    pageCount: source ? 6 : null,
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

import ResizePdfPage from '@/app/resize-pdf/page'

function makePdfFile(name = 'Q4_Invoices_Merged.pdf'): File {
  return new File(['%PDF-1.4 sample'], name, { type: 'application/pdf' })
}

describe('ResizePdfPage (/resize-pdf)', () => {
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

  it('detects mixed sizes, updates live preview, validates custom dimensions/margins, and submits to /api/v1/resize-pdf', async () => {
    mockSubmitJob.mockResolvedValue({
      blob: new Blob(['%PDF-1.4 out'], { type: 'application/pdf' }),
      fileName: 'resized_Q4_Invoices_Merged.pdf',
      notice: null,
    })

    const { container } = render(<ResizePdfPage />)
    expect(screen.getByRole('heading', { name: 'Resize PDF Pages' })).toBeInTheDocument()

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput, { target: { files: [makePdfFile()] } })

    await waitFor(() => {
      expect(screen.getByTestId('resize-page-pill')).toHaveTextContent('Page 1 of 6')
      expect(screen.getByText(/Mixed sizes \(Letter, A4\)/)).toBeInTheDocument()
    })

    // Page 1 is Letter (216 x 279 mm) -> A4 (210 x 297 mm)
    expect(screen.getByTestId('resize-preview-readout')).toHaveTextContent(
      'Page 1 of 6 · 216 x 279 mm -> 210 x 297 mm',
    )

    // Step to Page 2 (A4 -> A4)
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByTestId('resize-page-pill')).toHaveTextContent('Page 2 of 6')
    expect(screen.getByTestId('resize-preview-readout')).toHaveTextContent(
      'Page 2 of 6 · 210 x 297 mm -> 210 x 297 mm',
    )

    // Enter invalid margin -> disables submit
    const marginInput = screen.getByLabelText('Margins (pt)')
    fireEvent.change(marginInput, { target: { value: '350' } })
    expect(screen.getByRole('button', { name: 'Resize PDF' })).toBeDisabled()

    // Fix margin to 18 pt
    fireEvent.change(marginInput, { target: { value: '18' } })

    // Select Custom size and enter invalid width -> disables submit
    fireEvent.click(screen.getByRole('button', { name: /Custom/i }))
    const widthInput = screen.getByLabelText('Width (mm)')
    fireEvent.change(widthInput, { target: { value: '0' } })
    expect(screen.getByRole('button', { name: 'Resize PDF' })).toBeDisabled()

    // Switch back to Legal, set Pages to 2-5
    fireEvent.click(screen.getByRole('button', { name: /Legal/i }))
    const pagesInput = screen.getByLabelText('Pages')
    fireEvent.change(pagesInput, { target: { value: '2-5' } })

    // Page 1 is now unselected -> shows (unchanged)
    expect(screen.getByTestId('resize-preview-readout')).toHaveTextContent('(unchanged)')

    // Submit
    const submitBtn = screen.getByRole('button', { name: 'Resize PDF' })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(mockSubmitJob).toHaveBeenCalledTimes(1)
    })
    const [endpoint, formData] = mockSubmitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/resize-pdf')
    expect(formData.get('paper_size')).toBe('legal')
    expect(formData.get('orientation')).toBe('portrait')
    expect(formData.get('scale_mode')).toBe('fit')
    expect(formData.get('margin')).toBe('18')
    expect(formData.get('pages')).toBe('2-5')
  })

  it('uses canvas-first layout with mobileQuickBar presets and MobileSettingsSheet on mobile viewports', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    try {
      const { container } = render(<ResizePdfPage />)
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
      fireEvent.change(fileInput, { target: { files: [makePdfFile()] } })

      const quickBar = await screen.findByTestId('resize-pdf-mobile-quick-bar')
      expect(await screen.findByTestId('resize-page-pill')).toHaveTextContent('Page 1 of 6')
      expect(screen.queryByLabelText('Margins (pt)')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Page size settings' })
      expect(settingsBtn).toBeInTheDocument()

      expect(within(quickBar).getByRole('button', { name: 'A4' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('resize-pdf-mobile-dimensions')).toHaveTextContent(
        '210 x 297 mm',
      )

      // Tap Letter preset in quick bar -> updates active pill and dimension readout
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Letter' }))
      expect(within(quickBar).getByRole('button', { name: 'Letter' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('resize-pdf-mobile-dimensions')).toHaveTextContent(
        '216 x 279 mm',
      )

      // Tap Custom preset and open MobileSettingsSheet to confirm custom dimension inputs are synced
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Custom' }))
      fireEvent.click(settingsBtn)
      const dialog = screen.getByRole('dialog', { name: 'Page size settings' })
      expect(within(dialog).getByLabelText('Width (mm)')).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Resize PDF' })).toBeEnabled()

      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(
        screen.queryByRole('dialog', { name: 'Page size settings' }),
      ).not.toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })
})
