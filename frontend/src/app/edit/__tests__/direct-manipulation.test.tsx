import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

import type {
  NormalizedLine,
  NormalizedPoint,
  NormalizedRect,
  PdfViewerMode,
} from '@/components/pdf/PdfCanvasViewer'

interface MockViewerProps {
  mode: PdfViewerMode
  pageOverlayData?: ReadonlyMap<number, unknown>
  renderPageOverlay?: (
    pageIndex: number,
    width: number,
    height: number,
    data: unknown,
    pageWidthPt: number,
  ) => ReactNode
  onDrawBox?: (pageIndex: number, rect: NormalizedRect) => void
  onDrawLine?: (pageIndex: number, line: NormalizedLine) => void
  onDrawInk?: (pageIndex: number, stroke: [number, number][]) => void
  onPointClick?: (pageIndex: number, point: NormalizedPoint) => void
  onTextSelection?: (pageIndex: number, rects: NormalizedRect[]) => void
  onCanvasBackgroundClick?: (pageIndex?: number) => void
  onDocumentLoaded?: (pageCount: number) => void
}

const viewerBridge: { latestProps: MockViewerProps | null } = {
  latestProps: null,
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/edit',
}))

vi.mock('next/dynamic', () => ({
  default: () => {
    return function MockPdfCanvasViewer(props: MockViewerProps) {
      viewerBridge.latestProps = props
      return (
        <div data-testid="mock-pdf-viewer" data-mode={props.mode}>
          <div
            data-page-index={0}
            className="relative overflow-hidden"
            style={{ width: 600, height: 800 }}
          >
            {props.renderPageOverlay?.(0, 600, 800, props.pageOverlayData?.get(0), 500)}
          </div>
        </div>
      )
    }
  },
}))

vi.mock('@/components/tool/ToolShell', () => ({
  default: function MockToolShell({
    file,
    onFileAccepted,
    settings,
    preview,
  }: {
    file: File | null
    onFileAccepted: (f: File) => void
    settings: ReactNode
    preview?: { title: string; children: ReactNode }
  }) {
    return (
      <div>
        {!file ? (
          <button
            type="button"
            onClick={() =>
              onFileAccepted(new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' }))
            }
          >
            Load test PDF
          </button>
        ) : (
          <div className="flex">
            <div data-testid="preview-pane">{preview?.children}</div>
            <aside data-testid="settings-pane">{settings}</aside>
          </div>
        )}
      </div>
    )
  },
}))

import EditPdfPage from '../page'

const MOCK_FORM_FIELDS = [
  {
    id: 'field-1',
    xref: 10,
    page: 0,
    field_name: 'client_name',
    field_label: 'Client Name',
    field_type: 'text',
    rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 },
    value: '',
    on_state: '',
    options: [],
    multiline: false,
    read_only: false,
  },
]

async function renderLoadedEditPage() {
  render(<EditPdfPage />)
  fireEvent.click(screen.getByRole('button', { name: 'Load test PDF' }))
  await waitFor(() => {
    expect(screen.getByTestId('mock-pdf-viewer')).toBeInTheDocument()
  })
  await waitFor(() => {
    expect(screen.getByRole('tab', { name: /Fill Forms \(1\)/i })).toBeInTheDocument()
  })
}

describe('EditPdfPage direct manipulation, synced inspector, clamped popovers, and mode isolation', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    viewerBridge.latestProps = null
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        page_count: 1,
        fields: MOCK_FORM_FIELDS,
      }),
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('allows selecting all annotation types while drawing tools are active and supports drag and corner resize', async () => {
    await renderLoadedEditPage()

    // 1. Add a highlight
    act(() => {
      viewerBridge.latestProps?.onTextSelection?.(0, [{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.24 }])
    })
    // 2. Switch to Shape (rect) and add a rectangle
    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.2, y0: 0.3, x1: 0.5, y1: 0.45 })
    })
    // 3. Switch to Freehand and add an ink stroke
    fireEvent.click(screen.getByRole('button', { name: 'Freehand' }))
    act(() => {
      viewerBridge.latestProps?.onDrawInk?.(0, [
        [0.1, 0.6],
        [0.3, 0.65],
      ])
    })
    // 4. Switch to Sticky Note and place a note
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.85, y: 0.5 })
    })

    // While Sticky Note drawing tool is still active, every annotation overlay stays pointer-events-auto
    const highlightBtn = screen.getByRole('button', { name: 'Highlight on page 1' })
    const rectGroup = screen.getByRole('group', { name: 'Rectangle on page 1' })
    const inkBtn = screen.getByRole('button', { name: 'Freehand on page 1' })
    expect(highlightBtn).toHaveClass('pointer-events-auto')
    expect(rectGroup).toHaveClass('pointer-events-auto')
    expect(inkBtn).toHaveClass('pointer-events-auto')

    // Clicking the rectangle while Sticky Note tool is active selects it and shows 4 corner resize handles
    fireEvent.click(rectGroup)
    expect(screen.getByText('Selection Properties')).toBeInTheDocument()
    expect(screen.getByTestId('resize-handle-nw')).toBeInTheDocument()
    expect(screen.getByTestId('resize-handle-ne')).toBeInTheDocument()
    expect(screen.getByTestId('resize-handle-sw')).toBeInTheDocument()
    expect(screen.getByTestId('resize-handle-se')).toBeInTheDocument()

    // Direct canvas drag moves the rectangle (60px right = +10% on 600px page, 80px down = +10% on 800px page)
    fireEvent.pointerDown(rectGroup, { clientX: 150, clientY: 280, pointerId: 1, button: 0 })
    fireEvent.pointerMove(rectGroup, { clientX: 210, clientY: 360, pointerId: 1 })
    fireEvent.pointerUp(rectGroup, { clientX: 210, clientY: 360, pointerId: 1 })

    expect(rectGroup.style.left).toBe('30%')
    expect(rectGroup.style.top).toBe('40%')

    // Corner resize handle resizes the rectangle and clamps within [0, 1]
    const seHandle = screen.getByTestId('resize-handle-se')
    fireEvent.pointerDown(seHandle, { clientX: 360, clientY: 440, pointerId: 2, button: 0 })
    fireEvent.pointerMove(seHandle, { clientX: 420, clientY: 520, pointerId: 2 })
    fireEvent.pointerUp(seHandle, { clientX: 420, clientY: 520, pointerId: 2 })

    expect(rectGroup.style.width).toBe('40%')
    expect(rectGroup.style.height).toBe('25%')
  })

  it('focuses an empty inline textarea on newly placed textboxes and re-enters inline edit on double-click', async () => {
    await renderLoadedEditPage()

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })

    const inlineEditor = screen.getByRole('textbox', { name: 'Edit text box on page 1' })
    expect(inlineEditor).toHaveFocus()
    expect(inlineEditor).toHaveValue('')
    expect(inlineEditor).not.toHaveValue('Text note')

    fireEvent.change(inlineEditor, { target: { value: 'Confirm renewal date' } })
    fireEvent.keyDown(inlineEditor, { key: 'Escape' })

    expect(screen.queryByRole('textbox', { name: 'Edit text box on page 1' })).not.toBeInTheDocument()
    const textboxGroup = screen.getByRole('group', {
      name: 'Text box on page 1: Confirm renewal date',
    })
    expect(textboxGroup).toHaveTextContent('Confirm renewal date')

    // Double-click re-enters inline editing
    fireEvent.doubleClick(textboxGroup)
    const reopened = screen.getByRole('textbox', { name: 'Edit text box on page 1' })
    expect(reopened).toHaveFocus()
    expect(reopened).toHaveValue('Confirm renewal date')
  })

  it('focuses selected overlays from pointer gestures and restores textbox overlay focus after inline editing exits for keyboard nudging', async () => {
    await renderLoadedEditPage()

    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.2, y0: 0.3, x1: 0.4, y1: 0.4 })
    })
    const rectGroup = screen.getByRole('group', { name: 'Rectangle on page 1' })

    // Pointer selection focuses the overlay despite preventDefault so arrow keys nudge it
    fireEvent.pointerDown(rectGroup, {
      clientX: 150,
      clientY: 280,
      pointerId: 1,
      button: 0,
      pointerType: 'mouse',
    })
    fireEvent.pointerUp(rectGroup, {
      clientX: 150,
      clientY: 280,
      pointerId: 1,
      pointerType: 'mouse',
    })
    expect(rectGroup).toHaveFocus()
    fireEvent.keyDown(rectGroup, { key: 'ArrowRight' })
    expect(rectGroup.style.left).toBe('21%')

    // Pointer interaction on a corner handle also keeps keyboard focus on the overlay
    const seHandle = within(rectGroup).getByTestId('resize-handle-se')
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.pointerDown(seHandle, {
      clientX: 260,
      clientY: 360,
      pointerId: 2,
      button: 0,
      pointerType: 'mouse',
    })
    fireEvent.pointerUp(seHandle, {
      clientX: 260,
      clientY: 360,
      pointerId: 2,
      pointerType: 'mouse',
    })
    expect(rectGroup).toHaveFocus()

    // Exiting inline textbox editing with Escape restores focus to its overlay for nudging
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.1, y0: 0.6, x1: 0.5, y1: 0.7 })
    })
    const textboxEditor = screen.getByRole('textbox', { name: 'Edit text box on page 1' })
    expect(textboxEditor).toHaveFocus()
    fireEvent.keyDown(textboxEditor, { key: 'Escape' })
    const textboxGroup = screen.getByRole('group', { name: /Text box on page 1/i })
    expect(textboxGroup).toHaveFocus()
    expect(textboxGroup.style.left).toBe('10%')
    fireEvent.keyDown(textboxGroup, { key: 'ArrowRight' })
    expect(textboxGroup.style.left).toBe('11%')
  })

  it('syncs Selection Properties controls to the selected annotation and preserves styles across tool switches', async () => {
    await renderLoadedEditPage()

    // Create a Yellow highlight at 45% opacity
    act(() => {
      viewerBridge.latestProps?.onTextSelection?.(0, [{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.24 }])
    })
    // Switch to Text tool (Dark Ink, 100% opacity, 14pt) and create a textbox
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })

    const settings = screen.getByTestId('settings-pane')
    expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()
    expect(within(settings).getByRole('button', { name: 'Dark Ink' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(settings).getByLabelText('Opacity')).toHaveValue('100')
    expect(within(settings).getByLabelText('Font Size')).toHaveValue('14')

    // Click the earlier highlight while Text tool is still active
    fireEvent.click(screen.getByRole('button', { name: 'Highlight on page 1' }))
    expect(within(settings).getByRole('button', { name: 'Yellow' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(settings).getByLabelText('Opacity')).toHaveValue('45')

    // Change highlight color to Blue -> updates only the highlight
    fireEvent.click(within(settings).getByRole('button', { name: 'Blue' }))
    expect(screen.getByRole('button', { name: 'Highlight on page 1' })).toHaveStyle({
      backgroundColor: '#38bdf8',
    })

    // Switching tools clears selection and returns inspector to Tool Properties without altering the highlight
    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Highlight on page 1' })).toHaveStyle({
      backgroundColor: '#38bdf8',
    })

    // Re-selecting the highlight restores Selection Properties with its preserved Blue color and 45% opacity
    fireEvent.click(screen.getByRole('button', { name: 'Highlight on page 1' }))
    expect(within(settings).getByRole('button', { name: 'Blue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(settings).getByLabelText('Opacity')).toHaveValue('45')

    // Inline Delete button in Selection Properties removes the selected annotation
    fireEvent.click(within(settings).getByRole('button', { name: 'Delete selected annotation' }))
    expect(screen.queryByRole('button', { name: 'Highlight on page 1' })).not.toBeInTheDocument()
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()
  })

  it('portals sticky note popovers outside the overflow-hidden page wrapper and clamps to viewport bounds', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })

    await renderLoadedEditPage()
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.96, y: 0.95 })
    })

    const popover = screen.getByTestId('sticky-note-popover')
    const pageWrapper = document.querySelector('[data-page-index="0"]') as HTMLElement
    // Rendered in document.body portal, NOT inside the overflow-hidden page wrapper
    expect(pageWrapper.contains(popover)).toBe(false)
    expect(popover.parentElement).toBe(document.body)

    const left = parseFloat(popover.style.left)
    const top = parseFloat(popover.style.top)
    expect(left).toBeGreaterThanOrEqual(16)
    expect(left + 240).toBeLessThanOrEqual(390 - 16)
    expect(top).toBeGreaterThanOrEqual(16)
    expect(top).toBeLessThanOrEqual(844 - 16)
  })

  it('clears selection/popovers and disables pointer events on all annotations when switching to Fill Forms', async () => {
    await renderLoadedEditPage()

    // Add a highlight and a sticky note (which opens its popover and selects it)
    act(() => {
      viewerBridge.latestProps?.onTextSelection?.(0, [{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.24 }])
    })
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.5, y: 0.5 })
    })

    expect(screen.getByTestId('sticky-note-popover')).toBeInTheDocument()
    const formInput = screen.getByRole('textbox', { name: 'Client Name' })
    expect(formInput).toHaveClass('pointer-events-none')

    // Switch to Fill Forms mode
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms \(1\)/i }))

    // Popover is closed, form field is interactive, and all annotations (including sticky note pin) are pointer-events-none
    expect(screen.queryByTestId('sticky-note-popover')).not.toBeInTheDocument()
    expect(formInput).toHaveClass('pointer-events-auto')
    expect(screen.getByRole('button', { name: 'Highlight on page 1' })).toHaveClass(
      'pointer-events-none',
    )
    const viewer = screen.getByTestId('mock-pdf-viewer')
    const notePin = within(viewer).getByRole('button', { name: /Sticky note on page 1/i })
    expect(notePin).toHaveClass('pointer-events-none')
    expect(notePin.parentElement).toHaveClass('pointer-events-none')

    // User can type directly into the form field
    fireEvent.change(formInput, { target: { value: 'Acme Corp' } })
    expect(formInput).toHaveValue('Acme Corp')
  })

  it('clears drag state when pointer capture is lost', async () => {
    await renderLoadedEditPage()

    fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.2, y0: 0.3, x1: 0.5, y1: 0.45 })
    })
    const rectangle = screen.getByRole('group', { name: 'Rectangle on page 1' })
    const leftBefore = rectangle.style.left
    const topBefore = rectangle.style.top

    fireEvent.pointerDown(rectangle, {
      clientX: 150,
      clientY: 280,
      pointerId: 1,
      button: 0,
    })
    fireEvent.lostPointerCapture(rectangle, { pointerId: 1 })
    fireEvent.pointerMove(rectangle, {
      clientX: 420,
      clientY: 520,
      pointerId: 1,
    })
    fireEvent.pointerUp(rectangle, {
      clientX: 420,
      clientY: 520,
      pointerId: 1,
    })

    expect(rectangle.style.left).toBe(leftBefore)
    expect(rectangle.style.top).toBe(topBefore)
  })

  it('does not leave a sticky pin click suppressed after a drag with no follow-up click', async () => {
    await renderLoadedEditPage()
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.5, y: 0.5 })
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close note popover' }))
    expect(screen.queryByTestId('sticky-note-popover')).not.toBeInTheDocument()

    const viewer = screen.getByTestId('mock-pdf-viewer')
    const pin = within(viewer).getByRole('button', { name: /Sticky note on page 1/i })
    fireEvent.pointerDown(pin, { clientX: 100, clientY: 100, pointerId: 1, button: 0 })
    fireEvent.pointerMove(pin, { clientX: 130, clientY: 120, pointerId: 1 })
    fireEvent.pointerUp(pin, { clientX: 130, clientY: 120, pointerId: 1 })

    // Let the drag's click-suppression window expire without a click landing.
    await new Promise((resolve) => setTimeout(resolve, 10))
    fireEvent.click(pin)
    expect(screen.getByTestId('sticky-note-popover')).toBeInTheDocument()
  })

  it('ignores a stale inline-edit id after undo removes the editing text box', async () => {
    await renderLoadedEditPage()

    act(() => {
      viewerBridge.latestProps?.onTextSelection?.(0, [{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.24 }])
    })
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })
    expect(screen.getByRole('textbox', { name: 'Edit text box on page 1' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(
      screen.queryByRole('group', { name: /Text box on page 1/i }),
    ).not.toBeInTheDocument()

    const highlight = screen.getByRole('button', { name: 'Highlight on page 1' })
    fireEvent.click(highlight)
    expect(highlight.style.left).toBe('10%')
    highlight.focus()
    fireEvent.keyDown(highlight, { key: 'ArrowRight' })
    expect(highlight.style.left).toBe('11%')
  })

  it('throttles sticky popover repositioning to one animation frame per scroll burst', async () => {
    const frames: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    await renderLoadedEditPage()
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.5, y: 0.5 })
    })
    expect(screen.getByTestId('sticky-note-popover')).toBeInTheDocument()
    expect(frames).toHaveLength(1)

    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('resize'))
    expect(frames).toHaveLength(1)

    act(() => {
      const frame = frames.shift()
      frame?.(16)
    })
    window.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)

    expect(rafSpy).toHaveBeenCalled()
    expect(cafSpy).toBeDefined()
  })

  it('handles Escape in priority order (inline editor -> sticky popover -> selection) and ignores open dialogs', async () => {
    await renderLoadedEditPage()
    const settings = screen.getByTestId('settings-pane')

    // 1. Inline textbox editor: first Escape exits inline editing, second Escape clears selection.
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })
    const inlineEditor = screen.getByRole('textbox', { name: 'Edit text box on page 1' })
    fireEvent.change(inlineEditor, { target: { value: 'Hello' } })

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Edit text box on page 1' })).not.toBeInTheDocument()
    expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()

    // 2. Sticky note popover: first Escape closes popover, second Escape clears selection.
    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.5, y: 0.5 })
    })
    expect(screen.getByTestId('sticky-note-popover')).toBeInTheDocument()
    expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('sticky-note-popover')).not.toBeInTheDocument()
    expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()

    // 3. Do not intercept Escape while an unrelated native <dialog open> is displayed.
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()
    } finally {
      dialog.remove()
    }

    // Once dialog is gone, Escape clears selection.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()
  })

  it('clears selection, open note popover, and inline textbox editing on canvas background click', async () => {
    await renderLoadedEditPage()
    const settings = screen.getByTestId('settings-pane')

    fireEvent.click(screen.getByRole('button', { name: 'Sticky Note' }))
    act(() => {
      viewerBridge.latestProps?.onPointClick?.(0, { x: 0.5, y: 0.5 })
    })
    expect(screen.getByTestId('sticky-note-popover')).toBeInTheDocument()
    expect(within(settings).getByText('Selection Properties')).toBeInTheDocument()

    act(() => {
      viewerBridge.latestProps?.onCanvasBackgroundClick?.(0)
    })
    expect(screen.queryByTestId('sticky-note-popover')).not.toBeInTheDocument()
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })
    expect(screen.getByRole('textbox', { name: 'Edit text box on page 1' })).toBeInTheDocument()

    act(() => {
      viewerBridge.latestProps?.onCanvasBackgroundClick?.(0)
    })
    expect(screen.queryByRole('textbox', { name: 'Edit text box on page 1' })).not.toBeInTheDocument()
    expect(within(settings).getByText('Tool Properties')).toBeInTheDocument()
  })

  it('applies containerType inline-size and proportional cqw font sizing to inline and static textboxes', async () => {
    await renderLoadedEditPage()

    const overlay = document.querySelector('[data-edit-page-overlay="true"]') as HTMLElement
    expect(overlay).toBeTruthy()
    expect(overlay.style.containerType).toBe('inline-size')

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    act(() => {
      viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.15, y0: 0.4, x1: 0.75, y1: 0.5 })
    })

    const expectedCqw = `${(14 / 500) * 100}cqw`
    const inlineEditor = screen.getByRole('textbox', { name: 'Edit text box on page 1' })
    expect(inlineEditor.style.fontSize).toBe(expectedCqw)

    fireEvent.change(inlineEditor, { target: { value: 'Scaled text' } })
    fireEvent.keyDown(inlineEditor, { key: 'Escape' })

    const staticText = within(screen.getByTestId('mock-pdf-viewer')).getByText('Scaled text')
    expect(staticText.style.fontSize).toBe(expectedCqw)
  })

  it('unifies resizable overlay selection, inline editing isolation, keyboard suppression, and resize handles across rect, image, and textbox', async () => {
    class MockImage {
      naturalWidth = 120
      naturalHeight = 60
      width = 120
      height = 60
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', MockImage)
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-image')
    const revokeObjectUrlSpy = vi.fn()
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlSpy,
    })

    try {
      await renderLoadedEditPage()

      // 1. Add a rectangle
      fireEvent.click(screen.getByRole('button', { name: 'Shape' }))
      act(() => {
        viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.1, y0: 0.15, x1: 0.3, y1: 0.25 })
      })

      // 2. Upload an image
      const imageInput = screen.getByLabelText('Upload image to PDF') as HTMLInputElement
      const pngFile = new File(['png-bytes'], 'stamp.png', { type: 'image/png' })
      fireEvent.change(imageInput, { target: { files: [pngFile] } })
      const imageGroup = await screen.findByRole('group', { name: 'Image stamp.png on page 1' })
      expect(imageGroup).toHaveClass('select-none')
      expect(imageGroup).toHaveAttribute('data-selected', 'true')
      expect(within(imageGroup).getByTestId('resize-handle-nw')).toBeInTheDocument()
      expect(within(imageGroup).getByTestId('resize-handle-ne')).toBeInTheDocument()
      expect(within(imageGroup).getByTestId('resize-handle-sw')).toBeInTheDocument()
      expect(within(imageGroup).getByTestId('resize-handle-se')).toBeInTheDocument()

      // 3. Draw a textbox (enters inline edit immediately)
      fireEvent.click(screen.getByRole('button', { name: 'Text' }))
      act(() => {
        viewerBridge.latestProps?.onDrawBox?.(0, { x0: 0.2, y0: 0.5, x1: 0.7, y1: 0.6 })
      })

      const textboxGroup = screen.getByRole('group', { name: /Text box on page 1/i })
      expect(screen.getByRole('textbox', { name: 'Edit text box on page 1' })).toBeInTheDocument()
      expect(textboxGroup).toHaveAttribute('data-selected', 'true')
      expect(textboxGroup).toHaveClass('pointer-events-auto', 'cursor-text')
      expect(textboxGroup).not.toHaveClass('touch-none')
      expect(within(textboxGroup).getByTestId('resize-handle-nw')).toBeInTheDocument()
      expect(within(textboxGroup).getByTestId('resize-handle-se')).toBeInTheDocument()

      // Clicking the editing textbox must NOT clear editingTextId
      fireEvent.click(textboxGroup)
      expect(screen.getByRole('textbox', { name: 'Edit text box on page 1' })).toBeInTheDocument()

      // Keyboard movement and pointer move drag are suppressed while editing
      const textboxLeftBefore = textboxGroup.style.left
      fireEvent.keyDown(textboxGroup, { key: 'ArrowRight' })
      expect(textboxGroup.style.left).toBe(textboxLeftBefore)
      fireEvent.pointerDown(textboxGroup, { clientX: 150, clientY: 420, pointerId: 7, button: 0 })
      fireEvent.pointerMove(textboxGroup, { clientX: 240, clientY: 460, pointerId: 7 })
      fireEvent.pointerUp(textboxGroup, { clientX: 240, clientY: 460, pointerId: 7 })
      expect(textboxGroup.style.left).toBe(textboxLeftBefore)

      // Clicking rect clears editingTextId and renders CornerResizeHandles on rect
      const rectGroup = screen.getByRole('group', { name: 'Rectangle on page 1' })
      fireEvent.click(rectGroup)
      expect(
        screen.queryByRole('textbox', { name: 'Edit text box on page 1' }),
      ).not.toBeInTheDocument()
      expect(rectGroup).toHaveAttribute('data-selected', 'true')
      expect(within(rectGroup).getByTestId('resize-handle-nw')).toBeInTheDocument()
      expect(within(rectGroup).getByTestId('resize-handle-ne')).toBeInTheDocument()
      expect(within(rectGroup).getByTestId('resize-handle-sw')).toBeInTheDocument()
      expect(within(rectGroup).getByTestId('resize-handle-se')).toBeInTheDocument()

      // Double-clicking textbox re-enters inline editing; clicking image clears editingTextId
      fireEvent.doubleClick(textboxGroup)
      expect(screen.getByRole('textbox', { name: 'Edit text box on page 1' })).toBeInTheDocument()
      fireEvent.click(imageGroup)
      expect(
        screen.queryByRole('textbox', { name: 'Edit text box on page 1' }),
      ).not.toBeInTheDocument()
      expect(imageGroup).toHaveAttribute('data-selected', 'true')
      expect(within(imageGroup).getByTestId('resize-handle-nw')).toBeInTheDocument()
      expect(within(imageGroup).getByTestId('resize-handle-se')).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectURL,
      })
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectURL,
      })
    }
  })
})
