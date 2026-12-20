import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { memo, Profiler } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pdfPageCanvasRenders: 0,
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
  takeFiles: vi.fn().mockResolvedValue([]),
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
  PdfPageCanvas: memo(function MockPdfPageCanvas({
    pageIndex,
    scale,
    fitWidth,
    renderOverlay,
  }: {
    pageIndex: number
    scale: number
    fitWidth?: number
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
  }) {
    mocks.pdfPageCanvasRenders += 1
    const baseFitScale = fitWidth && fitWidth > 0 ? Math.min(1, fitWidth / 600) : 1
    const effectiveScale = baseFitScale * scale
    return (
      <div
        data-testid="mock-pdf-page"
        data-page-index={pageIndex}
        data-scale={scale}
        data-fit-width={fitWidth ?? ''}
      >
        {renderOverlay?.(pageIndex, 600 * effectiveScale, 800 * effectiveScale)}
      </div>
    )
  }),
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
    mocks.pdfPageCanvasRenders = 0
    mockMobileViewport(false)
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

    for (const label of ['Previous page', 'Next page', 'Undo', 'Redo', 'Zoom out', 'Zoom in']) {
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

  it('measures ScrollableRegion with ResizeObserver, passes fitWidth and zoom scale, and uses safe m-auto centering', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    let observerCallback: ResizeObserverCallback | null = null
    let observedTarget: Element | null = null

    class MockResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback
      }
      observe(target: Element) {
        if (target.getAttribute('aria-label') === 'PDF crop preview') {
          observedTarget = target
        }
      }
      unobserve() {}
      disconnect() {}
    }

    globalThis.ResizeObserver = MockResizeObserver

    try {
      render(<CropPdfPage />)
      await uploadPdf()

      const region = screen.getByLabelText('PDF crop preview')
      expect(region.className).not.toContain('justify-center')
      expect(region.className).not.toContain('items-center')

      const stage = screen.getByTestId('crop-preview-stage')
      expect(stage.className).toContain('m-auto')

      // Trigger ResizeObserver with a narrow mobile container width (368px -> 368 - 48 = 320px fitWidth)
      expect(observerCallback).not.toBeNull()
      act(() => {
        observerCallback?.(
          [
            {
              target: observedTarget ?? region,
              contentRect: { width: 368, height: 420 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        )
      })

      const pageCanvas = screen.getByTestId('mock-pdf-page')
      expect(pageCanvas).toHaveAttribute('data-scale', '1')
      expect(pageCanvas).toHaveAttribute('data-fit-width', '320')

      // Zooming updates scale directly without a 0.7 multiplier
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
      expect(screen.getByTestId('mock-pdf-page')).toHaveAttribute('data-scale', '1.25')
      expect(screen.getByTestId('mock-pdf-page')).toHaveAttribute('data-fit-width', '320')
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('shows Fit zoom reset button when zoom differs from 100% and resets zoom to 1 on click', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    expect(screen.queryByRole('button', { name: 'Reset zoom to fit' })).not.toBeInTheDocument()

    // Zoom in -> 125%, Fit button appears
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('125%')).toBeInTheDocument()
    const fitBtn = screen.getByRole('button', { name: 'Reset zoom to fit' })
    expect(fitBtn).toHaveTextContent('Fit')

    // Click Fit -> returns to 100% and hides Fit button
    fireEvent.click(fitBtn)
    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset zoom to fit' })).not.toBeInTheDocument()

    // Zoom out -> 75%, Fit button appears again
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(screen.getByText('75%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom to fit' }))
    expect(screen.getByText('100%')).toBeInTheDocument()
  })

  it('coalesces pointer drag moves into one undo step on pointerup and reverts without history on pointercancel', async () => {
    let nextRafId = 0
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      nextRafId += 1
      rafCallbacks.set(nextRafId, cb)
      return nextRafId
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id)
    })
    const flushRaf = (time: number) => {
      const entries = Array.from(rafCallbacks.entries())
      rafCallbacks.clear()
      for (const [, cb] of entries) cb(time)
    }

    try {
      render(<CropPdfPage />)
      await uploadPdf()

      await waitFor(() => {
        expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
      })

      const undoBtn = screen.getByRole('button', { name: 'Undo' })
      const redoBtn = screen.getByRole('button', { name: 'Redo' })
      expect(undoBtn).toBeDisabled()
      expect(redoBtn).toBeDisabled()

      const handle = await screen.findByTestId('crop-handle-nw')

      // Drag across multiple pointer moves, then release
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 0, clientY: 0 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 30, clientY: 40 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 60, clientY: 80 })
      expect(rafCallbacks.size).toBe(1)
      flushRaf(16)
      // Live preview updates imperatively in the rAF during drag
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('540 × 720 pt')
      // History not recorded until release
      expect(undoBtn).toBeDisabled()

      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 60, clientY: 80 })
      expect(undoBtn).toBeEnabled()
      expect(redoBtn).toBeDisabled()

      // Single Undo reverts the entire drag gesture
      fireEvent.click(undoBtn)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
      expect(undoBtn).toBeDisabled()
      expect(redoBtn).toBeEnabled()

      // Single Redo restores the dragged crop
      fireEvent.click(redoBtn)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('540 × 720 pt')
      expect(undoBtn).toBeEnabled()
      expect(redoBtn).toBeDisabled()

      // Start another drag and cancel with pointercancel -> reverts without adding history
      fireEvent.pointerDown(handle, { pointerId: 2, clientX: 60, clientY: 80 })
      fireEvent.pointerMove(handle, { pointerId: 2, clientX: 120, clientY: 160 })
      flushRaf(32)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('480 × 640 pt')

      fireEvent.pointerCancel(handle, { pointerId: 2 })
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('540 × 720 pt')

      // Undo once still goes all the way back to full crop (cancelled drag left no entry)
      fireEvent.click(undoBtn)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
      expect(undoBtn).toBeDisabled()
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('supports undo and redo for presets, margins, keyboard nudges, Reset, and keyboard shortcuts while ignoring editable inputs', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    // 1. Preset click
    fireEvent.click(screen.getByRole('button', { name: '10%' }))
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('480 × 640 pt')

    // 2. Margin stepper
    fireEvent.click(screen.getByRole('button', { name: 'Increase Top margin' }))
    expect(screen.getByLabelText('Top')).toHaveValue(82)

    // 3. Reset click is undoable
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')

    // Ctrl+Z inside margin input does NOT trigger workspace crop undo
    const topInput = screen.getByLabelText('Top')
    topInput.focus()
    fireEvent.keyDown(topInput, { key: 'z', ctrlKey: true })
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')

    // Ctrl+Z inside page-range input does NOT trigger workspace crop undo
    fireEvent.click(screen.getByRole('button', { name: 'Page range' }))
    const rangeInput = screen.getByLabelText('Pages to crop')
    rangeInput.focus()
    fireEvent.keyDown(rangeInput, { key: 'z', metaKey: true })
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    rangeInput.blur()

    // Global Ctrl+Z undoes Reset -> restores Top=82
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })
    expect(screen.getByLabelText('Top')).toHaveValue(82)

    // Global Ctrl+Shift+Z redoes Reset -> restores full crop
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')

    // Global Cmd+Z undoes Reset, then undoes stepper -> restores 10% preset
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true })
    expect(screen.getByLabelText('Top')).toHaveValue(82)
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true })
    expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('480 × 640 pt')
    expect(screen.getByRole('button', { name: '10%' })).toHaveAttribute('aria-pressed', 'true')

    // Ctrl+Y redoes stepper -> Top=82
    fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true })
    expect(screen.getByLabelText('Top')).toHaveValue(82)

    // Keyboard handle nudge is also undoable
    const nwHandle = await screen.findByTestId('crop-handle-nw')
    fireEvent.keyDown(nwHandle, { key: 'ArrowRight', shiftKey: true })
    expect(screen.getByLabelText('Left')).toHaveValue(70)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('Left')).toHaveValue(60)
  })

  it('coalesces margin input edits per focus session into one undo step', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    const topInput = screen.getByLabelText('Top')
    topInput.focus()
    fireEvent.change(topInput, { target: { value: '40' } })
    fireEvent.change(topInput, { target: { value: '80' } })
    expect(topInput).toHaveValue(80)
    fireEvent.blur(topInput)

    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    const redoBtn = screen.getByRole('button', { name: 'Redo' })
    fireEvent.click(undoBtn)
    expect(screen.getByLabelText('Top')).toHaveValue(0)
    fireEvent.click(redoBtn)
    expect(screen.getByLabelText('Top')).toHaveValue(80)

    // A new focus session creates its own history entry instead of merging into the previous one
    const nextTopInput = screen.getByLabelText('Top')
    nextTopInput.focus()
    fireEvent.change(nextTopInput, { target: { value: '120' } })
    fireEvent.change(nextTopInput, { target: { value: '160' } })
    expect(nextTopInput).toHaveValue(160)
    fireEvent.blur(nextTopInput)

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('Top')).toHaveValue(80)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('Top')).toHaveValue(0)
  })

  it('caps crop undo history at 50 entries', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    const incTop = screen.getByRole('button', { name: 'Increase Top margin' })
    for (let i = 0; i < 55; i++) {
      fireEvent.click(incTop)
    }
    expect(screen.getByLabelText('Top')).toHaveValue(110)

    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    const redoBtn = screen.getByRole('button', { name: 'Redo' })

    let undoCount = 0
    while (!undoBtn.hasAttribute('disabled') && undoCount < 60) {
      fireEvent.click(undoBtn)
      undoCount += 1
    }
    expect(undoCount).toBe(50)
    expect(screen.getByLabelText('Top')).toHaveValue(10)
    expect(redoBtn).toBeEnabled()
  }, 15000)

  it('clears undo and redo stacks when a new file is loaded', async () => {
    render(<CropPdfPage />)
    await uploadPdf()

    await waitFor(() => {
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
    })

    fireEvent.click(screen.getByRole('button', { name: '10%' }))
    fireEvent.click(screen.getByRole('button', { name: '15%' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))

    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    const redoBtn = screen.getByRole('button', { name: 'Redo' })
    expect(undoBtn).toBeEnabled()
    expect(redoBtn).toBeEnabled()

    const replaceBtn = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceBtn.nextElementSibling as HTMLInputElement
    const nextFile = new File(['%PDF-1.4-next'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [nextFile] } })

    const confirmReplace = await screen.findByRole('button', { name: /discard and replace/i })
    fireEvent.click(confirmReplace)

    expect(undoBtn).toBeDisabled()
    expect(redoBtn).toBeDisabled()
    expect(screen.getByLabelText('Top')).toHaveValue(0)
    expect(screen.getByLabelText('Left')).toHaveValue(0)
  })

  it('renders 44x44px Undo and Redo controls in mobileQuickBar and wires them to crop history', async () => {
    mockMobileViewport(true)
    render(<CropPdfPage />)
    await uploadPdf()

    const quickBar = await screen.findByTestId('crop-mobile-quick-bar')
    const mobileUndo = within(quickBar).getByRole('button', { name: 'Undo' })
    const mobileRedo = within(quickBar).getByRole('button', { name: 'Redo' })

    expect(mobileUndo.className).toContain('h-11')
    expect(mobileUndo.className).toContain('w-11')
    expect(mobileRedo.className).toContain('h-11')
    expect(mobileRedo.className).toContain('w-11')
    expect(mobileUndo).toBeDisabled()
    expect(mobileRedo).toBeDisabled()

    fireEvent.click(within(quickBar).getByRole('button', { name: '10%' }))
    expect(mobileUndo).toBeEnabled()
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('480 × 640 pt')

    fireEvent.click(mobileUndo)
    expect(mobileUndo).toBeDisabled()
    expect(mobileRedo).toBeEnabled()
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('600 × 800 pt')

    fireEvent.click(mobileRedo)
    expect(mobileUndo).toBeEnabled()
    expect(mobileRedo).toBeDisabled()
    expect(within(quickBar).getByTestId('crop-mobile-dimensions')).toHaveTextContent('480 × 640 pt')
  })


  it('updates crop overlay via rAF refs with zero drag re-renders, commits once on pointerup, and restores on cancel/unmount', async () => {
    let nextRafId = 0
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      nextRafId += 1
      rafCallbacks.set(nextRafId, cb)
      return nextRafId
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id)
    })
    const flushRaf = (time: number) => {
      const entries = Array.from(rafCallbacks.entries())
      rafCallbacks.clear()
      for (const [, cb] of entries) cb(time)
    }

    let pageCommits = 0
    const onRender = () => {
      pageCommits += 1
    }

    try {
      const { unmount } = render(
        <Profiler id="crop-pdf" onRender={onRender}>
          <CropPdfPage />
        </Profiler>,
      )
      await uploadPdf()

      await waitFor(() => {
        expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('600 × 800 pt')
      })

      // Activate a preset and clear an input field so we can verify pointerup clears both
      const preset10 = screen.getByRole('button', { name: '10%' })
      fireEvent.click(preset10)
      expect(preset10).toHaveAttribute('aria-pressed', 'true')
      fireEvent.change(screen.getByLabelText('Top'), { target: { value: '' } })
      expect(screen.getByLabelText('Top')).toHaveValue(null)

      const overlay = screen.getByTestId('pdf-crop-overlay')
      const topMask = overlay.children[0] as HTMLDivElement
      const bottomMask = overlay.children[1] as HTMLDivElement
      const leftMask = overlay.children[2] as HTMLDivElement
      const rightMask = overlay.children[3] as HTMLDivElement
      const cropFrame = screen.getByTestId('pdf-crop-frame')
      const nwHandle = screen.getByTestId('crop-handle-nw')
      const seHandle = screen.getByTestId('crop-handle-se')

      // Secondary mouse button is ignored
      const commitsBeforeRightClick = pageCommits
      fireEvent.pointerDown(nwHandle, {
        pointerId: 99,
        button: 2,
        pointerType: 'mouse',
        clientX: 100,
        clientY: 100,
      })
      fireEvent.pointerMove(nwHandle, { pointerId: 99, clientX: 142, clientY: 156 })
      expect(rafSpy).not.toHaveBeenCalled()
      expect(pageCommits).toBe(commitsBeforeRightClick)

      // 1) Resize drag on nw handle (boxWidth = 600, boxHeight = 800; initial crop = 0.1..0.9)
      fireEvent.pointerDown(nwHandle, {
        pointerId: 1,
        button: 0,
        pointerType: 'mouse',
        clientX: 100,
        clientY: 100,
      })
      const commitsBeforeMove = pageCommits
      const canvasRendersBeforeMove = mocks.pdfPageCanvasRenders

      // Multiple pointermove events before frame flush coalesce into 1 rAF with 0 React renders
      fireEvent.pointerMove(nwHandle, { pointerId: 1, clientX: 130, clientY: 140 })
      fireEvent.pointerMove(nwHandle, { pointerId: 1, clientX: 160, clientY: 180 })
      // Unrelated pointerId is ignored
      fireEvent.pointerMove(nwHandle, { pointerId: 2, clientX: 300, clientY: 300 })

      expect(rafCallbacks.size).toBe(1)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(pageCommits).toBe(commitsBeforeMove)
      expect(mocks.pdfPageCanvasRenders).toBe(canvasRendersBeforeMove)
      expect(screen.getByLabelText('Left')).toHaveValue(60)

      const expectPct = (actual: string, expected: number) => {
        expect(actual.endsWith('%')).toBe(true)
        expect(Number.parseFloat(actual)).toBeCloseTo(expected, 4)
      }

      // Flushing rAF updates all 5 overlay elements imperatively with 0 React renders
      flushRaf(16)
      expectPct(topMask.style.height, 20)
      expectPct(bottomMask.style.height, 10)
      expectPct(leftMask.style.top, 20)
      expectPct(leftMask.style.bottom, 10)
      expectPct(leftMask.style.width, 20)
      expectPct(rightMask.style.top, 20)
      expectPct(rightMask.style.bottom, 10)
      expectPct(rightMask.style.width, 10)
      expectPct(cropFrame.style.top, 20)
      expectPct(cropFrame.style.right, 10)
      expectPct(cropFrame.style.bottom, 10)
      expectPct(cropFrame.style.left, 20)
      // Dimension readout updates imperatively in the rAF with zero React renders; margin inputs commit on release.
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('420 × 560 pt')
      expect(screen.getByLabelText('Left')).toHaveValue(60)
      expect(pageCommits).toBe(commitsBeforeMove)
      expect(mocks.pdfPageCanvasRenders).toBe(canvasRendersBeforeMove)

      // pointerup commits once, clears activePreset and emptyFields, and updates readouts
      fireEvent.pointerUp(nwHandle, { pointerId: 1, clientX: 160, clientY: 180 })
      expect(pageCommits).toBe(commitsBeforeMove + 1)
      expect(preset10).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByLabelText('Left')).toHaveValue(120)
      expect(screen.getByLabelText('Top')).toHaveValue(160)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('420 × 560 pt')

      // 2) Move drag on cropped frame: 0 renders during move, 1 commit on pointerup
      fireEvent.pointerDown(cropFrame, {
        pointerId: 3,
        button: 0,
        pointerType: 'mouse',
        clientX: 200,
        clientY: 200,
      })
      const commitsBeforeFrameMove = pageCommits
      const canvasRendersBeforeFrameMove = mocks.pdfPageCanvasRenders

      fireEvent.pointerMove(cropFrame, { pointerId: 3, clientX: 230, clientY: 240 })
      flushRaf(32)
      expectPct(cropFrame.style.left, 25)
      expectPct(cropFrame.style.top, 25)
      expectPct(cropFrame.style.right, 5)
      expectPct(cropFrame.style.bottom, 5)
      expect(pageCommits).toBe(commitsBeforeFrameMove)
      expect(mocks.pdfPageCanvasRenders).toBe(canvasRendersBeforeFrameMove)

      fireEvent.pointerUp(cropFrame, { pointerId: 3, clientX: 230, clientY: 240 })
      expect(pageCommits).toBe(commitsBeforeFrameMove + 1)
      expect(screen.getByLabelText('Left')).toHaveValue(150)
      expect(screen.getByLabelText('Top')).toHaveValue(200)
      expect(screen.getByLabelText('Right')).toHaveValue(30)
      expect(screen.getByLabelText('Bottom')).toHaveValue(40)

      // 3) pointercancel cancels pending rAF, restores all 5 inline styles, and does not commit
      const commitsBeforeCancel = pageCommits
      fireEvent.pointerDown(seHandle, {
        pointerId: 4,
        button: 0,
        pointerType: 'mouse',
        clientX: 300,
        clientY: 300,
      })
      fireEvent.pointerMove(seHandle, { pointerId: 4, clientX: 240, clientY: 220 })
      flushRaf(48)
      expectPct(rightMask.style.width, 15)
      expectPct(bottomMask.style.height, 15)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('360 × 480 pt')
      fireEvent.pointerMove(seHandle, { pointerId: 4, clientX: 230, clientY: 210 })
      expect(rafCallbacks.size).toBe(1)

      fireEvent.pointerCancel(seHandle, { pointerId: 4 })
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(rafCallbacks.size).toBe(0)
      expectPct(rightMask.style.width, 5)
      expectPct(bottomMask.style.height, 5)
      expectPct(cropFrame.style.right, 5)
      expectPct(cropFrame.style.bottom, 5)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('420 × 560 pt')
      expect(pageCommits).toBe(commitsBeforeCancel)
      expect(screen.getByLabelText('Right')).toHaveValue(30)

      // 4) lostpointercapture restores pre-drag inline styles without committing
      fireEvent.pointerDown(seHandle, {
        pointerId: 5,
        button: 0,
        pointerType: 'mouse',
        clientX: 300,
        clientY: 300,
      })
      fireEvent.pointerMove(seHandle, { pointerId: 5, clientX: 240, clientY: 220 })
      flushRaf(64)
      expectPct(cropFrame.style.right, 15)
      fireEvent.lostPointerCapture(seHandle, { pointerId: 5 })
      expectPct(cropFrame.style.right, 5)
      expectPct(rightMask.style.width, 5)
      expect(screen.getByTestId('crop-dimensions')).toHaveTextContent('420 × 560 pt')
      expect(pageCommits).toBe(commitsBeforeCancel)
      expect(screen.getByLabelText('Right')).toHaveValue(30)

      // 5) Submitting /api/v1/crop sends exact normalized bounds from the committed drag
      fireEvent.click(screen.getByRole('button', { name: /crop and save pdf/i }))
      await waitFor(() => {
        expect(mocks.submitJob).toHaveBeenCalledTimes(1)
      })
      const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
      expect(endpoint).toBe('/api/v1/crop')
      expect(Number(formData.get('x0'))).toBeCloseTo(0.25, 5)
      expect(Number(formData.get('y0'))).toBeCloseTo(0.25, 5)
      expect(Number(formData.get('x1'))).toBeCloseTo(0.95, 5)
      expect(Number(formData.get('y1'))).toBeCloseTo(0.95, 5)

      // 6) Unmounting mid-drag cancels any pending rAF
      fireEvent.click(await screen.findByRole('button', { name: /adjust settings/i }))
      const nwHandleAfter = await screen.findByTestId('crop-handle-nw')
      flushRaf(80)
      cancelRafSpy.mockClear()
      fireEvent.pointerDown(nwHandleAfter, {
        pointerId: 6,
        button: 0,
        pointerType: 'mouse',
        clientX: 100,
        clientY: 100,
      })
      fireEvent.pointerMove(nwHandleAfter, { pointerId: 6, clientX: 110, clientY: 110 })
      expect(rafCallbacks.size).toBe(1)
      const pendingDragRafId = Array.from(rafCallbacks.keys())[0]
      unmount()
      expect(cancelRafSpy).toHaveBeenCalledWith(pendingDragRafId)
      expect(rafCallbacks.size).toBe(0)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

})
