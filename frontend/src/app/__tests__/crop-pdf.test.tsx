import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  doc: {
    numPages: 3,
    getPage: vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
      }),
    })),
  },
  usePdfDocument: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/crop-pdf',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (file: File | null) => mocks.usePdfDocument(file),
}))

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  PdfPageCanvas: ({
    pageIndex,
    scale,
    renderOverlay,
  }: {
    pageIndex: number
    scale: number
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
  }) => (
    <div data-testid="mock-pdf-page" data-page-index={pageIndex} data-scale={scale}>
      {renderOverlay?.(pageIndex, 600 * scale, 800 * scale)}
    </div>
  ),
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({
    isOpen,
    fileName,
  }: {
    isOpen: boolean
    onClose: () => void
    pdfUrl: string
    fileName?: string
  }) => (isOpen ? <div data-testid="mock-pdf-preview-modal">{fileName}</div> : null),
}))

vi.mock('@/components/compare/ResultCompare', () => ({
  default: ({ beforeLabel, afterLabel }: { beforeLabel: string; afterLabel: string }) => (
    <div data-testid="mock-result-compare">
      {beforeLabel} | {afterLabel}
    </div>
  ),
}))

import CropPdfPage from '../crop-pdf/page'

function mockMobileViewport(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="cropped_report.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

async function uploadPdf() {
  const file = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  await screen.findByText('Page 1 of 3')
  return file
}

describe('CropPdfPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMobileViewport(false)
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    mocks.usePdfDocument.mockImplementation((file: File | null) =>
      file
        ? { doc: mocks.doc, pageCount: 3, error: null, isEncrypted: false, loading: false }
        : { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false },
    )
    URL.createObjectURL = vi.fn(() => 'blob:mock-crop')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    mockMobileViewport(false)
  })

  it('syncs presets and margin steppers with output dimensions and submits normalized bounds', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    // Initially no preset is active and Reset is disabled with secondary styling
    const resetBtn = screen.getByRole('button', { name: 'Reset' })
    expect(resetBtn).toBeDisabled()
    expect(resetBtn.className).not.toContain('bg-accent')
    for (const pctLabel of ['5%', '10%', '15%']) {
      expect(screen.getByRole('button', { name: pctLabel })).toHaveAttribute('aria-pressed', 'false')
    }

    // Click 10% preset -> 60pt left/right, 80pt top/bottom -> 480 x 640 pt
    const preset10 = screen.getByRole('button', { name: '10%' })
    fireEvent.click(preset10)
    expect(preset10).toHaveAttribute('aria-pressed', 'true')
    expect(preset10.className).toContain('bg-accent/15')
    expect(preset10.className).toContain('text-accent-text')
    expect(resetBtn).toBeEnabled()
    expect(screen.getByLabelText('Top')).toHaveValue(80)
    expect(screen.getByLabelText('Left')).toHaveValue(60)
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('480 × 640 pt')

    // Switch to mm unit and verify conversion
    fireEvent.click(screen.getByRole('button', { name: 'mm' }))
    expect(screen.getByTestId('crop-dimensions').textContent).toMatch(/mm$/)

    // Switch back to pt and step Top margin by +2 pt
    fireEvent.click(screen.getByRole('button', { name: 'pt' }))
    fireEvent.click(screen.getByRole('button', { name: 'Increase Top margin' }))
    expect(screen.getByLabelText('Top')).toHaveValue(82)
    expect(preset10).toHaveAttribute('aria-pressed', 'false')

    // Submit to /api/v1/crop
    fireEvent.click(screen.getByRole('button', { name: /crop and save pdf/i }))
    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })

    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/crop')
    expect(formData.get('pages')).toBe('all')
    expect(Number(formData.get('x0'))).toBeCloseTo(0.1, 3)
    expect(Number(formData.get('x1'))).toBeCloseTo(0.9, 3)
    expect(Number(formData.get('y0'))).toBeCloseTo(82 / 800, 3)
    expect(Number(formData.get('y1'))).toBeCloseTo(0.9, 3)

    // Done screen renders before/after compare and ToolShell preview modal with edited filename
    expect(await screen.findByTestId('mock-result-compare')).toBeInTheDocument()
    const filenameInput = screen.getByLabelText('Output filename')
    fireEvent.change(filenameInput, { target: { value: 'trimmed_q4_report' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('mock-pdf-preview-modal')).toHaveTextContent('trimmed_q4_report.pdf')
  })

  it('resets crop margins to zero and disables Reset again when clicked', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    const resetBtn = screen.getByRole('button', { name: 'Reset' })
    expect(resetBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '15%' }))
    expect(resetBtn).toBeEnabled()
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('420 × 560 pt')

    fireEvent.click(resetBtn)
    expect(resetBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: '15%' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
  })

  it('uses accessible touch target sizes for crop handles, page steppers, and zoom buttons', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    const handle = await screen.findByTestId('crop-handle-nw')
    expect(handle.className).toContain('h-11')
    expect(handle.className).toContain('w-11')

    for (const label of ['Previous page', 'Next page', 'Zoom out', 'Zoom in']) {
      const btn = screen.getByRole('button', { name: label })
      expect(btn.className).toContain('h-11')
      expect(btn.className).toContain('w-11')
      expect(btn.className).toContain('sm:h-9')
      expect(btn.className).toContain('sm:w-9')
    }
  })

  it('renders mobileQuickBar with presets, Reset, and live dimensions on mobile viewports', async () => {
    mockMobileViewport(true)
    render(<CropPdfPage />)
    await uploadPdf()

    const quickBar = await screen.findByTestId('crop-mobile-quick-bar')
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('600 × 800 pt')
    const resetBtn = within(quickBar).getByRole('button', { name: 'Reset' })
    expect(resetBtn).toBeDisabled()

    const preset5 = within(quickBar).getByRole('button', { name: '5%' })
    fireEvent.click(preset5)
    expect(preset5).toHaveAttribute('aria-pressed', 'true')
    expect(resetBtn).toBeEnabled()
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('540 × 720 pt')

    fireEvent.click(resetBtn)
    expect(resetBtn).toBeDisabled()
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('600 × 800 pt')

    // Mobile settings sheet trigger uses "Crop settings"
    expect(screen.getByRole('button', { name: 'Crop settings' })).toBeInTheDocument()
  })

  it('supports keyboard arrow keys on focused crop handles', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    const topLeftHandle = await screen.findByTestId('crop-handle-nw')
    fireEvent.keyDown(topLeftHandle, { key: 'ArrowRight', shiftKey: true })
    fireEvent.keyDown(topLeftHandle, { key: 'ArrowDown', shiftKey: true })

    expect(screen.getByLabelText('Left')).toHaveValue(10)
    expect(screen.getByLabelText('Top')).toHaveValue(10)
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('590 × 790 pt')
  })

  it('supports page navigation, zoom, current page scope, and validates page range', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    // Navigate to page 2
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument()

    // Zoom in
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('125%')).toBeInTheDocument()

    // Current page scope submits page "2"
    fireEvent.click(screen.getByRole('button', { name: 'Current page' }))
    fireEvent.click(screen.getByRole('button', { name: /crop and save pdf/i }))
    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })
    const [, currentPageForm] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(currentPageForm.get('pages')).toBe('2')

    // Adjust settings back to workspace and test invalid page range
    fireEvent.click(await screen.findByRole('button', { name: /adjust settings/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Page range' }))
    const rangeInput = screen.getByLabelText('Pages to crop')
    fireEvent.change(rangeInput, { target: { value: '1-9' } })

    expect(screen.getByRole('button', { name: /crop and save pdf/i })).toBeDisabled()
  })

  it('unlocks a password-protected PDF inline and renders the crop canvas without leaving the route', async () => {
    const lockedFile = new File(['%PDF-encrypted'], 'locked.pdf', { type: 'application/pdf' })
    mocks.usePdfDocument.mockImplementation((file: File | null) => {
      if (!file) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      if (file === lockedFile) {
        return {
          doc: null,
          pageCount: 0,
          error: 'This PDF is password-protected. Unlock it first before continuing.',
          isEncrypted: true,
          loading: false,
        }
      }
      return { doc: mocks.doc, pageCount: 3, error: null, isEncrypted: false, loading: false }
    })

    render(<CropPdfPage />)
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [lockedFile], types: ['Files'] } })

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /crop and save pdf/i })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'open-sesame' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    await waitFor(() => {
      expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
    expect(mocks.submitJob).toHaveBeenCalledWith(
      '/api/v1/unlock',
      expect.any(FormData),
      expect.any(AbortSignal),
    )
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('keeps the plain error display for non-encrypted parse failures', async () => {
    const corruptFile = new File(['bad'], 'corrupt.pdf', { type: 'application/pdf' })
    mocks.usePdfDocument.mockImplementation((file: File | null) =>
      file
        ? {
            doc: null,
            pageCount: 0,
            error: 'Invalid PDF structure.',
            isEncrypted: false,
            loading: false,
          }
        : { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false },
    )

    render(<CropPdfPage />)
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [corruptFile], types: ['Files'] } })

    expect(await screen.findByText('Invalid PDF structure.')).toBeInTheDocument()
    expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
  })

  it('defers PdfCanvasViewer and pdfjs-dist imports until a PDF is loaded', () => {
    const cropPageSource = readFileSync(join(process.cwd(), 'src/app/crop-pdf/page.tsx'), 'utf8')
    const viewerSource = readFileSync(
      join(process.cwd(), 'src/components/pdf/PdfCanvasViewer.tsx'),
      'utf8',
    )

    expect(cropPageSource).not.toMatch(
      /^\s*import\s+(?!type\b)[^'"]*from\s+['"]@\/components\/pdf\/PdfCanvasViewer['"]/m,
    )
    expect(cropPageSource).toMatch(
      /dynamic\(\s*\(\)\s*=>\s*import\(['"]@\/components\/pdf\/PdfCanvasViewer['"]\)/,
    )

    expect(viewerSource).not.toMatch(
      /^\s*import\s+(?!type\b)[^'"]*from\s+['"]pdfjs-dist['"]/m,
    )
    expect(viewerSource).toContain('await loadPdfjs()')
  })
})
