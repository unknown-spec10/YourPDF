import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const { submitJobMock, getDocumentMock } = vi.hoisted(() => ({
  submitJobMock: vi.fn(),
  getDocumentMock: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: getDocumentMock,
}))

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

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: ({
    mode,
    pageOverlayData,
    renderPageOverlay,
    onPointClick,
    onDocumentLoaded,
  }: {
    mode: string
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (pageIndex: number, w: number, h: number, data: unknown) => React.ReactNode
    onPointClick?: (pageIndex: number, point: { x: number; y: number }) => void
    onDocumentLoaded?: (pageCount: number) => void
  }) => {
    return (
      <div data-testid="mock-pdf-viewer" data-mode={mode}>
        <button type="button" onClick={() => onDocumentLoaded?.(2)}>
          Load 2 pages
        </button>
        <button type="button" onClick={() => onPointClick?.(0, { x: 0.4, y: 0.3 })}>
          Place point on page 1
        </button>
        {renderPageOverlay?.(0, 600, 800, pageOverlayData?.get(0))}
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
  getFieldObjects: () => Promise<Map<string, Array<object>> | Record<string, unknown> | null>,
  numPages = 2,
): PDFDocumentProxy {
  return {
    numPages,
    getFieldObjects: vi.fn(getFieldObjects),
    getPage: vi.fn(),
  } as unknown as PDFDocumentProxy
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

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    submitJobMock.mockReset()
    getDocumentMock.mockReset()
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => SAMPLE_INSPECT_RESPONSE,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('skips /api/v1/edit/inspect-forms for a non-form PDF and leaves Annotate ready', async () => {
    const doc = makeMockPdfDoc(async () => null, 3)
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve(doc),
      destroy: vi.fn(),
    })

    render(<EditPdfPage />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const pdf = makePdfFile('report.pdf')
    fireEvent.change(fileInput, { target: { files: [pdf] } })

    await waitFor(() => {
      expect(doc.getFieldObjects).toHaveBeenCalledTimes(1)
    })

    // Ensure scanning finishes and zero network requests were made to inspect-forms.
    await waitFor(() => {
      expect(screen.queryByText(/Scanning form fields/i)).not.toBeInTheDocument()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getDocumentMock).toHaveBeenCalledTimes(1)

    // Fill Forms tab shows no detected fields, and Annotate works immediately.
    fireEvent.click(screen.getByRole('tab', { name: 'Fill Forms' }))
    expect(
      screen.getByText(/No fillable form fields were detected in this PDF/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Annotate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Place point on page 1' }))
    expect(screen.getByText('Sticky Note · Page 1')).toBeInTheDocument()
  })

  it('also skips /api/v1/edit/inspect-forms when getFieldObjects returns an empty object or empty Map', async () => {
    const emptyMapDoc = makeMockPdfDoc(async () => new Map(), 2)
    getDocumentMock.mockReturnValueOnce({
      promise: Promise.resolve(emptyMapDoc),
      destroy: vi.fn(),
    })

    const { unmount } = render(<EditPdfPage />)
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('empty-map.pdf')] } })

    await waitFor(() => {
      expect(emptyMapDoc.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Scanning form fields/i)).not.toBeInTheDocument()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    unmount()

    const emptyObjDoc = makeMockPdfDoc(async () => ({}), 2)
    getDocumentMock.mockReturnValueOnce({
      promise: Promise.resolve(emptyObjDoc),
      destroy: vi.fn(),
    })

    render(<EditPdfPage />)
    const fileInput2 = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput2, { target: { files: [makePdfFile('empty-obj.pdf')] } })

    await waitFor(() => {
      expect(emptyObjDoc.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Scanning form fields/i)).not.toBeInTheDocument()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('inspects forms via server after local preflight detects fields, places a sticky note, fills a form field, and submits /api/v1/edit/apply', async () => {
    const formDoc = makeMockPdfDoc(async () => new Map([['client_name', [{ id: '1' }]]]), 2)
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve(formDoc),
      destroy: vi.fn(),
    })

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
      expect(formDoc.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/edit/inspect-forms'),
        expect.objectContaining({ method: 'POST' }),
      )
    })

    // Switch to Fill Forms and edit detected Client Name field
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms \(1\)/i }))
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

  it('shows the encrypted warning and unlock handoff without uploading when local parsing hits PasswordException', async () => {
    const encryptedErr = new Error('Document is encrypted')
    encryptedErr.name = 'PasswordException'
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.reject(encryptedErr),
      destroy: vi.fn(),
    }))

    render(<EditPdfPage />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('locked.pdf')] } })

    expect(
      await screen.findByText('This PDF is password-protected. Unlock it before editing.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open in Unlock PDF' })).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Apply Changes' })).toBeDisabled()
  })

  it('falls back to /api/v1/edit/inspect-forms when local PDF.js parsing fails with a non-password error', async () => {
    const parseErr = new Error('Invalid PDF structure')
    parseErr.name = 'InvalidPDFException'
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.reject(parseErr),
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

  it('falls back to /api/v1/edit/inspect-forms when getFieldObjects rejects', async () => {
    const failingFieldsDoc = makeMockPdfDoc(async () => {
      throw new Error('Malformed field tree')
    }, 2)
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve(failingFieldsDoc),
      destroy: vi.fn(),
    })

    render(<EditPdfPage />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [makePdfFile('broken-fields.pdf')] } })

    await waitFor(() => {
      expect(failingFieldsDoc.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/edit/inspect-forms'),
        expect.objectContaining({ method: 'POST' }),
      )
    })

    expect(await screen.findByRole('tab', { name: /Fill Forms \(1\)/i })).toBeInTheDocument()
  })

  it('aborts stale preflight when switching files mid-preflight', async () => {
    const pendingFieldsA = createDeferred<Map<string, Array<object>> | null>()
    const docA = makeMockPdfDoc(() => pendingFieldsA.promise, 2)
    const docB = makeMockPdfDoc(async () => null, 4)

    getDocumentMock
      .mockReturnValueOnce({ promise: Promise.resolve(docA), destroy: vi.fn() })
      .mockReturnValueOnce({ promise: Promise.resolve(docB), destroy: vi.fn() })

    render(<EditPdfPage />)

    const initialInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(initialInput, { target: { files: [makePdfFile('form-a.pdf')] } })

    await waitFor(() => {
      expect(docA.getFieldObjects).toHaveBeenCalledTimes(1)
    })

    // Replace file mid-preflight before docA.getFieldObjects settles.
    const replaceInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [makePdfFile('plain-b.pdf')] } })

    await waitFor(() => {
      expect(docB.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Scanning form fields/i)).not.toBeInTheDocument()
    })

    // Now resolve the stale preflight from form-a.pdf with fields; it must be ignored.
    await act(async () => {
      pendingFieldsA.resolve(new Map([['client_name', [{ id: '1' }]]]))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('tab', { name: 'Fill Forms' })).toBeInTheDocument()
  })

  it('aborts in-flight /api/v1/edit/inspect-forms fetch when switching to a non-form PDF', async () => {
    const docWithFields = makeMockPdfDoc(async () => new Map([['client_name', [{ id: '1' }]]]), 2)
    const docPlain = makeMockPdfDoc(async () => null, 3)
    getDocumentMock
      .mockReturnValueOnce({ promise: Promise.resolve(docWithFields), destroy: vi.fn() })
      .mockReturnValueOnce({ promise: Promise.resolve(docPlain), destroy: vi.fn() })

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

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(capturedSignal?.aborted).toBe(false)

    // Switch to a non-form PDF while server inspection for form-a.pdf is still in flight.
    const replaceInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [makePdfFile('plain-b.pdf')] } })

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true)
      expect(docPlain.getFieldObjects).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Scanning form fields/i)).not.toBeInTheDocument()
    })

    // Even if the stale fetch somehow resolves after abort, old fields are never applied.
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
    expect(screen.getByRole('tab', { name: 'Fill Forms' })).toBeInTheDocument()
  })
})
