import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
  TextLayer: vi.fn().mockImplementation(() => ({
    render: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn(),
  })),
}))

import { PdfPageCanvas } from '../PdfCanvasViewer'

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
