import { useRef } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist'

const pdfjsMocks = vi.hoisted(() => {
  const renderPdfPageToCanvas = vi.fn()
  return { renderPdfPageToCanvas }
})

vi.mock('@/lib/pdfjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pdfjs')>()
  return {
    ...actual,
    renderPdfPageToCanvas: pdfjsMocks.renderPdfPageToCanvas,
  }
})

import { usePdfPageCanvas, useViewportVisibility } from '../usePdfPageCanvas'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakePageConfig {
  width?: number
  height?: number
  rotate?: number
}

function makeFakePage(config: FakePageConfig = {}): {
  page: PDFPageProxy
  getViewport: ReturnType<typeof vi.fn>
} {
  const { width = 200, height = 400, rotate = 0 } = config
  const getViewport = vi.fn(({ scale, rotation }: { scale: number; rotation?: number }) => {
    const effectiveAngle = rotation ?? rotate
    const swapped = effectiveAngle === 90 || effectiveAngle === 270
    const baseW = swapped ? height : width
    const baseH = swapped ? width : height
    return {
      width: baseW * scale,
      height: baseH * scale,
      scale,
      rotation: effectiveAngle,
    } as unknown as PageViewport
  })
  const page = {
    rotate,
    getViewport,
  } as unknown as PDFPageProxy
  return { page, getViewport }
}

function makeFakeDoc(numPages: number, page: PDFPageProxy): {
  doc: PDFDocumentProxy
  getPage: ReturnType<typeof vi.fn>
} {
  const getPage = vi.fn(async () => page)
  const doc = {
    numPages,
    getPage,
  } as unknown as PDFDocumentProxy
  return { doc, getPage }
}

function setClientSize(el: HTMLElement, width: number, height: number) {
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: height, configurable: true })
}

function VisibilityHarness({
  eager,
  rootMargin,
}: {
  eager?: boolean
  rootMargin?: string
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const visible = useViewportVisibility(frameRef, { eager, rootMargin })
  return (
    <div ref={frameRef} data-testid="frame" data-visible={String(visible)}>
      {visible ? 'visible' : 'hidden'}
    </div>
  )
}

function CanvasHarness({
  doc,
  page = 1,
  pageCount,
  rotation,
  enabled,
}: {
  doc: PDFDocumentProxy | null
  page?: number
  pageCount?: number
  rotation?: number
  enabled?: boolean
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const { renderError, rendered } = usePdfPageCanvas({
    frameRef,
    canvasRef,
    doc,
    page,
    pageCount,
    rotation,
    enabled,
  })
  return (
    <div
      ref={frameRef}
      data-testid="frame"
      data-rendered={String(rendered)}
      data-error={String(renderError)}
    >
      <canvas ref={canvasRef} data-testid="canvas" />
    </div>
  )
}

describe('useViewportVisibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('stays hidden until IntersectionObserver reports intersection, then disconnects', () => {
    let observerCallback: IntersectionObserverCallback | null = null
    let observedOptions: IntersectionObserverInit | undefined
    const observe = vi.fn()
    const disconnect = vi.fn()

    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          observerCallback = callback
          observedOptions = options
        }
        observe = observe
        disconnect = disconnect
      },
    )

    const { getByTestId, unmount } = render(
      <VisibilityHarness rootMargin="600px 0px 600px 0px" />,
    )
    const frame = getByTestId('frame')

    expect(frame.dataset.visible).toBe('false')
    expect(observe).toHaveBeenCalledWith(frame)
    expect(observedOptions).toEqual({ rootMargin: '600px 0px 600px 0px' })

    // Non-intersecting callback leaves it hidden.
    act(() => {
      observerCallback?.(
        [{ isIntersecting: false, target: frame } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
    })
    expect(frame.dataset.visible).toBe('false')
    expect(disconnect).not.toHaveBeenCalled()

    // Intersecting callback latches visible and disconnects.
    act(() => {
      observerCallback?.(
        [{ isIntersecting: true, target: frame } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
    })
    expect(frame.dataset.visible).toBe('true')
    expect(disconnect).toHaveBeenCalledTimes(1)

    unmount()
  })

  it('bypasses IntersectionObserver when eager is true', () => {
    const observe = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = observe
        disconnect = vi.fn()
      },
    )

    const { getByTestId } = render(<VisibilityHarness eager />)
    expect(getByTestId('frame').dataset.visible).toBe('true')
    expect(observe).not.toHaveBeenCalled()
  })

  it('falls back to visible immediately when IntersectionObserver is undefined', () => {
    vi.stubGlobal('IntersectionObserver', undefined)

    const { getByTestId } = render(<VisibilityHarness />)
    expect(getByTestId('frame').dataset.visible).toBe('true')
  })
})

describe('usePdfPageCanvas', () => {
  let resizeCallback: ResizeObserverCallback | null = null
  let resizeObserve: ReturnType<typeof vi.fn>
  let resizeDisconnect: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    resizeCallback = null
    resizeObserve = vi.fn()
    resizeDisconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback
        }
        observe = resizeObserve
        disconnect = resizeDisconnect
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('applies 1px ResizeObserver hysteresis and delegates rendering to renderPdfPageToCanvas', async () => {
    const { page, getViewport } = makeFakePage({ width: 200, height: 400 })
    const { doc, getPage } = makeFakeDoc(5, page)
    const cancel = vi.fn()
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel }) as unknown as RenderTask,
    )

    const { getByTestId } = render(<CanvasHarness doc={doc} page={2} pageCount={5} />)
    const frame = getByTestId('frame')
    const canvas = getByTestId('canvas')

    // Initial 0x0 frame does not trigger render.
    expect(getPage).not.toHaveBeenCalled()

    // Resize to 100x200 -> renders page 2 at scale 0.5.
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 100, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    await waitFor(() => {
      expect(frame.dataset.rendered).toBe('true')
    })
    expect(getPage).toHaveBeenCalledTimes(1)
    expect(getPage).toHaveBeenCalledWith(2)
    // rotation is undefined -> getViewport omits the rotation option.
    expect(getViewport).toHaveBeenNthCalledWith(1, { scale: 1 })
    expect(getViewport).toHaveBeenNthCalledWith(2, { scale: 0.5 })
    expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledWith(
      page,
      canvas,
      expect.objectContaining({ width: 100, height: 200, scale: 0.5 }),
      { maxDpr: 2 },
    )

    // Sub-1px resize delta is ignored by hysteresis.
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 100.8, height: 200.4 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })
    expect(getPage).toHaveBeenCalledTimes(1)

    // >= 1px resize triggers a new render.
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 120, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(2)
    })
  })

  it('falls back to window.resize when ResizeObserver is undefined', async () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { page } = makeFakePage({ width: 100, height: 100 })
    const { doc, getPage } = makeFakeDoc(3, page)
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
    )

    const { getByTestId } = render(<CanvasHarness doc={doc} page={1} />)
    const frame = getByTestId('frame')

    setClientSize(frame, 150, 150)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(1)
    })
    expect(frame.dataset.rendered).toBe('true')
  })

  it('clamps out-of-range page numbers to [1, pageCount]', async () => {
    const { page } = makeFakePage()
    const { doc, getPage } = makeFakeDoc(4, page)
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
    )

    const { rerender } = render(<CanvasHarness doc={doc} page={0} />)
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 200, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    await waitFor(() => {
      expect(getPage).toHaveBeenCalledWith(1)
    })

    rerender(<CanvasHarness doc={doc} page={99} />)
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledWith(4)
    })
  })

  it('combines pdfPage.rotate with rotation prop when computing viewports', async () => {
    const { page, getViewport } = makeFakePage({ width: 200, height: 400, rotate: 90 })
    const { doc } = makeFakeDoc(2, page)
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
    )

    render(<CanvasHarness doc={doc} page={1} rotation={180} />)
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 200, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
    })
    // (90 + 180) % 360 = 270 -> swapped base 400x200 -> scale = min(200/400, 200/200) = 0.5
    expect(getViewport).toHaveBeenNthCalledWith(1, { scale: 1, rotation: 270 })
    expect(getViewport).toHaveBeenNthCalledWith(2, { scale: 0.5, rotation: 270 })
  })

  it('does not render when enabled is false until enabled becomes true', async () => {
    const { page } = makeFakePage()
    const { doc, getPage } = makeFakeDoc(2, page)
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
    )

    const { rerender } = render(<CanvasHarness doc={doc} page={1} enabled={false} />)
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 200, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    expect(getPage).not.toHaveBeenCalled()

    rerender(<CanvasHarness doc={doc} page={1} enabled />)
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(1)
    })
  })

  it('suppresses RenderingCancelledException and reports genuine render errors', async () => {
    const { page } = makeFakePage()
    const { doc } = makeFakeDoc(2, page)
    const cancelledErr = Object.assign(new Error('cancelled'), {
      name: 'RenderingCancelledException',
    })
    pdfjsMocks.renderPdfPageToCanvas.mockImplementationOnce(
      () => ({ promise: Promise.reject(cancelledErr), cancel: vi.fn() }) as unknown as RenderTask,
    )

    const { getByTestId, rerender } = render(<CanvasHarness doc={doc} page={1} />)
    const frame = getByTestId('frame')

    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 200, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
    })
    // Allow rejection handler microtask to flush.
    await act(async () => {
      await Promise.resolve()
    })
    expect(frame.dataset.error).toBe('false')
    expect(frame.dataset.rendered).toBe('false')

    // Now simulate a genuine render failure on page 2.
    pdfjsMocks.renderPdfPageToCanvas.mockImplementationOnce(
      () =>
        ({
          promise: Promise.reject(new Error('canvas boom')),
          cancel: vi.fn(),
        }) as unknown as RenderTask,
    )
    rerender(<CanvasHarness doc={doc} page={2} />)

    await waitFor(() => {
      expect(frame.dataset.error).toBe('true')
    })
  })

  it('cancels an active RenderTask on cleanup', async () => {
    const { page } = makeFakePage()
    const { doc } = makeFakeDoc(2, page)
    const deferred = createDeferred<void>()
    const cancel = vi.fn()
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: deferred.promise, cancel }) as unknown as RenderTask,
    )

    const { unmount } = render(<CanvasHarness doc={doc} page={1} />)
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 200, height: 200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
    })

    unmount()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(resizeDisconnect).toHaveBeenCalledTimes(1)
  })
})
