import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
  capturedViewerProps: null as {
    file?: File
    onDrawBox?: (page: number, rect: { x0: number; y0: number; x1: number; y1: number }) => void
    onPointClick?: (page: number, point: { x: number; y: number }) => void
    onDocumentLoaded?: (pageCount: number) => void
    onFileUnlocked?: (file: File) => void
    onChooseAnotherFile?: () => void
    unlockRoute?: string
    unlockActionVerb?: string
  } | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/edit',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: vi.fn().mockResolvedValue(undefined),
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

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: (props: {
    file: File
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (
      pageIndex: number,
      width: number,
      height: number,
      data: unknown,
    ) => React.ReactNode
    onDrawBox?: (page: number, rect: { x0: number; y0: number; x1: number; y1: number }) => void
    onPointClick?: (page: number, point: { x: number; y: number }) => void
    onDocumentLoaded?: (pageCount: number) => void
    onFileUnlocked?: (file: File) => void
    onChooseAnotherFile?: () => void
    unlockRoute?: string
    unlockActionVerb?: string
  }) => {
    mocks.capturedViewerProps = props
    return (
      <div data-testid="mock-pdf-canvas-viewer" data-file-name={props.file.name}>
        <button type="button" onClick={() => props.onDocumentLoaded?.(2)}>
          mock load 2 pages
        </button>
        <button
          type="button"
          onClick={() => props.onDrawBox?.(0, { x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.2 })}
        >
          mock draw box
        </button>
        <button
          type="button"
          onClick={() => props.onPointClick?.(0, { x: 0.4, y: 0.4 })}
        >
          mock place note
        </button>
        {props.onFileUnlocked && (
          <button
            type="button"
            onClick={() =>
              props.onFileUnlocked?.(
                new File(['%PDF-1.4 unlocked'], 'unlocked.pdf', { type: 'application/pdf' }),
              )
            }
          >
            mock unlock in place
          </button>
        )}
        <div data-testid="mock-page-0-overlay">
          {props.renderPageOverlay?.(0, 595, 842, props.pageOverlayData?.get(0))}
        </div>
      </div>
    )
  },
}))

import EditPdfPage from '../edit/page'

function makeInspectOk(fields: Array<Record<string, unknown>> = []) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      page_count: 2,
      fields,
    }),
  } as Response
}

function makeInspectError(status: number, code: string | undefined, detail: string) {
  return {
    ok: false,
    status,
    json: async () => ({ code, detail }),
  } as Response
}

function makePdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        if (name.toLowerCase() === 'content-type') return 'application/pdf'
        if (name.toLowerCase() === 'content-disposition') {
          return 'attachment; filename="edited_doc.pdf"'
        }
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4 edited'], { type: 'application/pdf' }),
  }
}

function dropFile(name = 'report.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop a pdf/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('EditPdfPage workspace recovery, inline unlock, and form hydration', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.capturedViewerProps = null
    mocks.takeFile.mockResolvedValue(null)
    fetchMock = vi.fn<typeof fetch>().mockResolvedValue(makeInspectOk())
    vi.stubGlobal('fetch', fetchMock)
    mocks.submitJob.mockResolvedValue(makePdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.style.overflow = ''
  })

  it('preserves file, annotations, and form inputs on failed export retry and supports Adjust settings after export', async () => {
    fetchMock.mockResolvedValueOnce(
      makeInspectOk([
        {
          id: 'f1',
          xref: 10,
          page: 0,
          field_name: 'client_name',
          field_label: 'Client Name',
          field_type: 'text',
          rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 },
          value: 'Initial',
          on_state: '',
          options: [],
          multiline: false,
          read_only: false,
        },
      ]),
    )

    render(<EditPdfPage />)
    dropFile('quarterly-report.pdf')

    // Wait for form inspection to hydrate the field
    await screen.findByText(/Fill Forms \(1\)/)

    // Add a sticky note annotation
    fireEvent.click(screen.getByRole('button', { name: /Sticky Note/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'mock place note' }))

    // Switch to Fill Forms and edit the field
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    const input = await screen.findByLabelText(/Client Name/i)
    fireEvent.change(input, { target: { value: 'Acme Corp' } })

    // Fail the first Apply Changes request
    mocks.submitJob.mockRejectedValueOnce(new Error('Temporary export error'))
    fireEvent.click(screen.getByRole('button', { name: /Apply Changes/i }))

    const tryAgainBtn = await screen.findByRole('button', { name: /Try again/i })
    fireEvent.click(tryAgainBtn)

    // File, annotation, and form input should all remain intact
    await screen.findByTestId('mock-pdf-canvas-viewer')
    expect(screen.getByTestId('mock-pdf-canvas-viewer')).toHaveAttribute(
      'data-file-name',
      'quarterly-report.pdf',
    )
    expect(screen.getByLabelText(/Client Name/i)).toHaveValue('Acme Corp')
    expect(screen.getByRole('button', { name: /Apply Changes/i })).toBeEnabled()

    // Succeed on the second attempt and verify Adjust settings restores the workspace
    mocks.submitJob.mockResolvedValueOnce(makePdfResponse())
    fireEvent.click(screen.getByRole('button', { name: /Apply Changes/i }))

    const adjustBtn = await screen.findByRole('button', { name: /Adjust settings/i })
    fireEvent.click(adjustBtn)

    await screen.findByTestId('mock-pdf-canvas-viewer')
    expect(screen.getByLabelText(/Client Name/i)).toHaveValue('Acme Corp')
  })

  it('opens the unsaved-changes confirmation dialog before discarding active edits', async () => {
    render(<EditPdfPage />)
    dropFile('draft.pdf')

    await screen.findByTestId('mock-pdf-canvas-viewer')
    fireEvent.click(screen.getByRole('button', { name: /Sticky Note/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock place note' }))

    // Clicking Remove file should prompt confirmation rather than immediately resetting
    fireEvent.click(screen.getByRole('button', { name: /Remove file/i }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(/unsaved/i)
    expect(screen.getByTestId('mock-pdf-canvas-viewer')).toBeInTheDocument()
  })

  it('wires inline unlock on PdfCanvasViewer, suppresses duplicate sidebar unlock warning, and unlocks in place', async () => {
    fetchMock
      .mockResolvedValueOnce(
        makeInspectError(422, 'ENCRYPTED_PDF', 'This PDF is password-protected.'),
      )
      .mockResolvedValueOnce(makeInspectOk())

    render(<EditPdfPage />)
    dropFile('locked.pdf')

    await screen.findByTestId('mock-pdf-canvas-viewer')
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // PdfCanvasViewer receives full inline unlock props
    expect(mocks.capturedViewerProps?.unlockRoute).toBe('/edit')
    expect(mocks.capturedViewerProps?.unlockActionVerb).toBe('editing')
    expect(typeof mocks.capturedViewerProps?.onFileUnlocked).toBe('function')
    expect(typeof mocks.capturedViewerProps?.onChooseAnotherFile).toBe('function')

    // Duplicate yellow sidebar Unlock PDF button is suppressed
    expect(screen.queryByRole('button', { name: /Open in Unlock PDF/i })).not.toBeInTheDocument()
    // Apply Changes is disabled while encrypted
    expect(screen.getByRole('button', { name: /Apply Changes/i })).toBeDisabled()

    // Unlocking in place swaps the file and re-runs form inspection
    fireEvent.click(screen.getByRole('button', { name: 'mock unlock in place' }))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
    expect(screen.getByTestId('mock-pdf-canvas-viewer')).toHaveAttribute(
      'data-file-name',
      'unlocked.pdf',
    )
  })

  it('keeps annotations drawn during background form inspection undoable one by one', async () => {
    let resolveInspect!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveInspect = resolve
        }),
    )

    render(<EditPdfPage />)
    dropFile('slow-forms.pdf')
    await screen.findByTestId('mock-pdf-canvas-viewer')

    // Draw two annotations while inspect-forms is still pending
    fireEvent.click(screen.getByRole('button', { name: /Sticky Note/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock place note' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock place note' }))

    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()

    // Now resolve background form inspection
    resolveInspect(
      makeInspectOk([
        {
          id: 'f1',
          xref: 12,
          page: 0,
          field_name: 'full_name',
          field_label: 'Full Name',
          field_type: 'text',
          rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 },
          value: 'Ada Lovelace',
          on_state: '',
          options: [],
          multiline: false,
          read_only: false,
        },
      ]),
    )

    await screen.findByText(/Fill Forms \(1\)/)

    // Both undo steps must still be present
    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    expect(undoBtn).toBeEnabled()
    fireEvent.click(undoBtn)
    expect(undoBtn).toBeEnabled()
    fireEvent.click(undoBtn)
    expect(undoBtn).toBeDisabled()
  })

  it('shows a danger-styled corrupt-file notice with Choose another file for 422 CORRUPT_PDF and never suggests Unlock PDF', async () => {
    fetchMock.mockResolvedValueOnce(
      makeInspectError(422, 'CORRUPT_PDF', 'This PDF file appears to be corrupted.'),
    )

    render(<EditPdfPage />)
    dropFile('broken.pdf')

    const noticeText = await screen.findByText(/corrupted/i)
    const alert = noticeText.closest('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.className).toContain('bg-danger-subtle')
    expect(screen.queryByText(/Unlock PDF/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Apply Changes/i })).toBeDisabled()

    // Clicking Choose another file returns to the dropzone
    fireEvent.click(screen.getByRole('button', { name: /Choose another file/i }))
    expect(await screen.findByRole('button', { name: /drop a pdf/i })).toBeInTheDocument()
  })

  it('shows a retryable warning with Retry scan for transient form inspection failures', async () => {
    fetchMock
      .mockResolvedValueOnce(makeInspectError(503, undefined, 'Service busy, try again shortly.'))
      .mockResolvedValueOnce(makeInspectOk())

    render(<EditPdfPage />)
    dropFile('busy.pdf')

    expect(await screen.findByText(/Service busy, try again shortly\./i)).toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: /Retry scan/i })

    // User can still annotate and Apply Changes is not blocked by transient scan failure
    fireEvent.click(screen.getByRole('button', { name: /Sticky Note/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock place note' }))
    expect(screen.getByRole('button', { name: /Apply Changes/i })).toBeEnabled()

    // Retrying scan re-invokes inspect-forms and clears the warning on success
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Retry scan/i })).not.toBeInTheDocument()
    })
  })
})
