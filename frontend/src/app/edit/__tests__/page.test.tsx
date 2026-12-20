import { memo } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const {
  submitJobMock,
  getDocumentMock,
  pageRenderCounts,
  observedPropRefs,
  scrollToPageMock,
  commitTextSelectionMock,
  commitRegistrationControl,
} = vi.hoisted(() => ({
  submitJobMock: vi.fn(),
  getDocumentMock: vi.fn(),
  pageRenderCounts: new Map<number, number>(),
  scrollToPageMock: vi.fn(() => true),
  commitTextSelectionMock: vi.fn<() => boolean>(() => false),
  commitRegistrationControl: { skip: false },
  observedPropRefs: {
    renderPageOverlay: new Set<unknown>(),
    onDrawBox: new Set<unknown>(),
    onDrawLine: new Set<unknown>(),
    onDrawInk: new Set<unknown>(),
    onPointClick: new Set<unknown>(),
    onTextSelection: new Set<unknown>(),
    onCanvasBackgroundClick: new Set<unknown>(),
    textLayerAriaLabel: new Set<unknown>(),
    registerCommitTextSelection: new Set<unknown>(),
  },
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: getDocumentMock,
}))

const urlMocks = vi.hoisted(() => {
  let urlSeq = 0
  const createObjectURL = vi.fn(() => `blob:test-${++urlSeq}`)
  const revokeObjectURL = vi.fn()
  return { createObjectURL, revokeObjectURL }
})

vi.mock('next/navigation', () => ({
  usePathname: () => '/edit',
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/lib/handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff')>()
  return {
    ...actual,
    takeFiles: async () => [],
  }
})

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: submitJobMock,
  }
})

interface MockPdfPageProps {
  pageIndex: number
  mode: string
  overlayData: unknown
  renderPageOverlay?: (
    pageIndex: number,
    w: number,
    h: number,
    data: unknown,
    pageWidthPt: number,
  ) => React.ReactNode
  onDrawBox?: (
    pageIndex: number,
    rect: { x0: number; y0: number; x1: number; y1: number },
  ) => void
  onPointClick?: (pageIndex: number, point: { x: number; y: number }) => void
  textLayerAriaLabel?: (pageNumber: number) => string
}

const MockPdfPageCanvas = memo(function MockPdfPageCanvas({
  pageIndex,
  overlayData,
  renderPageOverlay,
  onDrawBox,
  onPointClick,
  textLayerAriaLabel,
}: MockPdfPageProps) {
  pageRenderCounts.set(pageIndex, (pageRenderCounts.get(pageIndex) ?? 0) + 1)
  return (
    <div
      data-testid={`mock-pdf-page-${pageIndex}`}
      data-page-index={pageIndex}
      aria-label={textLayerAriaLabel?.(pageIndex + 1)}
    >
      <button
        type="button"
        onClick={() =>
          onPointClick?.(
            pageIndex,
            pageIndex === 0 ? { x: 0.4, y: 0.3 } : { x: 0.5, y: 0.5 },
          )
        }
      >
        Place point on page {pageIndex + 1}
      </button>
      <button
        type="button"
        onClick={() =>
          onDrawBox?.(
            pageIndex,
            pageIndex === 0
              ? { x0: 0.1, y0: 0.12, x1: 0.4, y1: 0.22 }
              : { x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.3 },
          )
        }
      >
        Draw box on page {pageIndex + 1}
      </button>
      {renderPageOverlay?.(pageIndex, 600, 800, overlayData, 500)}
    </div>
  )
})

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: ({
    mode,
    pageOverlayData,
    renderPageOverlay,
    onDrawBox,
    onDrawLine,
    onDrawInk,
    onPointClick,
    onTextSelection,
    onCanvasBackgroundClick,
    onDocumentLoaded,
    registerScrollToPage,
    registerCommitTextSelection,
    textLayerAriaLabel,
  }: {
    mode: string
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (pageIndex: number, w: number, h: number, data: unknown) => React.ReactNode
    onDrawBox?: unknown
    onDrawLine?: unknown
    onDrawInk?: unknown
    onPointClick?: (pageIndex: number, point: { x: number; y: number }) => void
    onTextSelection?: (
      pageIndex: number,
      rects: Array<{ x0: number; y0: number; x1: number; y1: number }>,
    ) => void
    onCanvasBackgroundClick?: () => void
    onDocumentLoaded?: (pageCount: number) => void
    registerScrollToPage?: (fn: ((pageIndex: number) => boolean) | null) => void
    registerCommitTextSelection?: (fn: (() => boolean) | null) => void
    textLayerAriaLabel?: (pageNumber: number) => string
  }) => {
    if (renderPageOverlay) observedPropRefs.renderPageOverlay.add(renderPageOverlay)
    if (onDrawBox) observedPropRefs.onDrawBox.add(onDrawBox)
    if (onDrawLine) observedPropRefs.onDrawLine.add(onDrawLine)
    if (onDrawInk) observedPropRefs.onDrawInk.add(onDrawInk)
    if (onPointClick) observedPropRefs.onPointClick.add(onPointClick)
    if (onTextSelection) observedPropRefs.onTextSelection.add(onTextSelection)
    if (onCanvasBackgroundClick) {
      observedPropRefs.onCanvasBackgroundClick.add(onCanvasBackgroundClick)
    }
    if (textLayerAriaLabel) observedPropRefs.textLayerAriaLabel.add(textLayerAriaLabel)
    if (registerCommitTextSelection) {
      observedPropRefs.registerCommitTextSelection.add(registerCommitTextSelection)
    }
    registerScrollToPage?.(scrollToPageMock)
    if (!commitRegistrationControl.skip) {
      registerCommitTextSelection?.(() => {
        const committed = commitTextSelectionMock()
        if (committed) {
          onTextSelection?.(0, [{ x0: 0.12, y0: 0.2, x1: 0.48, y1: 0.24 }])
        }
        return committed
      })
    }

    const pageCount = Math.max(pageOverlayData?.size ?? 2, 2)
    return (
      <div data-testid="mock-pdf-viewer" data-mode={mode}>
        <button type="button" onClick={() => onDocumentLoaded?.(2)}>
          Load 2 pages
        </button>
        {Array.from({ length: pageCount }, (_, index) => (
          <MockPdfPageCanvas
            key={index}
            pageIndex={index}
            mode={mode}
            overlayData={pageOverlayData?.get(index)}
            renderPageOverlay={renderPageOverlay}
            onDrawBox={onDrawBox as MockPdfPageProps['onDrawBox']}
            onPointClick={onPointClick}
            textLayerAriaLabel={textLayerAriaLabel}
          />
        ))}
      </div>
    )
  },
}))

import EditPdfPage from '../page'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makePdfFile(name: string, content = '%PDF-1.4'): File {
  const file = new File([content], name, { type: 'application/pdf' })
  vi.spyOn(file, 'arrayBuffer').mockResolvedValue(new TextEncoder().encode(content).buffer)
  return file
}

function makeMockPdfDoc(
  numPages = 2,
  getFieldObjects: () => Promise<unknown> = async () => null,
): PDFDocumentProxy {
  return {
    numPages,
    getFieldObjects: vi.fn(getFieldObjects),
    getPage: vi.fn(),
  } as unknown as PDFDocumentProxy
}

function mockLoadedDoc(doc: PDFDocumentProxy = makeMockPdfDoc(2)) {
  getDocumentMock.mockImplementationOnce(() => ({
    promise: Promise.resolve(doc),
    destroy: vi.fn(),
  }))
  return doc
}

const SAMPLE_INSPECT_RESPONSE = {
  page_count: 2,
  has_signatures: false,
  fields: [
    {
      id: 'p0_w0',
      xref: 10,
      page: 0,
      field_name: 'client_name',
      field_label: 'Client Name',
      field_type: 'text',
      rect: { x0: 0.1, y0: 0.15, x1: 0.45, y1: 0.2 },
      value: 'Initial Corp',
      on_state: '',
      options: [],
      multiline: false,
      read_only: false,
    },
  ],
}

describe('EditPdfPage', () => {
  const fetchMock = vi.fn()

  function makeEditedResponse() {
    return {
      ok: true,
      status: 200,
      headers: new Headers({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="edited_contract.pdf"',
      }),
      blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }
  }

  function stubImageLoad(
    width = 40,
    height = 20,
    options: { defer?: boolean } = {},
  ): { resolve: () => void } {
    let pendingResolve: (() => void) | null = null
    class MockImage {
      naturalWidth = width
      naturalHeight = height
      width = width
      height = height
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        if (options.defer) {
          pendingResolve = () => this.onload?.()
        } else {
          queueMicrotask(() => this.onload?.())
        }
      }
    }
    vi.stubGlobal('Image', MockImage)
    return {
      resolve: () => {
        pendingResolve?.()
      },
    }
  }

  async function uploadPdf() {
    const pdf = makePdfFile('contract.pdf')
    const dropInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(dropInput, { target: { files: [pdf] } })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/edit/inspect-forms'),
        expect.objectContaining({ method: 'POST' }),
      )
    })
    await screen.findByTestId('mock-pdf-viewer')
  }

  function imageInput(): HTMLInputElement {
    return screen.getByLabelText('Upload image to PDF') as HTMLInputElement
  }

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    submitJobMock.mockReset()
    getDocumentMock.mockReset()
    scrollToPageMock.mockClear()
    commitTextSelectionMock.mockReset()
    commitTextSelectionMock.mockReturnValue(false)
    commitRegistrationControl.skip = false
    pageRenderCounts.clear()
    for (const set of Object.values(observedPropRefs)) {
      set.clear()
    }
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.resolve(makeMockPdfDoc(2)),
      destroy: vi.fn(),
    }))
    urlMocks.createObjectURL.mockClear()
    urlMocks.revokeObjectURL.mockClear()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: urlMocks.createObjectURL,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: urlMocks.revokeObjectURL,
    })
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        page_count: 2,
        has_signatures: false,
        fields: [
          {
            id: 'p0_w0',
            xref: 10,
            page: 0,
            field_name: 'client_name',
            field_label: 'Client Name',
            field_type: 'text',
            rect: { x0: 0.1, y0: 0.15, x1: 0.45, y1: 0.2 },
            value: 'Initial Corp',
            on_state: '',
            options: [],
            multiline: false,
            read_only: false,
          },
        ],
      }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('inspects AcroForms on upload, places a sticky note, fills a form field, and submits /api/v1/edit/apply', async () => {
    submitJobMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="edited_contract.pdf"',
      }),
      blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    })

    render(<EditPdfPage />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).toBeTruthy()

    const pdf = makePdfFile('contract.pdf')
    fireEvent.change(fileInput, { target: { files: [pdf] } })

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/edit/inspect-forms'),
        expect.objectContaining({ method: 'POST' }),
      )
    })

    // Switch to Fill Forms and edit detected Client Name field
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    const clientInput = await screen.findByLabelText('Client Name')
    fireEvent.change(clientInput, { target: { value: 'Acme Corp' } })

    // Switch back to Annotate, select Sticky Note, and place one
    fireEvent.click(screen.getByRole('tab', { name: 'Annotate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Place point on page 1' }))

    expect(screen.getByText('Sticky Note · Page 1')).toBeInTheDocument()
    expect(screen.getByText('1 form field filled')).toBeInTheDocument()

    // Toggle flatten and apply
    fireEvent.click(screen.getByLabelText(/Flatten annotations and form fields/i))
    fireEvent.click(screen.getByRole('button', { name: 'Apply Changes' }))

    await waitFor(() => {
      expect(submitJobMock).toHaveBeenCalledWith('/api/v1/edit/apply', expect.any(FormData))
    })

    const submittedForm = submitJobMock.mock.calls[0][1] as FormData
    expect(submittedForm.get('flatten_output')).toBe('true')
    const annots = JSON.parse(String(submittedForm.get('annotations')))
    expect(annots).toHaveLength(1)
    expect(annots[0].type).toBe('sticky_note')
    const forms = JSON.parse(String(submittedForm.get('form_updates')))
    expect(forms).toEqual([{ field_name: 'client_name', page: 0, value: 'Acme Corp' }])
  })

  it('uploads an image, shows image properties, and submits it as an ordered asset', async () => {
    stubImageLoad(40, 20)
    submitJobMock.mockResolvedValue(makeEditedResponse())
    render(<EditPdfPage />)
    await uploadPdf()

    const png = new File(['png-bytes'], 'logo.png', { type: 'image/png' })
    fireEvent.change(imageInput(), { target: { files: [png] } })

    const overlay = await screen.findByRole('group', { name: 'Image logo.png on page 1' })
    expect(overlay).toHaveAttribute('data-selected', 'true')
    expect(screen.getByRole('button', { name: 'Replace Image' })).toBeInTheDocument()
    expect(screen.getByLabelText('Lock aspect ratio')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Remove Image on page 1' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Apply Changes' }))
    await waitFor(() => expect(submitJobMock).toHaveBeenCalledTimes(1))

    const form = submitJobMock.mock.calls[0][1] as FormData
    const assets = form.getAll('assets') as File[]
    expect(assets).toHaveLength(1)
    expect(assets[0].name).toBe('logo.png')
    const annotations = JSON.parse(String(form.get('annotations')))
    expect(annotations).toEqual([
      expect.objectContaining({
        type: 'image',
        page: 0,
        asset_index: 0,
        x0: 0.68,
      }),
    ])
  })

  it('places a new image on the active page after a page-2 note is placed and removed', async () => {
    stubImageLoad(20, 20)
    submitJobMock.mockResolvedValue(makeEditedResponse())
    render(<EditPdfPage />)
    await uploadPdf()
    fireEvent.click(screen.getByRole('button', { name: 'Load 2 pages' }))

    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Place point on page 2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sticky Note on page 2' }))

    fireEvent.change(imageInput(), {
      target: { files: [new File(['png'], 'page-two.png', { type: 'image/png' })] },
    })

    const overlay = await screen.findByRole('group', { name: 'Image page-two.png on page 2' })
    expect(overlay).toHaveAttribute('data-selected', 'true')
  })

  it('keeps the whiteout tool fixed white and converts a selected whiteout when fill is disabled', async () => {
    submitJobMock.mockResolvedValue(makeEditedResponse())
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Whiteout' }))
    expect(screen.getByText(/Whiteout draws a solid white box/i)).toBeInTheDocument()
    expect(screen.queryByLabelText('Enable shape fill')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))
    const whiteout = await screen.findByRole('group', { name: 'Whiteout on page 1' })
    expect(whiteout).toHaveAttribute('data-selected', 'true')
    const fillToggle = screen.getByLabelText('Enable shape fill') as HTMLInputElement
    expect(fillToggle).toBeChecked()
    expect(screen.getByRole('group', { name: 'Fill color' })).toBeInTheDocument()

    fireEvent.click(fillToggle)
    await waitFor(() => {
      expect(screen.getByRole('group', { name: 'Rectangle on page 1' })).toBeInTheDocument()
    })
    expect(screen.getByLabelText('Enable shape fill')).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Apply Changes' }))
    await waitFor(() => expect(submitJobMock).toHaveBeenCalledTimes(1))
    const form = submitJobMock.mock.calls[0][1] as FormData
    expect(JSON.parse(String(form.get('annotations')))).toEqual([
      expect.objectContaining({ type: 'rect', color: '#ffffff', fill_color: null }),
    ])
  })

  it('selects rectangle overlays with Enter and Space from the keyboard', async () => {
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))
    let rectangles = screen.getAllByRole('group', { name: 'Rectangle on page 1' })
    expect(rectangles).toHaveLength(2)
    expect(rectangles[0]).toHaveAttribute('data-selected', 'false')
    expect(rectangles[1]).toHaveAttribute('data-selected', 'true')

    // Switching to Select clears the current selection.
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    rectangles = screen.getAllByRole('group', { name: 'Rectangle on page 1' })
    expect(rectangles[0]).toHaveAttribute('data-selected', 'false')
    expect(rectangles[1]).toHaveAttribute('data-selected', 'false')

    rectangles[0].focus()
    fireEvent.keyDown(rectangles[0], { key: 'Enter' })
    let updated = screen.getAllByRole('group', { name: 'Rectangle on page 1' })
    expect(updated[0]).toHaveAttribute('data-selected', 'true')
    expect(updated[1]).toHaveAttribute('data-selected', 'false')

    updated[1].focus()
    fireEvent.keyDown(updated[1], { key: ' ' })
    updated = screen.getAllByRole('group', { name: 'Rectangle on page 1' })
    expect(updated[1]).toHaveAttribute('data-selected', 'true')
  })

  it('revokes a pending replacement image when its target is removed while decoding', async () => {
    stubImageLoad(40, 20)
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.change(imageInput(), {
      target: { files: [new File(['first'], 'first.png', { type: 'image/png' })] },
    })
    await screen.findByRole('group', { name: 'Image first.png on page 1' })

    const pending = stubImageLoad(40, 20, { defer: true })
    fireEvent.click(screen.getByRole('button', { name: 'Replace Image' }))
    fireEvent.change(imageInput(), {
      target: { files: [new File(['second'], 'second.png', { type: 'image/png' })] },
    })
    const pendingPreviewUrl = urlMocks.createObjectURL.mock.results.at(-1)?.value as string

    fireEvent.click(screen.getByRole('button', { name: 'Remove Image on page 1' }))
    pending.resolve()

    await waitFor(() => {
      expect(urlMocks.revokeObjectURL).toHaveBeenCalledWith(pendingPreviewUrl)
    })
    expect(screen.queryByRole('group', { name: /Image .* on page 1/ })).toBeNull()
  })

  it('falls back to server inspection when the PDF.js field map is empty', async () => {
    for (const emptyFields of [null, new Map(), {}]) {
      fetchMock.mockClear()
      const doc = makeMockPdfDoc(2, async () => emptyFields)
      mockLoadedDoc(doc)
      const view = render(<EditPdfPage />)

      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      fireEvent.change(fileInput, { target: { files: [makePdfFile('plain.pdf')] } })

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining('/api/v1/edit/inspect-forms'),
          expect.objectContaining({ method: 'POST' }),
        )
      })
      view.unmount()
    }
  })

  it('skips server inspection and disables apply when local PDF.js parsing reports a password-protected PDF', async () => {
    const passwordError = new Error('Document is encrypted')
    passwordError.name = 'PasswordException'
    // Return rejected loading tasks whenever PDF.js opens the file or its blob URL.
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.reject(passwordError),
      destroy: vi.fn(),
    }))

    render(<EditPdfPage />)
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('locked.pdf')] } })

    expect(
      await screen.findByRole('heading', { name: 'This PDF is password-protected' }),
    ).toBeInTheDocument()
    expect(getDocumentMock).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Apply Changes' })).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to server inspection when local PDF.js parsing fails for a non-password reason', async () => {
    const parseError = new Error('Invalid PDF structure')
    parseError.name = 'InvalidPDFException'
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.reject(parseError),
      destroy: vi.fn(),
    }))

    render(<EditPdfPage />)
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('quirky.pdf')] } })

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/edit/inspect-forms'),
        expect.objectContaining({ method: 'POST' }),
      )
    })
    expect(await screen.findByRole('tab', { name: /Fill Forms \(1\)/i })).toBeInTheDocument()
  })

  it('aborts a stale local preflight when switching files mid-load', async () => {
    const deferredDoc = createDeferred<PDFDocumentProxy>()
    getDocumentMock
      .mockImplementationOnce(() => ({ promise: deferredDoc.promise, destroy: vi.fn() }))
      .mockImplementationOnce(() => ({
        promise: Promise.resolve(makeMockPdfDoc(3)),
        destroy: vi.fn(),
      }))

    render(<EditPdfPage />)
    const initialInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(initialInput, { target: { files: [makePdfFile('form-a.pdf')] } })
    await waitFor(() => expect(getDocumentMock).toHaveBeenCalledTimes(1))

    const replaceInput = document.querySelector(
      'input[type="file"][accept*=".pdf"]',
    ) as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [makePdfFile('plain-b.pdf')] } })

    await waitFor(() => {
      expect(getDocumentMock).toHaveBeenCalledTimes(2)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // Resolving the stale first document must not trigger a second server inspection.
    await act(async () => {
      deferredDoc.resolve(makeMockPdfDoc(2))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('aborts an in-flight inspect-forms request when switching to a password-protected PDF', async () => {
    const docWithFields = makeMockPdfDoc(2, async () => new Map([['client_name', [{ id: '1' }]]]))
    mockLoadedDoc(docWithFields)
    const passwordError = new Error('Document is encrypted')
    passwordError.name = 'PasswordException'
    getDocumentMock.mockImplementationOnce(() => ({
      promise: Promise.reject(passwordError),
      destroy: vi.fn(),
    }))

    let capturedSignal: AbortSignal | undefined
    const pendingFetch = createDeferred<{
      ok: boolean
      status: number
      json: () => Promise<typeof SAMPLE_INSPECT_RESPONSE>
    }>()
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      return pendingFetch.promise
    })

    render(<EditPdfPage />)
    const initialInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(initialInput, { target: { files: [makePdfFile('form-a.pdf')] } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(capturedSignal?.aborted).toBe(false)

    const replaceInput = document.querySelector(
      'input[type="file"][accept*=".pdf"]',
    ) as HTMLInputElement
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.reject(passwordError),
      destroy: vi.fn(),
    }))
    fireEvent.change(replaceInput, { target: { files: [makePdfFile('locked-b.pdf')] } })
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true))

    // Even if the stale fetch resolves after abort, its fields are never applied.
    await act(async () => {
      pendingFetch.resolve({
        ok: true,
        status: 200,
        json: async () => SAMPLE_INSPECT_RESPONSE,
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(
      await screen.findByRole('heading', { name: 'This PDF is password-protected' }),
    ).toBeInTheDocument()
  })

  it('keeps viewer callbacks stable and avoids re-rendering unaffected pages on edits', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        page_count: 2,
        has_signatures: false,
        fields: [
          SAMPLE_INSPECT_RESPONSE.fields[0],
          {
            id: 'p1_w0',
            xref: 11,
            page: 1,
            field_name: 'sign_date',
            field_label: 'Sign Date',
            field_type: 'text',
            rect: { x0: 0.1, y0: 0.15, x1: 0.45, y1: 0.2 },
            value: '2026-01-01',
            on_state: '',
            options: [],
            multiline: false,
            read_only: false,
          },
        ],
      }),
    })

    render(<EditPdfPage />)
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('contract.pdf')] } })

    const clientInput = await screen.findByLabelText('Client Name')
    expect(screen.getByLabelText('Sign Date')).toBeInTheDocument()

    // Switch to Fill Forms mode, then type in page 1's form field.
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    const p1BeforeForm = pageRenderCounts.get(0) ?? 0
    const p2BeforeForm = pageRenderCounts.get(1) ?? 0
    fireEvent.change(clientInput, { target: { value: 'Beta LLC' } })
    expect(pageRenderCounts.get(0)).toBeGreaterThan(p1BeforeForm)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeForm)

    // Switch to Sticky Note tool, then place a sticky note on page 1.
    fireEvent.click(screen.getByRole('tab', { name: 'Annotate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    const p1BeforeNote = pageRenderCounts.get(0) ?? 0
    const p2BeforeNote = pageRenderCounts.get(1) ?? 0
    fireEvent.click(screen.getByRole('button', { name: 'Place point on page 1' }))
    expect(pageRenderCounts.get(0)).toBeGreaterThan(p1BeforeNote)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeNote)

    // Close and reopen the page 1 sticky note popover without re-rendering page 2.
    const p1BeforeToggle = pageRenderCounts.get(0) ?? 0
    const p2BeforeToggle = pageRenderCounts.get(1) ?? 0
    fireEvent.click(screen.getByRole('button', { name: 'Close note popover' }))
    fireEvent.click(screen.getByRole('button', { name: /^Sticky note on page 1:/ }))
    expect(pageRenderCounts.get(0)).toBeGreaterThan(p1BeforeToggle)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeToggle)

    // Change color and stroke width presets (updating selected page 1 note) without re-rendering page 2.
    const p1BeforeStyle = pageRenderCounts.get(0) ?? 0
    const p2BeforeStyle = pageRenderCounts.get(1) ?? 0
    fireEvent.click(screen.getByRole('button', { name: 'Blue' }))
    fireEvent.click(screen.getByRole('button', { name: '4px' }))
    expect(pageRenderCounts.get(0)).toBeGreaterThan(p1BeforeStyle)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeStyle)

    // Select page 1 note and nudge / delete via keyboard without re-rendering page 2.
    const p1BeforeKey = pageRenderCounts.get(0) ?? 0
    const p2BeforeKey = pageRenderCounts.get(1) ?? 0
    const noteBtn = screen.getByRole('button', { name: /^Sticky note on page 1:/ })
    fireEvent.keyDown(noteBtn, { key: 'ArrowRight' })
    fireEvent.keyDown(noteBtn, { key: 'Delete' })
    expect(pageRenderCounts.get(0)).toBeGreaterThan(p1BeforeKey)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeKey)
    expect(
      screen.queryByRole('button', { name: 'Remove Sticky Note on page 1' }),
    ).not.toBeInTheDocument()

    // Changing presets with no selection should not re-render either page.
    const p1BeforeIdleStyle = pageRenderCounts.get(0) ?? 0
    const p2BeforeIdleStyle = pageRenderCounts.get(1) ?? 0
    fireEvent.click(screen.getByRole('button', { name: 'Green' }))
    fireEvent.click(screen.getByRole('button', { name: '1px' }))
    expect(pageRenderCounts.get(0)).toBe(p1BeforeIdleStyle)
    expect(pageRenderCounts.get(1)).toBe(p2BeforeIdleStyle)

    // Every forwarded viewer callback and label prop must stay referentially constant.
    expect(observedPropRefs.renderPageOverlay.size).toBe(1)
    expect(observedPropRefs.onDrawBox.size).toBe(1)
    expect(observedPropRefs.onDrawLine.size).toBe(1)
    expect(observedPropRefs.onDrawInk.size).toBe(1)
    expect(observedPropRefs.onPointClick.size).toBe(1)
    expect(observedPropRefs.onTextSelection.size).toBe(1)
    expect(observedPropRefs.onCanvasBackgroundClick.size).toBe(1)
    expect(observedPropRefs.textLayerAriaLabel.size).toBe(1)
    expect(observedPropRefs.registerCommitTextSelection.size).toBe(1)
  })

  it('keeps Rectangle/Arrow switcher visible after drawing a rectangle and shows Whiteout banner on tool switch', async () => {
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))

    const rect = await screen.findByRole('group', { name: 'Rectangle on page 1' })
    expect(rect).toHaveAttribute('data-selected', 'true')
    expect(screen.getByRole('button', { name: 'Rectangle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Arrow' })).toBeInTheDocument()

    // Clicking Arrow in the subtype switcher clears selection and switches back to Tool Properties.
    fireEvent.click(screen.getByRole('button', { name: 'Arrow' }))
    expect(rect).toHaveAttribute('data-selected', 'false')
    expect(screen.getByText('Tool Properties')).toBeInTheDocument()

    // Re-select the rectangle, then switch to Whiteout -> clears selection and shows Whiteout banner.
    fireEvent.click(rect)
    expect(rect).toHaveAttribute('data-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Whiteout' }))
    expect(rect).toHaveAttribute('data-selected', 'false')
    expect(screen.getByText(/Whiteout draws a solid white box/i)).toBeInTheDocument()
  })

  it('places uploaded images on the currently visible page without jumping the scroll position', async () => {
    stubImageLoad(40, 20)
    render(<EditPdfPage />)
    await uploadPdf()
    fireEvent.click(screen.getByRole('button', { name: 'Load 2 pages' }))

    const viewer = screen.getByTestId('mock-pdf-viewer')
    const viewerContainer = viewer.parentElement as HTMLElement
    const page0 = screen.getByTestId('mock-pdf-page-0')
    const page1 = screen.getByTestId('mock-pdf-page-1')

    vi.spyOn(viewerContainer, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 600,
      width: 600,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    // Page 1 is scrolled out of view above; Page 2 is fully visible.
    vi.spyOn(page0, 'getBoundingClientRect').mockReturnValue({
      top: -800,
      bottom: -50,
      left: 0,
      right: 600,
      width: 600,
      height: 750,
      x: 0,
      y: -800,
      toJSON: () => ({}),
    })
    vi.spyOn(page1, 'getBoundingClientRect').mockReturnValue({
      top: 20,
      bottom: 770,
      left: 0,
      right: 600,
      width: 600,
      height: 750,
      x: 0,
      y: 20,
      toJSON: () => ({}),
    })

    fireEvent.change(imageInput(), {
      target: { files: [new File(['png'], 'scrolled.png', { type: 'image/png' })] },
    })

    const overlay = await screen.findByRole('group', { name: 'Image scrolled.png on page 2' })
    expect(overlay).toHaveAttribute('data-selected', 'true')
    expect(scrollToPageMock).not.toHaveBeenCalled()
  })

  it('falls back to the active page and scrolls it into view when no page overlaps the viewer', async () => {
    stubImageLoad(40, 20)
    render(<EditPdfPage />)
    await uploadPdf()

    const viewer = screen.getByTestId('mock-pdf-viewer')
    const viewerContainer = viewer.parentElement as HTMLElement
    vi.spyOn(viewerContainer, 'getBoundingClientRect').mockReturnValue({
      top: 900,
      bottom: 1100,
      left: 0,
      right: 600,
      width: 600,
      height: 200,
      x: 0,
      y: 900,
      toJSON: () => ({}),
    })

    fireEvent.change(imageInput(), {
      target: { files: [new File(['png'], 'offscreen.png', { type: 'image/png' })] },
    })

    const overlay = await screen.findByRole('group', { name: 'Image offscreen.png on page 1' })
    expect(overlay).toHaveAttribute('data-selected', 'true')
    expect(scrollToPageMock).toHaveBeenCalledWith(0)
  })

  it('excludes empty textboxes from activeEditCount, submitDisabled, and doneBody', async () => {
    submitJobMock.mockResolvedValue(makeEditedResponse())
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))

    // Empty textbox should not increment Active Edits or enable Apply Changes.
    expect(screen.getByText('No edits yet. Highlight text, place a note, add an image, draw on a page, or fill a form field.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeDisabled()

    // Add a real annotation alongside the empty textbox -> count is 1, doneBody says 1 annotation.
    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))
    expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Apply Changes' }))
    await waitFor(() => expect(submitJobMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/Saved 1 annotation\./)).toBeInTheDocument()
  })

  it('renders StickyNotePopover header with a clean middle dot separator and no U+FFFD glyph', async () => {
    render(<EditPdfPage />)
    await uploadPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Place point on page 1' }))

    const popover = screen.getByTestId('sticky-note-popover')
    expect(popover).toHaveTextContent('Note · Page 1')
    expect(popover.textContent).not.toContain('\uFFFD')
  })

  it('commits text highlights and announces empty selection guidance from mobileQuickBar', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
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
      render(<EditPdfPage />)
      await uploadPdf()

      // Highlight is the default active tool -> select-text mode shows the quick bar text-commit button.
      const quickBar = await screen.findByTestId('edit-mobile-quick-bar')
      const commitBtn = within(quickBar).getByRole('button', { name: 'Highlight selected text' })
      expect(commitBtn.className).toContain('min-h-11')
      const sheet = screen.getByTestId('mobile-settings-sheet')
      expect(sheet).not.toHaveAttribute('open')
      const liveRegion = screen.getByTestId('edit-canvas-live-region')
      expect(liveRegion).toHaveAttribute('role', 'status')
      expect(liveRegion).toHaveAttribute('aria-live', 'polite')

      // With no active text selection, tapping commits nothing and announces guidance while the sheet is closed.
      commitTextSelectionMock.mockReturnValueOnce(false)
      fireEvent.click(commitBtn)
      expect(commitTextSelectionMock).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeDisabled()
      await waitFor(() => {
        expect(liveRegion).toHaveTextContent('No text selected. Select text on a page first.')
      })
      expect(sheet).not.toHaveAttribute('open')

      // With an active text selection, tapping commits a highlight annotation.
      commitTextSelectionMock.mockReturnValueOnce(true)
      fireEvent.click(commitBtn)
      expect(commitTextSelectionMock).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeEnabled()
      expect(await screen.findByRole('button', { name: 'Highlight on page 1' })).toBeInTheDocument()
      await waitFor(() => {
        expect(screen.getByText('Added highlight on page 1.')).toBeInTheDocument()
      })
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('announces guidance when text commit is tapped before the viewer registers its handler', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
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
    commitRegistrationControl.skip = true

    try {
      render(<EditPdfPage />)
      await uploadPdf()

      const quickBar = await screen.findByTestId('edit-mobile-quick-bar')
      const commitBtn = within(quickBar).getByRole('button', { name: 'Highlight selected text' })
      fireEvent.click(commitBtn)

      expect(commitTextSelectionMock).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(screen.getByTestId('edit-canvas-live-region')).toHaveTextContent(
          'No text selected. Select text on a page first.',
        )
      })
      expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeDisabled()
    } finally {
      commitRegistrationControl.skip = false
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('shows contextual mobile selection actions for Properties and Delete, and hides quick bar when idle', async () => {
    const originalMatchMedia = window.matchMedia
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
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
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
    const scrollIntoViewSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewSpy

    try {
      render(<EditPdfPage />)
      await uploadPdf()

      // Switch to Shape (not select-text) with no selection -> quick bar is completely absent.
      fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
      expect(screen.queryByTestId('edit-mobile-quick-bar')).not.toBeInTheDocument()

      // Draw a rectangle -> selected annotation strip appears in mobileQuickBar.
      fireEvent.click(screen.getByRole('button', { name: 'Draw box on page 1' }))
      const quickBar = await screen.findByTestId('edit-mobile-quick-bar')
      const selectionActions = within(quickBar).getByTestId('edit-mobile-selection-actions')
      expect(within(selectionActions).getByText('Rectangle · Page 1')).toBeInTheDocument()
      expect(within(quickBar).queryByTestId('edit-mobile-text-commit')).not.toBeInTheDocument()
      const propertiesBtn = within(selectionActions).getByRole('button', { name: 'Properties' })
      const deleteBtn = within(selectionActions).getByRole('button', { name: 'Delete' })
      expect(propertiesBtn.className).toContain('min-h-11')
      expect(deleteBtn.className).toContain('min-h-11')

      const sheet = screen.getByTestId('mobile-settings-sheet')
      expect(sheet).not.toHaveAttribute('open')

      // Tapping Properties opens the mobile Settings sheet and focuses Selection Properties after
      // the sheet's default close-button focus has run.
      fireEvent.click(propertiesBtn)
      expect(sheet).toHaveAttribute('open')
      const propertiesPanel = within(sheet).getByTestId('selection-properties-panel')
      const closeButton = within(sheet).getByRole('button', { name: /Close Edit tools/i })
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'start' })
      expect(propertiesPanel).toHaveFocus()
      expect(closeButton).not.toHaveFocus()

      // Close sheet, reopen it from the bottom trigger, then tap Properties while the sheet is
      // already open: focus moves directly to Selection Properties without toggling the sheet.
      fireEvent.click(closeButton)
      expect(sheet).not.toHaveAttribute('open')
      const sheetTrigger = screen.getByRole('button', { name: 'Edit tools' })
      fireEvent.click(sheetTrigger)
      expect(sheet).toHaveAttribute('open')
      const reopenedCloseButton = within(sheet).getByRole('button', {
        name: /Close Edit tools/i,
      })
      expect(reopenedCloseButton).toHaveFocus()
      scrollIntoViewSpy.mockClear()
      fireEvent.click(propertiesBtn)
      expect(sheet).toHaveAttribute('open')
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'start' })
      expect(within(sheet).getByTestId('selection-properties-panel')).toHaveFocus()
      expect(reopenedCloseButton).not.toHaveFocus()

      // Close sheet and tap Delete in mobileQuickBar -> removes annotation without reopening sheet.
      fireEvent.click(reopenedCloseButton)
      expect(sheet).not.toHaveAttribute('open')

      fireEvent.click(deleteBtn)
      expect(screen.queryByRole('group', { name: 'Rectangle on page 1' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('edit-mobile-quick-bar')).not.toBeInTheDocument()
      expect(sheet).not.toHaveAttribute('open')
      expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeDisabled()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
      Element.prototype.scrollIntoView = originalScrollIntoView
    }
  })

  it('reveals Fit button when zoomed in or out and resets zoom to 100%', async () => {
    render(<EditPdfPage />)
    await uploadPdf()

    // At 100% zoom, Fit button is hidden.
    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset zoom to fit' })).not.toBeInTheDocument()

    // Zoom in -> Fit button appears, clicking resets to 100% and hides Fit.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('110%')).toBeInTheDocument()
    const fitAfterZoomIn = screen.getByRole('button', { name: 'Reset zoom to fit' })
    expect(fitAfterZoomIn).toHaveTextContent('Fit')
    expect(fitAfterZoomIn.className).toContain('min-h-11')
    fireEvent.click(fitAfterZoomIn)
    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset zoom to fit' })).not.toBeInTheDocument()

    // Zoom out -> Fit button appears again, clicking resets to 100% and hides Fit.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(screen.getByText('90%')).toBeInTheDocument()
    const fitAfterZoomOut = screen.getByRole('button', { name: 'Reset zoom to fit' })
    fireEvent.click(fitAfterZoomOut)
    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset zoom to fit' })).not.toBeInTheDocument()
  })
})
