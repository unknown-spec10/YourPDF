import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const pdfMocks = vi.hoisted(() => ({
  textLayerCtor: vi.fn(),
  textLayerRender: vi.fn().mockResolvedValue(undefined),
  textLayerCancel: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/redact',
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
  TextLayer: class MockTextLayer {
    constructor(...args: unknown[]) {
      pdfMocks.textLayerCtor(...args)
    }
    render = pdfMocks.textLayerRender
    cancel = pdfMocks.textLayerCancel
  },
}))

import * as pdfjsModule from '@/lib/pdfjs'
import PdfCanvasViewer, { PdfPageCanvas } from '../PdfCanvasViewer'

function createMockDoc(): PDFDocumentProxy {
  return {
    getPage: vi.fn().mockResolvedValue({
      getViewport: () => ({ width: 500, height: 800, scale: 1 }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      getTextContent: () => Promise.resolve({ items: [] }),
    }),
  } as unknown as PDFDocumentProxy
}

describe('PdfPageCanvas accessibility and single-pointer interactions', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('inserts a default centered box on single-click tap in draw mode without dragging', () => {
    const onDrawBox = vi.fn()
    const { container } = render(
      <PdfPageCanvas
        doc={createMockDoc()}
        pageIndex={0}
        scale={1}
        mode="draw"
        onDrawBox={onDrawBox}
      />,
    )

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 800,
      width: 500,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const drawLayer = screen.getByTestId('pdf-draw-layer-0')
    drawLayer.setPointerCapture = vi.fn()

    fireEvent.pointerDown(drawLayer, { clientX: 250, clientY: 400, pointerId: 1 })
    fireEvent.pointerUp(drawLayer, { clientX: 250, clientY: 400, pointerId: 1 })

    expect(onDrawBox).toHaveBeenCalledTimes(1)
    expect(onDrawBox).toHaveBeenCalledWith(0, {
      x0: 0.375,
      y0: 0.45,
      x1: 0.625,
      y1: 0.55,
    })
  })

  it('preserves drag-to-draw box creation in draw mode', () => {
    const onDrawBox = vi.fn()
    const { container } = render(
      <PdfPageCanvas
        doc={createMockDoc()}
        pageIndex={0}
        scale={1}
        mode="draw"
        onDrawBox={onDrawBox}
      />,
    )

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 800,
      width: 500,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const drawLayer = screen.getByTestId('pdf-draw-layer-0')
    drawLayer.setPointerCapture = vi.fn()

    fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 1 })
    fireEvent.pointerMove(drawLayer, { clientX: 200, clientY: 240, pointerId: 1 })
    fireEvent.pointerUp(drawLayer, { clientX: 200, clientY: 240, pointerId: 1 })

    expect(onDrawBox).toHaveBeenCalledTimes(1)
    expect(onDrawBox).toHaveBeenCalledWith(0, {
      x0: 0.1,
      y0: 0.1,
      x1: 0.4,
      y1: 0.3,
    })
  })

  it('applies touch-none to pdf-draw-layer-0 only in draw mode and omits it in idle and select-text modes', () => {
    const doc = createMockDoc()
    const { rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />,
    )
    expect(screen.getByTestId('pdf-draw-layer-0')).toHaveClass('touch-none')

    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />)
    expect(screen.getByTestId('pdf-draw-layer-0')).not.toHaveClass('touch-none')

    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="select-text" />)
    expect(screen.getByTestId('pdf-draw-layer-0')).not.toHaveClass('touch-none')
  })

  it('commits text selection via keyboard Enter and registered commit callback in select-text mode', () => {
    const onTextSelection = vi.fn()
    const registeredCommit: { current: (() => boolean) | null } = { current: null }

    const { container } = render(
      <PdfPageCanvas
        doc={createMockDoc()}
        pageIndex={0}
        scale={1}
        mode="select-text"
        onTextSelection={onTextSelection}
        onRegisterCommitTextSelection={(_page, fn) => {
          registeredCommit.current = fn
        }}
      />,
    )

    const textLayer = container.querySelector('.textLayer') as HTMLElement
    vi.spyOn(textLayer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 800,
      width: 500,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const span = document.createElement('span')
    span.textContent = 'Secret text'
    textLayer.appendChild(span)

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: span,
        intersectsNode: () => true,
        getClientRects: () => [
          { left: 100, top: 160, right: 250, bottom: 200, width: 150, height: 40 },
        ],
      }),
    } as unknown as Selection)

    // Keyboard Enter commits without pointerUp
    fireEvent.keyDown(textLayer, { key: 'Enter' })
    expect(onTextSelection).toHaveBeenCalledTimes(1)
    expect(onTextSelection).toHaveBeenLastCalledWith(0, [
      { x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.25 },
    ])

    // Explicit registered commit hook commits without pointerUp
    expect(registeredCommit.current).not.toBeNull()
    expect(registeredCommit.current?.()).toBe(true)
    expect(onTextSelection).toHaveBeenCalledTimes(2)
  })
})

describe('PdfPageCanvas lazy TextLayer, HiDPI pixel caps, and memoization', () => {
  const originalIO = globalThis.IntersectionObserver
  const originalDpr = window.devicePixelRatio

  beforeEach(() => {
    pdfMocks.textLayerCtor.mockClear()
    pdfMocks.textLayerRender.mockClear()
    pdfMocks.textLayerCancel.mockClear()

    class ImmediateIntersectionObserver {
      private cb: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb
      }
      observe(target: Element) {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        )
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    }
    globalThis.IntersectionObserver =
      ImmediateIntersectionObserver as unknown as typeof IntersectionObserver
  })

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO
    Object.defineProperty(window, 'devicePixelRatio', {
      value: originalDpr,
      configurable: true,
    })
    vi.restoreAllMocks()
  })

  it('skips getTextContent and TextLayer in idle and draw modes, builds once in select-text without repainting canvas, and clears on exit', async () => {
    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const getTextContent = vi.fn().mockResolvedValue({ items: [{ str: 'Hello' }] })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 595 * scale,
          height: 842 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent,
      }),
    } as unknown as PDFDocumentProxy

    const { container, rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />,
    )

    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(getTextContent).not.toHaveBeenCalled()
    expect(pdfMocks.textLayerCtor).not.toHaveBeenCalled()

    // Switching to draw mode still skips TextLayer and does not repaint the canvas
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(getTextContent).not.toHaveBeenCalled()
    expect(pdfMocks.textLayerCtor).not.toHaveBeenCalled()
    expect(pageRender).toHaveBeenCalledTimes(1)

    // Switching to select-text builds TextLayer once without re-invoking page.render
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="select-text" />)
    await waitFor(() => expect(pdfMocks.textLayerCtor).toHaveBeenCalledTimes(1))
    expect(getTextContent).toHaveBeenCalledTimes(1)
    expect(pdfMocks.textLayerRender).toHaveBeenCalledTimes(1)
    expect(pageRender).toHaveBeenCalledTimes(1)

    const textContainer = container.querySelector('.textLayer') as HTMLDivElement
    textContainer.appendChild(document.createElement('span'))
    expect(textContainer.childNodes.length).toBeGreaterThan(0)

    // Leaving select-text cancels and clears TextLayer without repainting the canvas
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />)
    await waitFor(() => expect(pdfMocks.textLayerCancel).toHaveBeenCalledTimes(1))
    expect(textContainer.childNodes.length).toBe(0)
    expect(pageRender).toHaveBeenCalledTimes(1)
  })

  it('does not construct TextLayer when leaving select-text before loadPdfjs resolves', async () => {
    pdfMocks.textLayerCtor.mockClear()
    pdfMocks.textLayerRender.mockClear()

    let resolvePdfjs!: (module: Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>) => void
    const pendingPdfjs = new Promise<Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>>(
      (resolve) => {
        resolvePdfjs = resolve
      },
    )
    const loadSpy = vi.spyOn(pdfjsModule, 'loadPdfjs').mockReturnValue(pendingPdfjs)

    const doc = createMockDoc()
    const { rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="select-text" />,
    )

    await waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1))

    // Exit select-text before loadPdfjs() settles
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />)

    await act(async () => {
      resolvePdfjs({
        TextLayer: class DeferredMockTextLayer {
          constructor(...args: unknown[]) {
            pdfMocks.textLayerCtor(...args)
          }
          render = pdfMocks.textLayerRender
          cancel = pdfMocks.textLayerCancel
        },
      } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)
      await Promise.resolve()
    })

    expect(pdfMocks.textLayerCtor).not.toHaveBeenCalled()
    expect(pdfMocks.textLayerRender).not.toHaveBeenCalled()
  })

  it('passes HiDPI pixel cap options to renderPdfPageToCanvas and keeps A4 at 3x DPR and 2.5x zoom within 2400px', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true })
    const renderSpy = vi.spyOn(pdfjsModule, 'renderPdfPageToCanvas')
    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 595 * scale,
          height: 842 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent: vi.fn().mockResolvedValue({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    const { container } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={2.5} mode="draw" />,
    )

    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))
    expect(renderSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(HTMLCanvasElement),
      expect.objectContaining({ width: 595 * 2.5, height: 842 * 2.5, scale: 2.5 }),
      { maxDpr: 2, maxPixels: 2400, pixelCapAxis: 'both' },
    )

    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    expect(canvas.width).toBeLessThanOrEqual(2400)
    expect(canvas.height).toBeLessThanOrEqual(2400)
    expect(Math.max(canvas.width, canvas.height)).toBe(2400)
    expect(canvas.width * canvas.height * 4).toBeLessThan(17_000_000)
  })

  it('commits a text selection after switching from idle into select-text (lazy build path)', async () => {
    const onTextSelection = vi.fn()
    const doc = createMockDoc()

    const { container, rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" onTextSelection={onTextSelection} />,
    )
    await waitFor(() => expect(doc.getPage).toHaveBeenCalled())

    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="select-text"
        onTextSelection={onTextSelection}
      />,
    )
    await waitFor(() => expect(pdfMocks.textLayerRender).toHaveBeenCalled())

    const textLayer = container.querySelector('.textLayer') as HTMLElement
    vi.spyOn(textLayer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 800,
      width: 500,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const span = document.createElement('span')
    span.textContent = 'Secret text'
    textLayer.appendChild(span)

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: span,
        intersectsNode: () => true,
        getClientRects: () => [
          { left: 100, top: 160, right: 250, bottom: 200, width: 150, height: 40 },
        ],
      }),
    } as unknown as Selection)

    fireEvent.keyDown(textLayer, { key: 'Enter' })
    expect(onTextSelection).toHaveBeenCalledWith(0, [{ x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.25 }])
  })

  it('exports PdfPageCanvas wrapped in React.memo', () => {
    expect((PdfPageCanvas as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    )
  })

  it('calls onCanvasBackgroundClick only for blank scrollport clicks, not page or control clicks', async () => {
    const mockDoc = {
      numPages: 2,
      getPage: vi.fn().mockResolvedValue({
        getViewport: () => ({ width: 500, height: 800, scale: 1 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    vi.spyOn(pdfjsModule, 'loadPdfjs').mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(mockDoc),
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)

    const onCanvasBackgroundClick = vi.fn()
    const onZoomChange = vi.fn()
    const file = new File(['%PDF-1.4'], 'scrollport.pdf', { type: 'application/pdf' })
    file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(8))

    const { container } = render(
      <PdfCanvasViewer
        file={file}
        mode="idle"
        zoom={1}
        onZoomChange={onZoomChange}
        onCanvasBackgroundClick={onCanvasBackgroundClick}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-page-index="0"]')).not.toBeNull()
    })
    const scrollport = container.firstElementChild as HTMLElement
    const page1 = container.querySelector('[data-page-index="0"]') as HTMLElement

    // Blank area of the scrollport itself deselects once.
    fireEvent.click(scrollport)
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(1)
    expect(onCanvasBackgroundClick).toHaveBeenLastCalledWith()

    // Clicking a page calls the page handler with its index and does not double-fire via bubbling.
    fireEvent.click(page1)
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(2)
    expect(onCanvasBackgroundClick).toHaveBeenLastCalledWith(0)

    // Clicking a zoom control inside the scrollport is not a background click.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(2)
    expect(onZoomChange).toHaveBeenCalledTimes(1)
  })

  it('exposes registerScrollToPage to scroll the matching page into view and cleans up on unmount', async () => {
    const mockDoc = {
      numPages: 3,
      getPage: vi.fn().mockResolvedValue({
        getViewport: () => ({ width: 500, height: 800, scale: 1 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    vi.spyOn(pdfjsModule, 'loadPdfjs').mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(mockDoc),
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)

    const registered = { current: null as ((pageIndex: number) => boolean) | null }
    const registerScrollToPage = vi.fn((fn: ((pageIndex: number) => boolean) | null) => {
      registered.current = fn
    })
    const file = new File(['%PDF-1.4'], 'multi.pdf', { type: 'application/pdf' })
    file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(8))

    const { container, unmount } = render(
      <PdfCanvasViewer
        file={file}
        mode="idle"
        registerScrollToPage={registerScrollToPage}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-page-index="2"]')).not.toBeNull()
    })

    const page3 = container.querySelector('[data-page-index="2"]') as HTMLElement
    const scrollIntoView = vi.fn()
    page3.scrollIntoView = scrollIntoView

    expect(registered.current).not.toBeNull()
    expect(registered.current?.(2)).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
      inline: 'nearest',
    })
    expect(registered.current?.(99)).toBe(false)
    expect(registered.current?.(-1)).toBe(false)

    unmount()
    expect(registerScrollToPage).toHaveBeenLastCalledWith(null)
  })

  it('reports the most visible page via optional onActivePageChange when scrolling', async () => {
    const mockDoc = {
      numPages: 3,
      getPage: vi.fn().mockResolvedValue({
        getViewport: () => ({ width: 500, height: 800, scale: 1 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    vi.spyOn(pdfjsModule, 'loadPdfjs').mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(mockDoc),
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)

    const onActivePageChange = vi.fn()
    const file = new File(['%PDF-1.4'], 'multi-scroll.pdf', { type: 'application/pdf' })
    file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(8))

    const { container } = render(
      <PdfCanvasViewer
        file={file}
        mode="idle"
        onActivePageChange={onActivePageChange}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-page-index="2"]')).not.toBeNull()
    })

    const scrollRegion = container.firstElementChild as HTMLElement
    const page0 = container.querySelector('[data-page-index="0"]') as HTMLElement
    const page1 = container.querySelector('[data-page-index="1"]') as HTMLElement
    const page2 = container.querySelector('[data-page-index="2"]') as HTMLElement

    const makeRect = (top: number, height: number): DOMRect =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: 500,
        width: 500,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect

    vi.spyOn(scrollRegion, 'getBoundingClientRect').mockReturnValue(makeRect(0, 600))
    // Simulate scrolled to page 2 (index 2 covers 500px of viewport, page 1 covers 80px)
    vi.spyOn(page0, 'getBoundingClientRect').mockReturnValue(makeRect(-1500, 700))
    vi.spyOn(page1, 'getBoundingClientRect').mockReturnValue(makeRect(-620, 700))
    vi.spyOn(page2, 'getBoundingClientRect').mockReturnValue(makeRect(100, 700))

    fireEvent.scroll(scrollRegion)

    await waitFor(() => {
      expect(onActivePageChange).toHaveBeenLastCalledWith(2)
    })
  })
})

describe('PdfPageCanvas shared bidirectional visibility and offscreen eviction', () => {
  const originalIO = globalThis.IntersectionObserver
  const originalDpr = window.devicePixelRatio

  interface MockObserverRecord {
    callback: IntersectionObserverCallback
    options?: IntersectionObserverInit
    observed: Set<Element>
    unobserve: ReturnType<typeof vi.fn<(target: Element) => void>>
    disconnect: ReturnType<typeof vi.fn<() => void>>
  }

  let observerRecords: MockObserverRecord[] = []

  function installControllableIO() {
    observerRecords = []
    class ControllableIntersectionObserver {
      private record: MockObserverRecord

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        const record: MockObserverRecord = {
          callback,
          options,
          observed: new Set(),
          unobserve: vi.fn((target: Element) => {
            record.observed.delete(target)
          }),
          disconnect: vi.fn(() => {
            record.observed.clear()
          }),
        }
        this.record = record
        observerRecords.push(record)
      }

      observe(target: Element) {
        this.record.observed.add(target)
      }

      unobserve(target: Element) {
        this.record.unobserve(target)
      }

      disconnect() {
        this.record.disconnect()
      }

      takeRecords() {
        return []
      }
    }

    globalThis.IntersectionObserver =
      ControllableIntersectionObserver as unknown as typeof IntersectionObserver

    const trigger = (updates: Array<[Element, boolean]>) => {
      act(() => {
        for (const record of observerRecords) {
          const matching = updates
            .filter(([target]) => record.observed.has(target))
            .map(
              ([target, isIntersecting]) =>
                ({ target, isIntersecting }) as IntersectionObserverEntry,
            )
          if (matching.length > 0) {
            record.callback(matching, {} as IntersectionObserver)
          }
        }
      })
    }

    return { trigger }
  }

  beforeEach(() => {
    pdfMocks.textLayerCtor.mockClear()
    pdfMocks.textLayerRender.mockClear()
    pdfMocks.textLayerCancel.mockClear()
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })
  })

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO
    Object.defineProperty(window, 'devicePixelRatio', {
      value: originalDpr,
      configurable: true,
    })
    vi.restoreAllMocks()
  })

  it('evicts canvas backing store, cancels active work without logging cancellation errors, and clears textLayer when scrolled offscreen', async () => {
    const { trigger } = installControllableIO()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    let rejectRender!: (err: unknown) => void
    const renderCancel = vi.fn(() => {
      rejectRender({ name: 'RenderingCancelledException' })
    })
    const pageRender = vi.fn(
      () =>
        ({
          promise: new Promise<void>((_resolve, reject) => {
            rejectRender = reject
          }),
          cancel: renderCancel,
        }) as unknown,
    )
    const getTextContent = vi.fn().mockResolvedValue({ items: [{ str: 'Secret' }] })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 595 * scale,
          height: 842 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent,
      }),
    } as unknown as PDFDocumentProxy

    const { container } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="select-text" />,
    )

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    const textLayer = container.querySelector('.textLayer') as HTMLDivElement

    // Initially offscreen: canvas backing store is 0x0 and no PDF.js calls made
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(doc.getPage).not.toHaveBeenCalled()

    // Scroll into view
    trigger([[root, true]])
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(pdfMocks.textLayerRender).toHaveBeenCalledTimes(1))
    expect(canvas.width).toBeGreaterThan(0)
    expect(canvas.height).toBeGreaterThan(0)

    textLayer.appendChild(document.createElement('span'))
    expect(textLayer.childNodes.length).toBe(1)

    // Scroll offscreen while render task is still active
    trigger([[root, false]])

    await waitFor(() => expect(renderCancel).toHaveBeenCalledTimes(1))
    expect(pdfMocks.textLayerCancel).toHaveBeenCalledTimes(1)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(textLayer.childNodes.length).toBe(0)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('cancels cleanly when scrolling offscreen before doc.getPage resolves', async () => {
    const { trigger } = installControllableIO()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))

    let resolveGetPage!: (page: unknown) => void
    const doc = {
      getPage: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveGetPage = resolve
          }),
      ),
    } as unknown as PDFDocumentProxy

    const { container } = render(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />)
    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    const canvas = container.querySelector('canvas') as HTMLCanvasElement

    trigger([[root, true]])
    await waitFor(() => expect(doc.getPage).toHaveBeenCalledTimes(1))

    // Scroll offscreen before getPage resolves
    trigger([[root, false]])

    resolveGetPage({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 500 * scale,
        height: 700 * scale,
        scale,
      }),
      render: pageRender,
      getTextContent: vi.fn().mockResolvedValue({ items: [] }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(pageRender).not.toHaveBeenCalled()
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('invokes doc.getPage, page.render, and getTextContent only for intersecting pages on scale or mode change', async () => {
    const { trigger } = installControllableIO()
    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const getTextContent = vi.fn().mockResolvedValue({ items: [{ str: 'Line' }] })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 595 * scale,
          height: 842 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent,
      }),
    } as unknown as PDFDocumentProxy

    const { container, rerender } = render(
      <>
        <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />
        <PdfPageCanvas doc={doc} pageIndex={1} scale={1} mode="idle" />
      </>,
    )

    const root0 = container.querySelector('[data-page-index="0"]') as HTMLElement
    const root1 = container.querySelector('[data-page-index="1"]') as HTMLElement

    // Both pages become visible initially
    trigger([
      [root0, true],
      [root1, true],
    ])
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(2))

    // Page 1 scrolls offscreen; only page 0 remains visible
    trigger([[root1, false]])
    const canvas1 = root1.querySelector('canvas') as HTMLCanvasElement
    expect(canvas1.width).toBe(0)
    expect(canvas1.height).toBe(0)

    ;(doc.getPage as ReturnType<typeof vi.fn>).mockClear()
    pageRender.mockClear()
    getTextContent.mockClear()

    // Switch to select-text and zoom to 1.5x
    rerender(
      <>
        <PdfPageCanvas doc={doc} pageIndex={0} scale={1.5} mode="select-text" />
        <PdfPageCanvas doc={doc} pageIndex={1} scale={1.5} mode="select-text" />
      </>,
    )

    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(getTextContent).toHaveBeenCalledTimes(1))
    expect(doc.getPage).toHaveBeenCalledTimes(2)
    expect(doc.getPage).toHaveBeenNthCalledWith(1, 1)
    expect(doc.getPage).toHaveBeenNthCalledWith(2, 1)
  })

  it('re-renders canvas and TextLayer on re-entry while preserving scaled container dimensions across offscreen zoom', async () => {
    const { trigger } = installControllableIO()
    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const getTextContent = vi.fn().mockResolvedValue({ items: [{ str: 'Hello' }] })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent,
      }),
    } as unknown as PDFDocumentProxy

    const { container, rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="select-text" />,
    )

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    const canvas = root.querySelector('canvas') as HTMLCanvasElement

    // Intersect and learn actual US Letter baseSize (612 x 792)
    trigger([[root, true]])
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(pdfMocks.textLayerRender).toHaveBeenCalledTimes(1))
    expect(root.style.width).toBe('612px')
    expect(root.style.aspectRatio).toBe('612 / 792')

    // Scroll offscreen
    trigger([[root, false]])
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)

    // Zoom to 1.5x while offscreen: container dimensions must scale immediately without rendering
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1.5} mode="select-text" />)
    expect(root.style.width).toBe(`${612 * 1.5}px`)
    expect(root.style.aspectRatio).toBe(`${612 * 1.5} / ${792 * 1.5}`)
    expect(pageRender).toHaveBeenCalledTimes(1)

    // Scroll back into view: re-renders canvas and TextLayer at 1.5x
    trigger([[root, true]])
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(pdfMocks.textLayerRender).toHaveBeenCalledTimes(2))
    expect(canvas.width).toBeGreaterThan(0)
    expect(canvas.height).toBeGreaterThan(0)
    expect(root.style.width).toBe(`${612 * 1.5}px`)
  })

  it('shares a single IntersectionObserver across multiple pages and disconnects only after all unmount', () => {
    installControllableIO()
    const doc = createMockDoc()

    const { rerender, unmount } = render(
      <>
        <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />
        <PdfPageCanvas doc={doc} pageIndex={1} scale={1} mode="idle" />
        <PdfPageCanvas doc={doc} pageIndex={2} scale={1} mode="idle" />
      </>,
    )

    expect(observerRecords).toHaveLength(1)
    expect(observerRecords[0].options).toEqual({ rootMargin: '800px 0px 800px 0px' })
    expect(observerRecords[0].observed.size).toBe(3)
    expect(observerRecords[0].disconnect).not.toHaveBeenCalled()

    // Unmount one page: observer stays connected with 2 remaining targets
    rerender(
      <>
        <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="idle" />
        <PdfPageCanvas doc={doc} pageIndex={1} scale={1} mode="idle" />
      </>,
    )
    expect(observerRecords[0].unobserve).toHaveBeenCalledTimes(1)
    expect(observerRecords[0].observed.size).toBe(2)
    expect(observerRecords[0].disconnect).not.toHaveBeenCalled()

    // Unmount remaining pages: observer disconnects
    unmount()
    expect(observerRecords[0].unobserve).toHaveBeenCalledTimes(3)
    expect(observerRecords[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('50-page harness: bounds zoom work and retained canvas bytes to the 4 visible pages in select-text mode', async () => {
    const { trigger } = installControllableIO()
    const totalPages = 50
    const visiblePages = 4

    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const getTextContent = vi.fn().mockResolvedValue({ items: [{ str: 'Sample' }] })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 595 * scale,
          height: 842 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent,
      }),
    } as unknown as PDFDocumentProxy

    const renderPages = (scale: number) => (
      <>
        {Array.from({ length: totalPages }, (_, index) => (
          <PdfPageCanvas
            key={index}
            doc={doc}
            pageIndex={index}
            scale={scale}
            mode="select-text"
          />
        ))}
      </>
    )

    const { container, rerender } = render(renderPages(1))
    const roots = Array.from(container.querySelectorAll('[data-page-index]')) as HTMLElement[]
    expect(roots).toHaveLength(totalPages)

    // 1. Intersect all 50 pages (simulates user scrolling through the entire 50-page document)
    trigger(roots.map((root) => [root, true]))
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(totalPages))
    await waitFor(() => expect(getTextContent).toHaveBeenCalledTimes(totalPages))

    // 2. Leave only 4 pages visible (indices 0..3) and move the other 46 offscreen
    trigger(roots.slice(visiblePages).map((root) => [root, false]))

    // 3. Reset call counters and change scale in select-text mode
    ;(doc.getPage as ReturnType<typeof vi.fn>).mockClear()
    pageRender.mockClear()
    getTextContent.mockClear()

    rerender(renderPages(1.5))
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(visiblePages))
    await waitFor(() => expect(getTextContent).toHaveBeenCalledTimes(visiblePages))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const canvases = Array.from(container.querySelectorAll('canvas')) as HTMLCanvasElement[]
    const totalCanvasBytes = canvases.reduce(
      (sum, canvas) => sum + canvas.width * canvas.height * 4,
      0,
    )
    const offscreenCanvasBytes = canvases
      .slice(visiblePages)
      .reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)
    const singleVisibleCanvasBytes = canvases[0].width * canvases[0].height * 4

    expect(observerRecords).toHaveLength(1)
    expect(doc.getPage).toHaveBeenCalledTimes(visiblePages * 2)
    expect(pageRender).toHaveBeenCalledTimes(visiblePages)
    expect(getTextContent).toHaveBeenCalledTimes(visiblePages)
    expect(offscreenCanvasBytes).toBe(0)
    expect(singleVisibleCanvasBytes).toBeGreaterThan(0)
    expect(totalCanvasBytes).toBe(singleVisibleCanvasBytes * visiblePages)
  })

  it('renders InlinePdfUnlockCard for encrypted PDFs when onFileUnlocked is provided and keeps plain error for non-encrypted failures', async () => {
    const passwordErr = new Error('Need password')
    passwordErr.name = 'PasswordException'
    const corruptErr = new Error('Invalid PDF structure')

    const { getDocument } = await import('pdfjs-dist')
    const getDocumentMock = getDocument as unknown as ReturnType<typeof vi.fn>
    getDocumentMock
      .mockImplementationOnce(() => ({ promise: Promise.reject(passwordErr), destroy: vi.fn() }))
      .mockImplementationOnce(() => ({ promise: Promise.reject(corruptErr), destroy: vi.fn() }))

    const lockedFile = new File(['locked'], 'locked.pdf', { type: 'application/pdf' })
    const corruptFile = new File(['corrupt'], 'corrupt.pdf', { type: 'application/pdf' })

    const { rerender } = render(
      <PdfCanvasViewer
        file={lockedFile}
        mode="draw"
        onFileUnlocked={vi.fn()}
        onChooseAnotherFile={vi.fn()}
        unlockRoute="/redact"
        unlockActionVerb="redacting"
      />,
    )

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(
      screen.getByText('Enter the password to unlock and continue redacting in place.'),
    ).toBeInTheDocument()

    rerender(
      <PdfCanvasViewer
        file={corruptFile}
        mode="draw"
        onFileUnlocked={vi.fn()}
        onChooseAnotherFile={vi.fn()}
        unlockRoute="/redact"
        unlockActionVerb="redacting"
      />,
    )

    expect(await screen.findByText('Invalid PDF structure')).toBeInTheDocument()
    expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
  })
})

describe('PdfCanvasViewer container-fit scaling and per-page render states', () => {
  const originalIO = globalThis.IntersectionObserver
  const originalRO = globalThis.ResizeObserver

  function installControllableIO() {
    const callbacks = new Map<Element, (isIntersecting: boolean) => void>()
    class ControllableIO {
      private cb: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb
      }
      observe(target: Element) {
        callbacks.set(target, (isIntersecting) => {
          this.cb(
            [{ target, isIntersecting } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
        })
      }
      unobserve(target: Element) {
        callbacks.delete(target)
      }
      disconnect() {
        callbacks.clear()
      }
      takeRecords() {
        return []
      }
    }
    globalThis.IntersectionObserver = ControllableIO as unknown as typeof IntersectionObserver
    return {
      trigger: (target: Element, isIntersecting: boolean) => {
        act(() => {
          callbacks.get(target)?.(isIntersecting)
        })
      },
    }
  }

  function installControllableRO() {
    const observers: Array<{
      callback: ResizeObserverCallback
      targets: Set<Element>
    }> = []

    class ControllableRO {
      private entry: { callback: ResizeObserverCallback; targets: Set<Element> }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set() }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.targets.add(target)
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target)
      }
      disconnect() {
        this.entry.targets.clear()
      }
    }

    globalThis.ResizeObserver = ControllableRO as unknown as typeof ResizeObserver
    return {
      resize: (width: number, height = 600) => {
        act(() => {
          for (const entry of observers) {
            const list = Array.from(entry.targets).map(
              (target) =>
                ({
                  target,
                  contentRect: { width, height } as DOMRectReadOnly,
                }) as ResizeObserverEntry,
            )
            if (list.length > 0) {
              entry.callback(list, {} as ResizeObserver)
            }
          }
        })
      },
    }
  }

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO
    globalThis.ResizeObserver = originalRO
    vi.restoreAllMocks()
  })

  it('fits pages to a narrow preview container at 100% zoom, preserves 1:1 on wide containers, and exposes Fit button when zoomed', async () => {
    const { trigger } = installControllableIO()
    const { resize } = installControllableRO()
    const renderSpy = vi.spyOn(pdfjsModule, 'renderPdfPageToCanvas')

    const mockDoc = {
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    vi.spyOn(pdfjsModule, 'loadPdfjs').mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(mockDoc),
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)

    const file = new File(['%PDF-1.4'], 'letter.pdf', { type: 'application/pdf' })
    file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(8))
    const onZoomChange = vi.fn()

    const { container, rerender } = render(
      <PdfCanvasViewer file={file} mode="draw" zoom={1} onZoomChange={onZoomChange} />,
    )

    // Measure narrow mobile container width (336px)
    resize(336)

    await waitFor(() => {
      expect(container.querySelector('[data-page-index="0"]')).not.toBeNull()
    })

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    trigger(root, true)

    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))
    expect(parseFloat(root.style.width)).toBeCloseTo(336, 1)
    expect(renderSpy.mock.calls[0][2].width).toBeCloseTo(336, 1)
    expect(screen.queryByRole('button', { name: /reset zoom to fit/i })).toBeNull()

    // Wide desktop container (> 612pt) preserves 1:1 scaling at zoom 1
    resize(800)
    await waitFor(() => expect(root.style.width).toBe('612px'))

    // Zoomed state exposes Fit button and resets zoom to 1 when clicked
    rerender(<PdfCanvasViewer file={file} mode="draw" zoom={1.5} onZoomChange={onZoomChange} />)
    const fitButton = screen.getByRole('button', { name: /reset zoom to fit/i })
    expect(fitButton).toHaveTextContent('Fit')
    fireEvent.click(fitButton)
    expect(onZoomChange).toHaveBeenCalledWith(1)
  })

  it('falls back to baseFitScale = 1 when ResizeObserver is unavailable or width is 0', async () => {
    const { trigger } = installControllableIO()
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver

    const mockDoc = {
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    vi.spyOn(pdfjsModule, 'loadPdfjs').mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(mockDoc),
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Awaited<ReturnType<typeof pdfjsModule.loadPdfjs>>)

    const file = new File(['%PDF-1.4'], 'letter.pdf', { type: 'application/pdf' })
    file.arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(8))

    const { container } = render(<PdfCanvasViewer file={file} mode="draw" zoom={1} />)
    await waitFor(() => {
      expect(container.querySelector('[data-page-index="0"]')).not.toBeNull()
    })

    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    trigger(root, true)
    await waitFor(() => expect(root.style.width).toBe('612px'))
  })

  it('shows Rendering page… overlay during initial and post-eviction renders and hides it once painted', async () => {
    const { trigger } = installControllableIO()
    const pendingResolvers: Array<() => void> = []
    const pageRender = vi.fn(
      () =>
        ({
          promise: new Promise<void>((resolve) => {
            pendingResolvers.push(resolve)
          }),
          cancel: vi.fn(),
        }) as unknown,
    )
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    const { container } = render(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />)
    const root = container.querySelector('[data-page-index="0"]') as HTMLElement

    // Offscreen: no loading overlay
    expect(screen.queryByText('Rendering page…')).toBeNull()

    // First visibility: shows loading overlay until render resolves
    trigger(root, true)
    expect(screen.getByText('Rendering page…')).toBeInTheDocument()
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))

    await act(async () => {
      pendingResolvers.shift()?.()
    })
    await waitFor(() => expect(screen.queryByText('Rendering page…')).toBeNull())

    // Scroll offscreen (evicts canvas), then scroll back into view
    trigger(root, false)
    expect(screen.queryByText('Rendering page…')).toBeNull()

    trigger(root, true)
    expect(screen.getByText('Rendering page…')).toBeInTheDocument()
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(2))

    await act(async () => {
      pendingResolvers.shift()?.()
    })
    await waitFor(() => expect(screen.queryByText('Rendering page…')).toBeNull())
  })

  it('keeps painted frame visible without showing Rendering page… during zoom updates', async () => {
    const { trigger } = installControllableIO()
    let resolveSecondRender!: () => void
    let callCount = 0
    const pageRender = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return { promise: Promise.resolve(), cancel: vi.fn() }
      }
      return {
        promise: new Promise<void>((resolve) => {
          resolveSecondRender = resolve
        }),
        cancel: vi.fn(),
      }
    })
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    const { container, rerender } = render(
      <PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />,
    )
    const root = container.querySelector('[data-page-index="0"]') as HTMLElement

    trigger(root, true)
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText('Rendering page…')).toBeNull())

    // Zoom while already painted: loading overlay must stay hidden while re-rendering
    rerender(<PdfPageCanvas doc={doc} pageIndex={0} scale={1.5} mode="draw" />)
    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Rendering page…')).toBeNull()

    await act(async () => {
      resolveSecondRender()
    })
    expect(screen.queryByText('Rendering page…')).toBeNull()
  })

  it('shows an inline error overlay with Retry above pdf-draw-layer on failure and recovers on Retry, while ignoring cancelled renders', async () => {
    const { trigger } = installControllableIO()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const pageRender = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const getPage = vi
      .fn()
      .mockRejectedValueOnce(new Error('Corrupt page stream'))
      .mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
          scale,
        }),
        render: pageRender,
        getTextContent: () => Promise.resolve({ items: [] }),
      })

    const doc = { getPage } as unknown as PDFDocumentProxy

    const { container } = render(<PdfPageCanvas doc={doc} pageIndex={0} scale={1} mode="draw" />)
    const root = container.querySelector('[data-page-index="0"]') as HTMLElement

    trigger(root, true)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not render page 1.')
    expect(alert).toHaveClass('z-40')
    expect(screen.getByTestId('pdf-draw-layer-0')).toHaveClass('z-10')
    expect(errorSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(pageRender).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

describe('PdfPageCanvas ref-driven draft gesture overlay', () => {
  const originalRaf = globalThis.requestAnimationFrame
  const originalCaf = globalThis.cancelAnimationFrame

  function mockPageRect(container: HTMLElement, width = 500, height = 800) {
    const root = container.querySelector('[data-page-index="0"]') as HTMLElement
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const drawLayer = screen.getByTestId('pdf-draw-layer-0')
    drawLayer.setPointerCapture = vi.fn()
    return { root, drawLayer }
  }

  function installControllableRaf() {
    let nextId = 1
    const callbacks = new Map<number, FrameRequestCallback>()
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    })
    const cafSpy = vi.fn((id: number) => {
      callbacks.delete(id)
    })
    globalThis.requestAnimationFrame = rafSpy
    globalThis.cancelAnimationFrame = cafSpy
    const flushNextFrame = () => {
      const entries = Array.from(callbacks.entries())
      callbacks.clear()
      for (const [, cb] of entries) {
        cb(performance.now())
      }
    }
    return { rafSpy, cafSpy, callbacks, flushNextFrame }
  }

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCaf
    vi.restoreAllMocks()
  })

  it.each(['draw', 'line', 'ink'] as const)(
    'triggers zero renderPageOverlay calls across 200 pointermove events in %s mode and coalesces DOM preview updates via rAF',
    (mode) => {
      const { rafSpy, flushNextFrame } = installControllableRaf()
      const renderPageOverlay = vi.fn(() => <div data-testid="committed-overlay" />)
      const onDrawBox = vi.fn()
      const onDrawLine = vi.fn()
      const onDrawInk = vi.fn()

      const { container } = render(
        <PdfPageCanvas
          doc={createMockDoc()}
          pageIndex={0}
          scale={1}
          mode={mode}
          renderPageOverlay={renderPageOverlay}
          onDrawBox={onDrawBox}
          onDrawLine={onDrawLine}
          onDrawInk={onDrawInk}
        />,
      )

      const { drawLayer } = mockPageRect(container)
      renderPageOverlay.mockClear()

      fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 1 })
      for (let i = 1; i <= 200; i += 1) {
        fireEvent.pointerMove(drawLayer, {
          clientX: 50 + i * 2,
          clientY: 80 + i * 3,
          pointerId: 1,
        })
      }

      // Zero React re-renders of renderPageOverlay during 200 pointermove events
      expect(renderPageOverlay).toHaveBeenCalledTimes(0)
      // All 201 updates (down + 200 moves) coalesced into a single queued rAF
      expect(rafSpy).toHaveBeenCalledTimes(1)

      // Flush the queued frame and verify imperative DOM preview geometry
      flushNextFrame()
      const draftBox = screen.getByTestId('pdf-draft-box-0')
      const draftSvg = screen.getByTestId('pdf-draft-svg-0')

      if (mode === 'draw') {
        expect(draftBox.style.display).toBe('block')
        expect(draftBox.style.left).toBe('10%')
        expect(draftBox.style.top).toBe('10%')
        expect(draftBox.style.width).toBe('80%')
        expect(draftBox.style.height).toBe('75%')
        expect(draftSvg.style.display).toBe('none')
      } else if (mode === 'line') {
        expect(draftBox.style.display).toBe('none')
        expect(draftSvg.style.display).toBe('block')
        const lineEl = draftSvg.querySelector('line') as SVGLineElement
        expect(lineEl.getAttribute('x1')).toBe('10')
        expect(lineEl.getAttribute('y1')).toBe('10')
        expect(lineEl.getAttribute('x2')).toBe('90')
        expect(lineEl.getAttribute('y2')).toBe('85')
      } else {
        expect(draftBox.style.display).toBe('none')
        expect(draftSvg.style.display).toBe('block')
        const polylineEl = draftSvg.querySelector('polyline') as SVGPolylineElement
        const pointsAttr = polylineEl.getAttribute('points') ?? ''
        expect(pointsAttr.startsWith('10,10 ')).toBe(true)
        expect(pointsAttr.endsWith(' 90,85')).toBe(true)
        expect(pointsAttr.split(' ')).toHaveLength(201)
      }

      // Pointer release hides previews synchronously and commits once without re-rendering overlay
      fireEvent.pointerUp(drawLayer, { clientX: 450, clientY: 680, pointerId: 1 })
      expect(renderPageOverlay).toHaveBeenCalledTimes(0)
      expect(draftBox.style.display).toBe('none')
      expect(draftSvg.style.display).toBe('none')

      if (mode === 'draw') {
        expect(onDrawBox).toHaveBeenCalledTimes(1)
        expect(onDrawBox).toHaveBeenCalledWith(0, { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.85 })
      } else if (mode === 'line') {
        expect(onDrawLine).toHaveBeenCalledTimes(1)
        expect(onDrawLine).toHaveBeenCalledWith(0, { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.85 })
      } else {
        expect(onDrawInk).toHaveBeenCalledTimes(1)
        const committed = onDrawInk.mock.calls[0][1] as [number, number][]
        expect(committed).toHaveLength(201)
        expect(committed[0]).toEqual([0.1, 0.1])
        expect(committed[committed.length - 1]).toEqual([0.9, 0.85])
      }
    },
  )

  it('accumulates a 500-point ink stroke in place with linear-time updates and appends a distinct release point', () => {
    const { flushNextFrame } = installControllableRaf()
    const renderPageOverlay = vi.fn(() => <div />)
    const onDrawInk = vi.fn()

    const { container } = render(
      <PdfPageCanvas
        doc={createMockDoc()}
        pageIndex={0}
        scale={1}
        mode="ink"
        renderPageOverlay={renderPageOverlay}
        onDrawInk={onDrawInk}
      />,
    )

    const { drawLayer } = mockPageRect(container, 1000, 1000)
    renderPageOverlay.mockClear()

    // 500 moves stepping by 4px along a zig-zag path (distance 0.004 >= 0.003 threshold)
    const start = performance.now()
    fireEvent.pointerDown(drawLayer, { clientX: 10, clientY: 10, pointerId: 1 })
    for (let i = 1; i <= 500; i += 1) {
      const col = i % 200
      const row = Math.floor(i / 200)
      fireEvent.pointerMove(drawLayer, {
        clientX: 10 + col * 4,
        clientY: 10 + row * 20 + (i % 2 === 0 ? 4 : 0),
        pointerId: 1,
      })
    }
    flushNextFrame()
    // Release at a distinct final coordinate
    fireEvent.pointerUp(drawLayer, { clientX: 990, clientY: 990, pointerId: 1 })
    const elapsedMs = performance.now() - start

    expect(renderPageOverlay).toHaveBeenCalledTimes(0)
    expect(elapsedMs).toBeLessThan(2000)
    expect(onDrawInk).toHaveBeenCalledTimes(1)
    const stroke = onDrawInk.mock.calls[0][1] as [number, number][]
    expect(stroke).toHaveLength(502)
    expect(stroke[0]).toEqual([0.01, 0.01])
    expect(stroke[stroke.length - 1]).toEqual([0.99, 0.99])

    // Single tap in ink mode (< 2 distinct points) does not commit
    onDrawInk.mockClear()
    fireEvent.pointerDown(drawLayer, { clientX: 100, clientY: 100, pointerId: 2 })
    fireEvent.pointerUp(drawLayer, { clientX: 100, clientY: 100, pointerId: 2 })
    expect(onDrawInk).not.toHaveBeenCalled()
  })

  it('cancels pending rAF, hides preview elements, and discards uncommitted points on pointercancel, mode change, and unmount', () => {
    const { rafSpy, cafSpy, callbacks, flushNextFrame } = installControllableRaf()
    const onDrawBox = vi.fn()
    const onDrawInk = vi.fn()
    const doc = createMockDoc()

    const { container, rerender, unmount } = render(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="draw"
        onDrawBox={onDrawBox}
        onDrawInk={onDrawInk}
      />,
    )

    const { drawLayer } = mockPageRect(container)
    const draftBox = screen.getByTestId('pdf-draft-box-0')
    const draftSvg = screen.getByTestId('pdf-draft-svg-0')

    // 1. pointercancel cancels queued rAF and hides active preview
    fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 1 })
    fireEvent.pointerMove(drawLayer, { clientX: 200, clientY: 240, pointerId: 1 })
    flushNextFrame()
    expect(draftBox.style.display).toBe('block')

    fireEvent.pointerMove(drawLayer, { clientX: 250, clientY: 320, pointerId: 1 })
    expect(callbacks.size).toBe(1)
    fireEvent.pointerCancel(drawLayer, { pointerId: 1 })
    expect(cafSpy).toHaveBeenCalledTimes(1)
    expect(callbacks.size).toBe(0)
    expect(draftBox.style.display).toBe('none')

    // Subsequent pointerUp after cancel must not commit
    fireEvent.pointerUp(drawLayer, { clientX: 250, clientY: 320, pointerId: 1 })
    expect(onDrawBox).not.toHaveBeenCalled()

    // 2. Switching mode mid-stroke cancels queued rAF, hides preview, and discards ink points
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="ink"
        onDrawBox={onDrawBox}
        onDrawInk={onDrawInk}
      />,
    )
    fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 2 })
    fireEvent.pointerMove(drawLayer, { clientX: 150, clientY: 200, pointerId: 2 })
    flushNextFrame()
    expect(draftSvg.style.display).toBe('block')
    fireEvent.pointerMove(drawLayer, { clientX: 250, clientY: 300, pointerId: 2 })
    expect(callbacks.size).toBe(1)

    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="idle"
        onDrawBox={onDrawBox}
        onDrawInk={onDrawInk}
      />,
    )
    expect(callbacks.size).toBe(0)
    expect(draftSvg.style.display).toBe('none')
    fireEvent.pointerUp(drawLayer, { clientX: 250, clientY: 300, pointerId: 2 })
    expect(onDrawInk).not.toHaveBeenCalled()

    // 3. Unmounting mid-stroke cancels any queued rAF
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="draw"
        onDrawBox={onDrawBox}
        onDrawInk={onDrawInk}
      />,
    )
    const rafBefore = rafSpy.mock.calls.length
    fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 3 })
    expect(rafSpy.mock.calls.length).toBe(rafBefore + 1)
    expect(callbacks.size).toBe(1)

    unmount()
    expect(callbacks.size).toBe(0)
  })

  it('preserves exact normalized coordinates for line taps, point clicks, and missing rAF fallback', () => {
    const onDrawLine = vi.fn()
    const onPointClick = vi.fn()
    const onDrawBox = vi.fn()
    const doc = createMockDoc()

    // Simulate non-browser test environment without requestAnimationFrame
    globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = undefined as unknown as typeof cancelAnimationFrame

    const { container, rerender } = render(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="line"
        onDrawLine={onDrawLine}
        onPointClick={onPointClick}
        onDrawBox={onDrawBox}
      />,
    )

    const { drawLayer } = mockPageRect(container)

    // Single-click tap in line mode uses 0.14 horizontal fallback
    fireEvent.pointerDown(drawLayer, { clientX: 100, clientY: 200, pointerId: 1 })
    fireEvent.pointerUp(drawLayer, { clientX: 100, clientY: 200, pointerId: 1 })
    expect(onDrawLine).toHaveBeenCalledTimes(1)
    expect(onDrawLine).toHaveBeenCalledWith(0, {
      x0: 0.2,
      y0: 0.25,
      x1: 0.34,
      y1: 0.25,
    })

    // Point mode emits exact normalized point without pointer capture
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="point"
        onDrawLine={onDrawLine}
        onPointClick={onPointClick}
        onDrawBox={onDrawBox}
      />,
    )
    ;(drawLayer.setPointerCapture as ReturnType<typeof vi.fn>).mockClear()
    fireEvent.pointerDown(drawLayer, { clientX: 150, clientY: 320, pointerId: 2 })
    expect(onPointClick).toHaveBeenCalledTimes(1)
    expect(onPointClick).toHaveBeenCalledWith(0, { x: 0.3, y: 0.4 })
    expect(drawLayer.setPointerCapture).not.toHaveBeenCalled()

    // Synchronous preview fallback in draw mode when requestAnimationFrame is unavailable
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="draw"
        onDrawLine={onDrawLine}
        onPointClick={onPointClick}
        onDrawBox={onDrawBox}
      />,
    )
    fireEvent.pointerDown(drawLayer, { clientX: 50, clientY: 80, pointerId: 3 })
    fireEvent.pointerMove(drawLayer, { clientX: 250, clientY: 400, pointerId: 3 })
    const draftBox = screen.getByTestId('pdf-draft-box-0')
    expect(draftBox.style.display).toBe('block')
    expect(draftBox.style.width).toBe('40%')
    expect(draftBox.style.height).toBe('40%')
    fireEvent.pointerUp(drawLayer, { clientX: 250, clientY: 400, pointerId: 3 })
    expect(draftBox.style.display).toBe('none')
    expect(onDrawBox).toHaveBeenCalledWith(0, { x0: 0.1, y0: 0.1, x1: 0.5, y1: 0.5 })
  })

  it('invokes optional onCanvasBackgroundClick on empty page clicks in idle/select-text modes but not on draw clicks', async () => {
    const onCanvasBackgroundClick = vi.fn()
    const doc = {
      getPage: vi.fn().mockResolvedValue({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
          scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
    } as unknown as PDFDocumentProxy

    const { container, rerender } = render(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="idle"
        onCanvasBackgroundClick={onCanvasBackgroundClick}
      />,
    )
    const pageRoot = container.querySelector('[data-page-index="0"]') as HTMLElement
    fireEvent.click(pageRoot)
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(1)
    expect(onCanvasBackgroundClick).toHaveBeenCalledWith(0)

    // In draw mode, clicking the page draws a shape and must not fire background deselect.
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="draw"
        onCanvasBackgroundClick={onCanvasBackgroundClick}
      />,
    )
    fireEvent.click(pageRoot)
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(1)

    // In select-text mode with no selection, clicking empty page space fires background deselect.
    rerender(
      <PdfPageCanvas
        doc={doc}
        pageIndex={0}
        scale={1}
        mode="select-text"
        onCanvasBackgroundClick={onCanvasBackgroundClick}
      />,
    )
    fireEvent.click(pageRoot)
    expect(onCanvasBackgroundClick).toHaveBeenCalledTimes(2)
  })
})


