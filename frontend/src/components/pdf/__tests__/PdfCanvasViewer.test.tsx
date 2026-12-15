import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const pdfMocks = vi.hoisted(() => ({
  textLayerCtor: vi.fn(),
  textLayerRender: vi.fn().mockResolvedValue(undefined),
  textLayerCancel: vi.fn(),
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
})
