import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { submitJobMock } = vi.hoisted(() => ({
  submitJobMock: vi.fn(),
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

describe('EditPdfPage', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    submitJobMock.mockReset()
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

    const pdf = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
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
    expect(screen.getByText('1 AcroForm field filled')).toBeInTheDocument()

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
})
