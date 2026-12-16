import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

import CropPdfPage from '../crop-pdf/page'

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
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    mocks.usePdfDocument.mockImplementation((file: File | null) =>
      file
        ? { doc: mocks.doc, pageCount: 3, error: null, isEncrypted: false, loading: false }
        : { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false },
    )
  })

  it('syncs presets and margin steppers with output dimensions and submits normalized bounds', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    // Click 10% preset -> 60pt left/right, 80pt top/bottom -> 480 x 640 pt
    fireEvent.click(screen.getByRole('button', { name: '10%' }))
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
  })

  it('supports keyboard arrow keys on focused crop handles', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    const topLeftHandle = screen.getByTestId('crop-handle-nw')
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
})
