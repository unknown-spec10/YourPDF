import React, { Profiler } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as editPdf from '@/lib/editPdf'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  clearHandoff: vi.fn(),
  viewerRenderCount: 0,
  lastPageOverlayData: undefined as ReadonlyMap<number, unknown> | undefined,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/edit',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: vi.fn().mockResolvedValue(undefined),
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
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
    onDrawLine?: (page: number, line: { x0: number; y0: number; x1: number; y1: number }) => void
    onDrawInk?: (page: number, stroke: Array<[number, number]>) => void
    onPointClick?: (page: number, point: { x: number; y: number }) => void
    onTextSelection?: (
      page: number,
      rects: Array<{ x0: number; y0: number; x1: number; y1: number }>,
    ) => void
    onDocumentLoaded?: (pageCount: number) => void
    onFileUnlocked?: (file: File) => void
    onChooseAnotherFile?: () => void
    unlockRoute?: string
    unlockActionVerb?: string
  }) => {
    mocks.viewerRenderCount += 1
    mocks.lastPageOverlayData = props.pageOverlayData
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
          onClick={() => props.onDrawLine?.(0, { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.3 })}
        >
          mock draw line
        </button>
        <button
          type="button"
          onClick={() =>
            props.onDrawInk?.(0, [
              [0.1, 0.1],
              [0.2, 0.15],
              [0.3, 0.2],
            ])
          }
        >
          mock draw ink
        </button>
        <button
          type="button"
          onClick={() =>
            props.onTextSelection?.(0, [
              { x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.14 },
              { x0: 0.1, y0: 0.15, x1: 0.25, y1: 0.19 },
            ])
          }
        >
          mock highlight text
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
    const dialog = await screen.findByTestId('confirm-dialog')
    expect(dialog).toHaveTextContent(/unsaved/i)
    expect(screen.getByTestId('mock-pdf-canvas-viewer')).toBeInTheDocument()
  })

  it('suppresses the duplicate sidebar unlock warning while encrypted and unlocks in place', async () => {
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

describe('EditPdfPage RAF drag/resize preview, synchronous overlay cache, and guarded asset GC', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.viewerRenderCount = 0
    mocks.lastPageOverlayData = undefined
    fetchMock = vi.fn<typeof fetch>().mockResolvedValue(makeInspectOk())
    vi.stubGlobal('fetch', fetchMock)
    mocks.submitJob.mockResolvedValue(makePdfResponse())
    let blobSeq = 0
    URL.createObjectURL = vi.fn(() => `blob:test-${++blobSeq}`)
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.style.overflow = ''
  })

  async function mountAndHydrate(fields: Array<Record<string, unknown>> = []) {
    fetchMock.mockResolvedValueOnce(makeInspectOk(fields))
    const onRender = vi.fn()
    const rendered = render(
      <Profiler id="EditPdfPage" onRender={onRender}>
        <EditPdfPage />
      </Profiler>,
    )
    dropFile('perf.pdf')
    await screen.findByTestId('mock-pdf-canvas-viewer')
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByRole('button', { name: 'mock load 2 pages' }))
    return { ...rendered, onRender }
  }

  function stubImageLoad(width = 200, height = 100) {
    class MockImage {
      naturalWidth = width
      naturalHeight = height
      width = width
      height = height
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', MockImage)
  }

  it('previews pointer-move drags via rAF across all 7 annotation types with zero EditPdfPage renders during move and single commit on pointerup', async () => {
    stubImageLoad(200, 100)
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const { container, onRender } = await mountAndHydrate()
    const overlay = within(screen.getByTestId('mock-page-0-overlay'))

    // 1. Rectangle (Shape defaults to Rectangle)
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const rectEl = overlay.getByRole('group', { name: /Rectangle on page 1/i })

    // 2. Arrow (clear selection via Fill Forms -> Annotate so Shape subtype toggle is visible)
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    fireEvent.click(screen.getByRole('tab', { name: /Annotate/i }))
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^Arrow$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw line' }))
    const arrowHandle = overlay.getByRole('button', { name: /Arrow on page 1/i })
    const arrowLine = container.querySelector('line[data-annotation-svg-id]') as SVGElement
    expect(arrowLine).not.toBeNull()

    // 3. Highlight (multi-rect)
    fireEvent.click(screen.getByRole('button', { name: /^Highlight$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock highlight text' }))
    const highlightBtns = overlay.getAllByRole('button', { name: /Highlight on page 1/i })
    expect(highlightBtns).toHaveLength(2)

    // 4. Ink
    fireEvent.click(screen.getByRole('button', { name: /^Freehand$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw ink' }))
    const inkHandle = overlay.getByRole('button', { name: /Freehand.*on page 1/i })
    const inkGroup = container.querySelector('g[data-annotation-svg-id]') as SVGElement
    expect(inkGroup).not.toBeNull()

    // 5. Textbox
    fireEvent.click(screen.getByRole('button', { name: /^Text$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const textboxEl = overlay.getByRole('group', { name: /Text box on page 1/i })

    // 6. Sticky Note
    fireEvent.click(screen.getByRole('button', { name: /Sticky Note/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock place note' }))
    const stickyBtn = overlay.getByRole('button', { name: /Sticky note on page 1/i })
    const stickyWrapper = stickyBtn.parentElement as HTMLElement
    if (!screen.queryByTestId('sticky-note-popover')) {
      fireEvent.click(stickyBtn)
    }
    const stickyPopover = screen.getByTestId('sticky-note-popover')

    // 7. Image
    const imageInput = screen.getByLabelText('Upload image to PDF')
    const pngFile = new File(['png-bytes'], 'stamp.png', { type: 'image/png' })
    fireEvent.change(imageInput, { target: { files: [pngFile] } })
    const imageEl = await overlay.findByRole('group', { name: /Image stamp\.png on page 1/i })

    const cases: Array<{
      name: string
      dragTarget: HTMLElement
      previewDom: HTMLElement[]
      previewSvg?: SVGElement
      previewExtra?: HTMLElement[]
      expectMoved: () => void
    }> = [
      {
        name: 'highlight',
        dragTarget: highlightBtns[0],
        previewDom: highlightBtns,
        expectMoved: () => expect(highlightBtns[0].style.left).not.toBe('10%'),
      },
      {
        name: 'rect',
        dragTarget: rectEl,
        previewDom: [rectEl],
        expectMoved: () => expect(rectEl.style.left).not.toBe('10%'),
      },
      {
        name: 'arrow',
        dragTarget: arrowHandle,
        previewDom: [arrowHandle],
        previewSvg: arrowLine,
        expectMoved: () => expect(arrowHandle.style.left).not.toBe('10%'),
      },
      {
        name: 'ink',
        dragTarget: inkHandle,
        previewDom: [inkHandle],
        previewSvg: inkGroup,
        expectMoved: () => expect(inkHandle.style.left).not.toBe('10%'),
      },
      {
        name: 'textbox',
        dragTarget: textboxEl,
        previewDom: [textboxEl],
        expectMoved: () => expect(textboxEl.style.left).not.toBe('10%'),
      },
      {
        name: 'sticky_note',
        dragTarget: stickyBtn,
        previewDom: [stickyWrapper],
        previewExtra: [stickyPopover],
        expectMoved: () => expect(stickyWrapper.style.left).not.toBe('40%'),
      },
      {
        name: 'image',
        dragTarget: imageEl,
        previewDom: [imageEl],
        expectMoved: () => expect(imageEl.style.left).not.toBe('10%'),
      },
    ]

    for (const testCase of cases) {
      testCase.dragTarget.setPointerCapture = vi.fn()
      testCase.dragTarget.hasPointerCapture = vi.fn(() => true)
      testCase.dragTarget.releasePointerCapture = vi.fn()

      // Select first so pointerdown does not trigger selection render
      fireEvent.pointerDown(testCase.dragTarget, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
      rafSpy.mockClear()
      rafQueue.length = 0
      onRender.mockClear()
      mocks.viewerRenderCount = 0

      // 20 consecutive pointermove events -> zero renders, single coalesced rAF
      for (let i = 1; i <= 20; i += 1) {
        fireEvent.pointerMove(testCase.dragTarget, {
          pointerId: 1,
          clientX: 100 + i * 3,
          clientY: 100 + i * 4,
        })
      }

      expect(onRender, `${testCase.name} Profiler renders during pointermove`).toHaveBeenCalledTimes(0)
      expect(mocks.viewerRenderCount, `${testCase.name} EditPdfPage renders during pointermove`).toBe(0)
      expect(rafSpy, `${testCase.name} rAF calls`).toHaveBeenCalledTimes(1)

      // Flush rAF -> imperative translate3d applied
      const frame = rafQueue.shift()
      expect(frame).toBeDefined()
      frame!(16)
      for (const el of testCase.previewDom) {
        expect(el.style.transform, `${testCase.name} DOM transform`).toContain('translate3d(')
      }
      if (testCase.previewSvg) {
        expect(testCase.previewSvg.style.transform, `${testCase.name} SVG transform`).toContain('translate3d(')
      }
      for (const el of testCase.previewExtra ?? []) {
        expect(el.style.transform, `${testCase.name} extra transform`).toContain('translate3d(')
      }

      // Commit once on pointerup -> styles restored, exactly 1 EditPdfPage render
      mocks.viewerRenderCount = 0
      fireEvent.pointerUp(testCase.dragTarget, { pointerId: 1 })
      expect(mocks.viewerRenderCount, `${testCase.name} EditPdfPage renders on pointerup`).toBe(1)
      for (const el of testCase.previewDom) {
        expect(el.style.transform).toBe('')
      }
      if (testCase.previewSvg) {
        expect(testCase.previewSvg.style.transform).toBe('')
      }
      for (const el of testCase.previewExtra ?? []) {
        expect(el.style.transform).toBe('')
      }
      testCase.expectMoved()
    }

    rafSpy.mockRestore()
    cancelRafSpy.mockRestore()
  })

  it('previews corner resizes via rAF for rect, textbox, and aspect-locked image with single commit on pointerup', async () => {
    stubImageLoad(200, 100)
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const { onRender } = await mountAndHydrate()
    const overlay = within(screen.getByTestId('mock-page-0-overlay'))

    // Create rect, textbox, and image
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const rectEl = overlay.getByRole('group', { name: /Rectangle on page 1/i })

    fireEvent.click(screen.getByRole('button', { name: /^Text$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const textboxEl = overlay.getByRole('group', { name: /Text box on page 1/i })

    const imageInput = screen.getByLabelText('Upload image to PDF')
    fireEvent.change(imageInput, {
      target: { files: [new File(['png'], 'ratio.png', { type: 'image/png' })] },
    })
    const imageEl = await overlay.findByRole('group', { name: /Image ratio\.png on page 1/i })

    for (const [label, el] of [
      ['rect', rectEl],
      ['textbox', textboxEl],
      ['image', imageEl],
    ] as const) {
      fireEvent.click(el)
      const seHandle = el.querySelector('[data-testid="resize-handle-se"]') as HTMLElement
      expect(seHandle, `${label} se handle`).not.toBeNull()
      seHandle.setPointerCapture = vi.fn()
      seHandle.hasPointerCapture = vi.fn(() => true)
      seHandle.releasePointerCapture = vi.fn()

      const initialWidth = el.style.width
      fireEvent.pointerDown(seHandle, { button: 0, pointerId: 2, clientX: 200, clientY: 200 })
      rafSpy.mockClear()
      rafQueue.length = 0
      onRender.mockClear()
      mocks.viewerRenderCount = 0

      for (let i = 1; i <= 15; i += 1) {
        fireEvent.pointerMove(seHandle, {
          pointerId: 2,
          clientX: 200 + i * 4,
          clientY: 200 + i * 2,
        })
      }
      expect(onRender).toHaveBeenCalledTimes(0)
      expect(mocks.viewerRenderCount).toBe(0)
      expect(rafSpy).toHaveBeenCalledTimes(1)

      rafQueue.shift()!(16)
      expect(el.style.width).not.toBe(initialWidth)

      if (label === 'image') {
        // Verify aspect ratio lock (naturalWidth=200, naturalHeight=100 -> 2:1 on 595x842 page)
        const wPx = (parseFloat(el.style.width) / 100) * 595
        const hPx = (parseFloat(el.style.height) / 100) * 842
        expect(wPx / hPx).toBeCloseTo(2, 1)
      }

      mocks.viewerRenderCount = 0
      fireEvent.pointerUp(seHandle, { pointerId: 2 })
      expect(mocks.viewerRenderCount).toBe(1)
      expect(el.style.width).not.toBe(initialWidth)
    }

    rafSpy.mockRestore()
  })

  it('cancels pending rAF and restores inline preview styles without committing on pointercancel and unmount', async () => {
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const { unmount } = await mountAndHydrate()

    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const rectEl = screen.getByRole('group', { name: /Rectangle on page 1/i })
    rectEl.setPointerCapture = vi.fn()
    rectEl.hasPointerCapture = vi.fn(() => true)
    rectEl.releasePointerCapture = vi.fn()

    // Case 1: pointercancel mid-drag restores transform and cancels queued frame without modifying history
    fireEvent.pointerDown(rectEl, { button: 0, pointerId: 3, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(rectEl, { pointerId: 3, clientX: 150, clientY: 160 })
    rafQueue.shift()!(16)
    expect(rectEl.style.transform).toContain('translate3d(')

    // Queue another frame and cancel before it flushes
    fireEvent.pointerMove(rectEl, { pointerId: 3, clientX: 180, clientY: 190 })
    mocks.viewerRenderCount = 0
    cancelRafSpy.mockClear()
    fireEvent.pointerCancel(rectEl, { pointerId: 3 })

    expect(cancelRafSpy).toHaveBeenCalledTimes(1)
    expect(rectEl.style.transform).toBe('')
    expect(rectEl.style.left).toBe('10%')
    expect(mocks.viewerRenderCount).toBe(0)

    // Undo once removes the rect itself (confirming pointercancel added no drag history entry)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByRole('group', { name: /Rectangle on page 1/i })).not.toBeInTheDocument()

    // Case 2: unmount mid-drag cancels pending rAF and restores styles cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    const rectAgain = screen.getByRole('group', { name: /Rectangle on page 1/i })
    rectAgain.setPointerCapture = vi.fn()
    fireEvent.pointerDown(rectAgain, { button: 0, pointerId: 4, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(rectAgain, { pointerId: 4, clientX: 140, clientY: 140 })
    cancelRafSpy.mockClear()
    unmount()
    expect(cancelRafSpy).toHaveBeenCalled()

    rafSpy.mockRestore()
    cancelRafSpy.mockRestore()
  })

  it('renders EditPdfPage once (not twice) per annotation, selection, and form-value update while preserving structural sharing for unaffected pages', async () => {
    await mountAndHydrate([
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
    ])

    await screen.findByText(/Fill Forms \(1\)/)
    const page1Before = mocks.lastPageOverlayData?.get(1)
    expect(page1Before).toBeDefined()

    // Adding an annotation on page 0 -> exactly 1 EditPdfPage render, page 1 overlay unchanged
    mocks.viewerRenderCount = 0
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    mocks.viewerRenderCount = 0
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    expect(mocks.viewerRenderCount).toBe(1)
    expect(mocks.lastPageOverlayData?.get(1)).toBe(page1Before)

    // Selecting another annotation -> 1 EditPdfPage render
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    const rects = screen.getAllByRole('group', { name: /Rectangle on page 1/i })
    mocks.viewerRenderCount = 0
    fireEvent.click(rects[0])
    expect(mocks.viewerRenderCount).toBe(1)
    expect(mocks.lastPageOverlayData?.get(1)).toBe(page1Before)

    // Form-value keystroke -> 1 EditPdfPage render, page 1 overlay unchanged
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    const page1FormsBefore = mocks.lastPageOverlayData?.get(1)
    const input = await screen.findByLabelText(/Client Name/i)
    mocks.viewerRenderCount = 0
    fireEvent.change(input, { target: { value: 'Acme' } })
    expect(mocks.viewerRenderCount).toBe(1)
    expect(mocks.lastPageOverlayData?.get(1)).toBe(page1FormsBefore)
  })

  it('skips asset GC scans when assetStoreRef is empty or on selection/form-only updates, and revokes unreferenced image URLs after deletion and history eviction', async () => {
    stubImageLoad(100, 100)
    await mountAndHydrate([
      {
        id: 'f1',
        xref: 10,
        page: 0,
        field_name: 'notes_field',
        field_label: 'Notes Field',
        field_type: 'text',
        rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 },
        value: '',
        on_state: '',
        options: [],
        multiline: false,
        read_only: false,
      },
    ])
    await screen.findByText(/Fill Forms \(1\)/)

    const gcScanSpy = vi.spyOn(editPdf, 'findUnreferencedImageAssetIds')

    // 1. With zero image assets loaded, history updates skip scanning completely
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    gcScanSpy.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock draw box' }))
    expect(gcScanSpy).not.toHaveBeenCalled()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()

    // 2. Load an image asset
    const imageInput = screen.getByLabelText('Upload image to PDF')
    const createObjectUrlMock = URL.createObjectURL as ReturnType<typeof vi.fn>
    createObjectUrlMock.mockClear()
    fireEvent.change(imageInput, {
      target: { files: [new File(['png'], 'logo.png', { type: 'image/png' })] },
    })
    await screen.findByRole('group', { name: /Image logo\.png on page 1/i })
    const createdUrl = createObjectUrlMock.mock.results[0].value as string

    // Selection-only update skips GC scan
    const rects = screen.getAllByRole('group', { name: /Rectangle on page 1/i })
    gcScanSpy.mockClear()
    fireEvent.click(rects[0])
    expect(gcScanSpy).not.toHaveBeenCalled()

    // Form-value-only update skips GC scan
    fireEvent.click(screen.getByRole('tab', { name: /Fill Forms/i }))
    const input = await screen.findByLabelText(/Notes Field/i)
    gcScanSpy.mockClear()
    fireEvent.change(input, { target: { value: 'hello' } })
    expect(gcScanSpy).not.toHaveBeenCalled()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()

    // 3. Delete the image: URL stays alive while still in undo history
    fireEvent.click(screen.getByRole('tab', { name: /Annotate/i }))
    const imageEl = screen.getByRole('group', { name: /Image logo\.png on page 1/i })
    fireEvent.click(imageEl)
    fireEvent.keyDown(imageEl, { key: 'Delete' })
    expect(screen.queryByRole('group', { name: /Image logo\.png on page 1/i })).not.toBeInTheDocument()
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(createdUrl)

    // 4. Evict the deleted image's snapshot from the 100-step undo history -> URL is revoked
    fireEvent.click(screen.getByRole('button', { name: /^Shape$/i }))
    const drawBoxBtn = screen.getByRole('button', { name: 'mock draw box' })
    for (let i = 0; i < 105; i += 1) {
      fireEvent.click(drawBoxBtn)
    }
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(createdUrl)
  }, 15000)
})
