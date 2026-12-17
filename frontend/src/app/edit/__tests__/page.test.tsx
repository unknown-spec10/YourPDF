import { memo } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { submitJobMock, pageRenderCounts, observedPropRefs } = vi.hoisted(() => ({
  submitJobMock: vi.fn(),
  pageRenderCounts: new Map<number, number>(),
  observedPropRefs: {
    renderPageOverlay: new Set<unknown>(),
    onDrawBox: new Set<unknown>(),
    onDrawLine: new Set<unknown>(),
    onDrawInk: new Set<unknown>(),
    onPointClick: new Set<unknown>(),
    onTextSelection: new Set<unknown>(),
    textLayerAriaLabel: new Set<unknown>(),
  },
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

interface MockPdfPageProps {
  pageIndex: number
  mode: string
  overlayData: unknown
  renderPageOverlay?: (pageIndex: number, w: number, h: number, data: unknown) => React.ReactNode
  onDrawBox?: unknown
  onDrawLine?: unknown
  onDrawInk?: unknown
  onPointClick?: (pageIndex: number, point: { x: number; y: number }) => void
  onTextSelection?: unknown
  textLayerAriaLabel?: (pageNumber: number) => string
}

const MockPdfPageCanvas = memo(function MockPdfPageCanvas({
  pageIndex,
  overlayData,
  renderPageOverlay,
  onPointClick,
  textLayerAriaLabel,
}: MockPdfPageProps) {
  pageRenderCounts.set(pageIndex, (pageRenderCounts.get(pageIndex) ?? 0) + 1)
  return (
    <div
      data-testid={`mock-pdf-page-${pageIndex}`}
      aria-label={textLayerAriaLabel?.(pageIndex + 1)}
    >
      <button type="button" onClick={() => onPointClick?.(pageIndex, { x: 0.4, y: 0.3 })}>
        Place point on page {pageIndex + 1}
      </button>
      {renderPageOverlay?.(pageIndex, 600, 800, overlayData)}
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
    onDocumentLoaded,
    textLayerAriaLabel,
  }: {
    mode: string
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (pageIndex: number, w: number, h: number, data: unknown) => React.ReactNode
    onDrawBox?: unknown
    onDrawLine?: unknown
    onDrawInk?: unknown
    onPointClick?: (pageIndex: number, point: { x: number; y: number }) => void
    onTextSelection?: unknown
    onDocumentLoaded?: (pageCount: number) => void
    textLayerAriaLabel?: (pageNumber: number) => string
  }) => {
    if (renderPageOverlay) observedPropRefs.renderPageOverlay.add(renderPageOverlay)
    if (onDrawBox) observedPropRefs.onDrawBox.add(onDrawBox)
    if (onDrawLine) observedPropRefs.onDrawLine.add(onDrawLine)
    if (onDrawInk) observedPropRefs.onDrawInk.add(onDrawInk)
    if (onPointClick) observedPropRefs.onPointClick.add(onPointClick)
    if (onTextSelection) observedPropRefs.onTextSelection.add(onTextSelection)
    if (textLayerAriaLabel) observedPropRefs.textLayerAriaLabel.add(textLayerAriaLabel)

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
            onDrawBox={onDrawBox}
            onDrawLine={onDrawLine}
            onDrawInk={onDrawInk}
            onPointClick={onPointClick}
            onTextSelection={onTextSelection}
            textLayerAriaLabel={textLayerAriaLabel}
          />
        ))}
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
    pageRenderCounts.clear()
    for (const set of Object.values(observedPropRefs)) {
      set.clear()
    }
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

  it('keeps viewer callbacks stable and avoids re-rendering unaffected pages on edits', async () => {
    render(<EditPdfPage />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const pdf = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [pdf] } })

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
    expect(screen.queryByText('Sticky Note · Page 1')).not.toBeInTheDocument()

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
    expect(observedPropRefs.textLayerAriaLabel.size).toBe(1)
  })
})
