import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { submitJobMock } = vi.hoisted(() => ({
  submitJobMock: vi.fn(),
}))

const urlMocks = vi.hoisted(() => {
  const createObjectURL = vi.fn(() => `blob:test-${createObjectURL.mock.calls.length}`)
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

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: ({
    mode,
    pageOverlayData,
    renderPageOverlay,
    onDrawBox,
    onPointClick,
    onDocumentLoaded,
  }: {
    mode: string
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (pageIndex: number, w: number, h: number, data: unknown) => React.ReactNode
    onDrawBox?: (
      pageIndex: number,
      rect: { x0: number; y0: number; x1: number; y1: number },
    ) => void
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
        <button type="button" onClick={() => onPointClick?.(1, { x: 0.5, y: 0.5 })}>
          Place point on page 2
        </button>
        <button
          type="button"
          onClick={() => onDrawBox?.(0, { x0: 0.1, y0: 0.12, x1: 0.4, y1: 0.22 })}
        >
          Draw box on page 1
        </button>
        <button
          type="button"
          onClick={() => onDrawBox?.(1, { x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.3 })}
        >
          Draw box on page 2
        </button>
        {renderPageOverlay?.(0, 600, 800, pageOverlayData?.get(0))}
        {renderPageOverlay?.(1, 600, 800, pageOverlayData?.get(1))}
      </div>
    )
  },
}))

import EditPdfPage from '../page'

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
    const pdf = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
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
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    const rectangles = screen.getAllByRole('group', { name: 'Rectangle on page 1' })
    expect(rectangles).toHaveLength(2)
    expect(rectangles[0]).toHaveAttribute('data-selected', 'false')
    expect(rectangles[1]).toHaveAttribute('data-selected', 'true')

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
})
