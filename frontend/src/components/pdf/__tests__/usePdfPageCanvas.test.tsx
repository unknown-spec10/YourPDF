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

import PdfThumbnailCanvas from '../PdfThumbnailCanvas'
import { RESIZE_DEBOUNCE_MS, usePdfPageCanvas, useViewportVisibility } from '../usePdfPageCanvas'
import { placeSheetCells, type NupOrder } from '@/lib/nupLayout'

interface ControlledIORecord {
  callback: IntersectionObserverCallback
  options?: IntersectionObserverInit
  observed: Set<Element>
  observe: ReturnType<typeof vi.fn<(target: Element) => void>>
  unobserve: ReturnType<typeof vi.fn<(target: Element) => void>>
  disconnect: ReturnType<typeof vi.fn<() => void>>
}

function installControllableIO() {
  const records: ControlledIORecord[] = []
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly record: ControlledIORecord
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        const observed = new Set<Element>()
        const record: ControlledIORecord = {
          callback,
          options,
          observed,
          observe: vi.fn((target: Element) => {
            observed.add(target)
          }),
          unobserve: vi.fn((target: Element) => {
            observed.delete(target)
          }),
          disconnect: vi.fn(() => {
            observed.clear()
          }),
        }
        this.record = record
        records.push(record)
      }
      observe(target: Element) {
        this.record.observe(target)
      }
      unobserve(target: Element) {
        this.record.unobserve(target)
      }
      disconnect() {
        this.record.disconnect()
      }
    },
  )

  const trigger = (updates: Array<[Element, boolean]>, recordIndex = 0) => {
    const record = records[recordIndex]
    if (!record) return
    act(() => {
      record.callback(
        updates.map(
          ([target, isIntersecting]) =>
            ({ isIntersecting, target }) as unknown as IntersectionObserverEntry,
        ),
        {} as IntersectionObserver,
      )
    })
  }

  return { records, trigger }
}

interface ControlledRORecord {
  callback: ResizeObserverCallback
  observed: Set<Element>
  observe: ReturnType<typeof vi.fn<(target: Element) => void>>
  unobserve: ReturnType<typeof vi.fn<(target: Element) => void>>
  disconnect: ReturnType<typeof vi.fn<() => void>>
}

function installControllableRO() {
  const records: ControlledRORecord[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly record: ControlledRORecord
      constructor(callback: ResizeObserverCallback) {
        const observed = new Set<Element>()
        const record: ControlledRORecord = {
          callback,
          observed,
          observe: vi.fn((target: Element) => {
            observed.add(target)
          }),
          unobserve: vi.fn((target: Element) => {
            observed.delete(target)
          }),
          disconnect: vi.fn(() => {
            observed.clear()
          }),
        }
        this.record = record
        records.push(record)
      }
      observe(target: Element) {
        this.record.observe(target)
      }
      unobserve(target: Element) {
        this.record.unobserve(target)
      }
      disconnect() {
        this.record.disconnect()
      }
    },
  )

  const trigger = (updates: Array<[Element, number, number]>, recordIndex = records.length - 1) => {
    const record = records[recordIndex]
    if (!record) return
    act(() => {
      record.callback(
        updates.map(
          ([target, width, height]) =>
            ({ target, contentRect: { width, height } }) as unknown as ResizeObserverEntry,
        ),
        {} as ResizeObserver,
      )
    })
  }

  return { records, trigger }
}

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
  once,
  testId = 'frame',
}: {
  eager?: boolean
  rootMargin?: string
  once?: boolean
  testId?: string
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const visible = useViewportVisibility(frameRef, { eager, rootMargin, once })
  return (
    <div ref={frameRef} data-testid={testId} data-visible={String(visible)}>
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
  testIdPrefix = '',
}: {
  doc: PDFDocumentProxy | null
  page?: number
  pageCount?: number
  rotation?: number
  enabled?: boolean
  testIdPrefix?: string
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
      data-testid={`${testIdPrefix}frame`}
      data-rendered={String(rendered)}
      data-error={String(renderError)}
    >
      <canvas ref={canvasRef} data-testid={`${testIdPrefix}canvas`} />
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

  it('stays hidden until IntersectionObserver reports intersection, then unobserves and disconnects when last target latches', () => {
    const { records, trigger } = installControllableIO()

    const { getByTestId, unmount } = render(
      <VisibilityHarness rootMargin="600px 0px 600px 0px" />,
    )
    const frame = getByTestId('frame')

    expect(records).toHaveLength(1)
    expect(frame.dataset.visible).toBe('false')
    expect(records[0].observe).toHaveBeenCalledWith(frame)
    expect(records[0].options).toEqual({ rootMargin: '600px 0px 600px 0px' })

    // Non-intersecting callback leaves it hidden.
    trigger([[frame, false]])
    expect(frame.dataset.visible).toBe('false')
    expect(records[0].unobserve).not.toHaveBeenCalled()
    expect(records[0].disconnect).not.toHaveBeenCalled()

    // Intersecting callback latches visible, unobserves, and disconnects since pool is now empty.
    trigger([[frame, true]])
    expect(frame.dataset.visible).toBe('true')
    expect(records[0].unobserve).toHaveBeenCalledWith(frame)
    expect(records[0].disconnect).toHaveBeenCalledTimes(1)

    unmount()
    // Cleanup after latching does not double-disconnect.
    expect(records[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('pools IntersectionObserver instances by rootMargin and supports bidirectional tracking when once is false', () => {
    const { records, trigger } = installControllableIO()

    const { getByTestId, unmount } = render(
      <>
        <VisibilityHarness testId="tile-a" rootMargin="400px 0px 400px 0px" once={false} />
        <VisibilityHarness testId="tile-b" rootMargin="400px 0px 400px 0px" once={false} />
        <VisibilityHarness testId="preview-c" rootMargin="600px 0px 600px 0px" />
      </>,
    )

    const tileA = getByTestId('tile-a')
    const tileB = getByTestId('tile-b')
    const previewC = getByTestId('preview-c')

    // Two distinct rootMargins -> 2 pooled observers (tile-a & tile-b share records[0]).
    expect(records).toHaveLength(2)
    expect(records[0].observed.size).toBe(2)
    expect(records[1].observed.size).toBe(1)

    // Bidirectional tile enters and exits viewport without unobserving.
    trigger([[tileA, true]], 0)
    expect(tileA.dataset.visible).toBe('true')
    expect(tileB.dataset.visible).toBe('false')
    expect(records[0].unobserve).not.toHaveBeenCalled()

    trigger([[tileA, false]], 0)
    expect(tileA.dataset.visible).toBe('false')
    expect(records[0].observed.size).toBe(2)
    expect(records[0].disconnect).not.toHaveBeenCalled()

    // Default once: true preview latches and stays true even if reported false later.
    trigger([[previewC, true]], 1)
    expect(previewC.dataset.visible).toBe('true')
    expect(records[1].unobserve).toHaveBeenCalledWith(previewC)
    expect(records[1].disconnect).toHaveBeenCalledTimes(1)

    unmount()
    expect(records[0].unobserve).toHaveBeenCalledTimes(2)
    expect(records[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('bypasses IntersectionObserver when eager is true', () => {
    const { records } = installControllableIO()

    const { getByTestId } = render(<VisibilityHarness eager once={false} />)
    expect(getByTestId('frame').dataset.visible).toBe('true')
    expect(records).toHaveLength(0)
  })

  it('falls back to visible immediately when IntersectionObserver is undefined', () => {
    vi.stubGlobal('IntersectionObserver', undefined)

    const { getByTestId } = render(<VisibilityHarness once={false} />)
    expect(getByTestId('frame').dataset.visible).toBe('true')
  })
})

describe('usePdfPageCanvas', () => {
  let resizeRecords: ControlledRORecord[]
  let triggerResize: (updates: Array<[Element, number, number]>, recordIndex?: number) => void

  beforeEach(() => {
    vi.clearAllMocks()
    const ro = installControllableRO()
    resizeRecords = ro.records
    triggerResize = ro.trigger
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('quantizes ResizeObserver dimensions to 8px steps and delegates rendering to renderPdfPageToCanvas', async () => {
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

    // Resize to 104x200 (exact 8px multiples) -> renders page 2 at scale 0.5.
    triggerResize([[frame, 104, 200]])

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

    // Minor layout jitter within the same 8px bucket (104±3, 200±3) skips re-renders.
    triggerResize([[frame, 106.5, 202.4]])
    triggerResize([[frame, 101.2, 197.8]])
    expect(getPage).toHaveBeenCalledTimes(1)

    // Stepping into a new 8px bucket triggers a new render.
    triggerResize([[frame, 120, 200]])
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

    setClientSize(frame, 152, 152)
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

    const { getByTestId, rerender } = render(<CanvasHarness doc={doc} page={0} />)
    const frame = getByTestId('frame')
    triggerResize([[frame, 200, 200]])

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

    const { getByTestId } = render(<CanvasHarness doc={doc} page={1} rotation={180} />)
    const frame = getByTestId('frame')
    triggerResize([[frame, 200, 200]])

    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
    })
    // (90 + 180) % 360 = 270 -> swapped base 400x200 -> scale = min(200/400, 200/200) = 0.5
    expect(getViewport).toHaveBeenNthCalledWith(1, { scale: 1, rotation: 270 })
    expect(getViewport).toHaveBeenNthCalledWith(2, { scale: 0.5, rotation: 270 })
  })

  it('observes ResizeObserver only while enabled is true and pools across active tiles', async () => {
    const { page } = makeFakePage()
    const { doc, getPage } = makeFakeDoc(2, page)
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
    )

    const { getByTestId, rerender } = render(
      <>
        <CanvasHarness doc={doc} page={1} enabled={false} testIdPrefix="a-" />
        <CanvasHarness doc={doc} page={2} enabled={false} testIdPrefix="b-" />
      </>,
    )

    // Neither tile is enabled -> no ResizeObserver created yet.
    expect(resizeRecords).toHaveLength(0)
    expect(getPage).not.toHaveBeenCalled()

    // Enable both tiles -> they share a single ResizeObserver instance.
    rerender(
      <>
        <CanvasHarness doc={doc} page={1} enabled testIdPrefix="a-" />
        <CanvasHarness doc={doc} page={2} enabled testIdPrefix="b-" />
      </>,
    )
    expect(resizeRecords).toHaveLength(1)
    expect(resizeRecords[0].observed.size).toBe(2)

    const frameA = getByTestId('a-frame')
    const frameB = getByTestId('b-frame')
    triggerResize([
      [frameA, 200, 200],
      [frameB, 200, 200],
    ])
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(2)
    })

    // Disable tile A -> unobserves tile A while keeping shared observer alive for tile B.
    rerender(
      <>
        <CanvasHarness doc={doc} page={1} enabled={false} testIdPrefix="a-" />
        <CanvasHarness doc={doc} page={2} enabled testIdPrefix="b-" />
      </>,
    )
    expect(resizeRecords[0].unobserve).toHaveBeenCalledWith(frameA)
    expect(resizeRecords[0].observed.size).toBe(1)
    expect(resizeRecords[0].disconnect).not.toHaveBeenCalled()

    // Disable tile B -> disconnects the shared ResizeObserver.
    rerender(
      <>
        <CanvasHarness doc={doc} page={1} enabled={false} testIdPrefix="a-" />
        <CanvasHarness doc={doc} page={2} enabled={false} testIdPrefix="b-" />
      </>,
    )
    expect(resizeRecords[0].unobserve).toHaveBeenCalledWith(frameB)
    expect(resizeRecords[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('cancels active renders, zeroes canvas backing store, and resets rendered when enabled turns false without flashing on page/rotation updates', async () => {
    const { page } = makeFakePage({ width: 200, height: 400 })
    const { doc } = makeFakeDoc(4, page)
    const cancel = vi.fn()
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      (_pdfPage: PDFPageProxy, canvas: HTMLCanvasElement, viewport: PageViewport) => {
        canvas.width = Math.round(viewport.width)
        canvas.height = Math.round(viewport.height)
        return { promise: Promise.resolve(), cancel } as unknown as RenderTask
      },
    )

    const { getByTestId, rerender } = render(<CanvasHarness doc={doc} page={1} rotation={0} enabled />)
    const frame = getByTestId('frame')
    const canvas = getByTestId('canvas') as HTMLCanvasElement

    triggerResize([[frame, 104, 200]])
    await waitFor(() => {
      expect(frame.dataset.rendered).toBe('true')
    })
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(200)

    // Updating page or rotation while enabled stays true must NOT zero the canvas.
    const deferredRotation = createDeferred<void>()
    const cancelRotation = vi.fn()
    pdfjsMocks.renderPdfPageToCanvas.mockImplementationOnce(
      () => ({ promise: deferredRotation.promise, cancel: cancelRotation }) as unknown as RenderTask,
    )
    rerender(<CanvasHarness doc={doc} page={2} rotation={90} enabled />)
    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(2)
    })
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(200)
    expect(frame.dataset.rendered).toBe('true')

    // Turning enabled false cancels the in-flight render, zeroes canvas dimensions, and resets rendered.
    rerender(<CanvasHarness doc={doc} page={2} rotation={90} enabled={false} />)
    expect(cancelRotation).toHaveBeenCalledTimes(1)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(frame.dataset.rendered).toBe('false')

    // Re-enabling re-observes and re-renders cleanly onto the canvas.
    rerender(<CanvasHarness doc={doc} page={2} rotation={90} enabled />)
    triggerResize([[frame, 104, 200]])
    await waitFor(() => {
      expect(frame.dataset.rendered).toBe('true')
    })
    expect(canvas.width).toBeGreaterThan(0)
    expect(canvas.height).toBeGreaterThan(0)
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

    triggerResize([[frame, 200, 200]])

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

    const { getByTestId, unmount } = render(<CanvasHarness doc={doc} page={1} />)
    const frame = getByTestId('frame')
    triggerResize([[frame, 200, 200]])

    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
    })

    unmount()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(resizeRecords[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('applies initial non-zero measurement immediately and collapses a burst of 5+ quantized ResizeObserver updates into one settled render', async () => {
    vi.useFakeTimers()
    try {
      const { page } = makeFakePage({ width: 200, height: 400 })
      const { doc } = makeFakeDoc(4, page)
      const cancel = vi.fn()
      pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
        () => ({ promise: Promise.resolve(), cancel }) as unknown as RenderTask,
      )

      const { getByTestId, unmount } = render(<CanvasHarness doc={doc} page={1} />)
      const frame = getByTestId('frame')

      // Initial non-zero measurement renders immediately without waiting for the debounce window.
      triggerResize([[frame, 104, 200]])
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
      expect(frame.dataset.rendered).toBe('true')

      // Send a burst of 6 quantized ResizeObserver updates within the debounce window.
      const burstSizes: Array<[number, number]> = [
        [112, 200],
        [120, 208],
        [128, 216],
        [136, 224],
        [144, 232],
        [160, 240],
      ]
      for (const [w, h] of burstSizes) {
        triggerResize([[frame, w, h]])
        act(() => {
          vi.advanceTimersByTime(Math.floor(RESIZE_DEBOUNCE_MS / 3))
        })
      }

      // Still inside the trailing debounce window -> no intermediate renders triggered.
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(1)
      expect(cancel).not.toHaveBeenCalled()

      // Advance past the debounce delay -> exactly one settled render runs at the final size (160x240).
      await act(async () => {
        vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(2)
      const lastViewport = pdfjsMocks.renderPdfPageToCanvas.mock.calls[1][2] as PageViewport
      expect(lastViewport.scale).toBe(Math.min(160 / 200, 240 / 400))

      // Queue another resize and unmount before debounce expires -> pending timer is cancelled cleanly.
      triggerResize([[frame, 200, 320]])
      unmount()
      act(() => {
        vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 2)
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds 16-up sheet renders to 0 on reading-order toggle and 1 settled pass per cell on orientation resize burst', async () => {
    vi.useFakeTimers()
    try {
      const { page } = makeFakePage({ width: 200, height: 280 })
      const { doc } = makeFakeDoc(16, page)
      pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
        () => ({ promise: Promise.resolve(), cancel: vi.fn() }) as unknown as RenderTask,
      )

      const sheetPages = Array.from({ length: 16 }, (_, i) => i + 1)

      function SixteenUpHarness({ order }: { order: NupOrder }) {
        const placed = placeSheetCells(sheetPages, 4, 4, order)
        return (
          <div data-testid="sheet-grid">
            {placed.map((cell) => (
              <div
                key={`1-page-${cell.pageNum}-${cell.occurrence}`}
                data-cell-page={cell.pageNum}
                style={{ gridColumn: cell.gridColumn, gridRow: cell.gridRow }}
              >
                <PdfThumbnailCanvas
                  doc={doc}
                  page={cell.pageNum!}
                  title={`Page ${cell.pageNum}`}
                  eager
                />
              </div>
            ))}
          </div>
        )
      }

      const { container, rerender } = render(<SixteenUpHarness order="ltr" />)
      const frames = Array.from(
        container.querySelectorAll('[data-cell-page] > div'),
      ) as HTMLElement[]
      expect(frames).toHaveLength(16)

      // Initial non-zero layout triggers 16 renders synchronously (1 per tile).
      triggerResize(frames.map((frame) => [frame, 96, 136]))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(16)

      // Toggling reading order ltr -> rtl -> ttb -> ltr triggers 0 additional renders.
      rerender(<SixteenUpHarness order="rtl" />)
      rerender(<SixteenUpHarness order="ttb" />)
      rerender(<SixteenUpHarness order="ltr" />)
      await act(async () => {
        vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 2)
        await Promise.resolve()
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(16)

      // Simulating a multi-step orientation resize burst across all 16 cells collapses into 1 settled pass (16 renders).
      const orientationSteps: Array<[number, number]> = [
        [104, 128],
        [112, 120],
        [120, 112],
        [128, 104],
        [144, 96],
      ]
      for (const [w, h] of orientationSteps) {
        triggerResize(frames.map((frame) => [frame, w, h]))
        act(() => {
          vi.advanceTimersByTime(20)
        })
      }
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(16)

      await act(async () => {
        vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(32)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('PdfThumbnailCanvas 120-tile observer pooling and canvas eviction benchmark', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('bounds observers and retained canvas backing bytes to visible tiles across 120 thumbnails', async () => {
    const io = installControllableIO()
    const ro = installControllableRO()

    const totalTiles = 120
    const visibleWindow = 12
    const { page } = makeFakePage({ width: 200, height: 400 })
    const { doc } = makeFakeDoc(totalTiles, page)

    const allocatedCanvases = new Map<number, HTMLCanvasElement>()
    pdfjsMocks.renderPdfPageToCanvas.mockImplementation(
      (_pdfPage: PDFPageProxy, canvas: HTMLCanvasElement, viewport: PageViewport) => {
        canvas.width = Math.round(viewport.width)
        canvas.height = Math.round(viewport.height)
        const label = canvas.getAttribute('aria-label') ?? ''
        const match = /(\d+)$/.exec(label)
        if (match) {
          allocatedCanvases.set(Number(match[1]), canvas)
        }
        return { promise: Promise.resolve(), cancel: vi.fn() } as unknown as RenderTask
      },
    )

    const { container, unmount } = render(
      <div>
        {Array.from({ length: totalTiles }, (_, index) => (
          <div key={index} data-tile-index={index}>
            <PdfThumbnailCanvas doc={doc} page={index + 1} title={`Tile ${index + 1}`} />
          </div>
        ))}
      </div>,
    )

    const frames = Array.from(
      container.querySelectorAll('[data-tile-index] > div'),
    ) as HTMLElement[]
    expect(frames).toHaveLength(totalTiles)
    for (const frame of frames) {
      setClientSize(frame, 120, 160)
    }

    // All 120 tiles share 1 IntersectionObserver; 0 ResizeObservers exist while all tiles are offscreen.
    expect(io.records).toHaveLength(1)
    expect(io.records[0].observed.size).toBe(totalTiles)
    expect(ro.records).toHaveLength(0)

    // Scroll first 12 tiles into view.
    io.trigger(frames.slice(0, visibleWindow).map((frame) => [frame, true]))
    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(visibleWindow)
    })

    // Still 1 IntersectionObserver and 1 ResizeObserver tracking only the 12 visible tiles.
    expect(io.records).toHaveLength(1)
    expect(ro.records).toHaveLength(1)
    expect(ro.records[0].observed.size).toBe(visibleWindow)

    const singleTileBytes =
      (allocatedCanvases.get(1)?.width ?? 0) * (allocatedCanvases.get(1)?.height ?? 0) * 4
    expect(singleTileBytes).toBeGreaterThan(0)

    // Scroll down by half a viewport: tiles 0..5 exit, tiles 6..11 stay visible, tiles 12..17 enter.
    const scrollStep = visibleWindow / 2
    io.trigger([
      ...frames.slice(0, scrollStep).map((frame): [Element, boolean] => [frame, false]),
      ...frames
        .slice(visibleWindow, visibleWindow + scrollStep)
        .map((frame): [Element, boolean] => [frame, true]),
    ])
    await waitFor(() => {
      expect(pdfjsMocks.renderPdfPageToCanvas).toHaveBeenCalledTimes(visibleWindow + scrollStep)
    })

    // Observer counts remain bounded: 1 IO total, 1 RO reused and observing only the 12 visible tiles.
    expect(io.records).toHaveLength(1)
    expect(ro.records).toHaveLength(1)
    expect(ro.records[0].observed.size).toBe(visibleWindow)

    // Evicted tiles (1..6) have zeroed canvas backing stores; active tiles (7..18) remain allocated.
    let evictedBytes = 0
    for (let pageNum = 1; pageNum <= scrollStep; pageNum += 1) {
      const evictedCanvas = allocatedCanvases.get(pageNum)
      expect(evictedCanvas?.width).toBe(0)
      expect(evictedCanvas?.height).toBe(0)
      evictedBytes += (evictedCanvas?.width ?? 0) * (evictedCanvas?.height ?? 0) * 4
    }
    expect(evictedBytes).toBe(0)

    let activeBytes = 0
    for (let pageNum = scrollStep + 1; pageNum <= visibleWindow + scrollStep; pageNum += 1) {
      const activeCanvas = allocatedCanvases.get(pageNum)
      activeBytes += (activeCanvas?.width ?? 0) * (activeCanvas?.height ?? 0) * 4
    }
    expect(activeBytes).toBe(singleTileBytes * visibleWindow)

    // Scroll remaining visible tiles offscreen -> ResizeObserver disconnects and all canvas bytes drop to 0.
    io.trigger(
      frames
        .slice(scrollStep, visibleWindow + scrollStep)
        .map((frame): [Element, boolean] => [frame, false]),
    )
    expect(ro.records[0].observed.size).toBe(0)
    expect(ro.records[0].disconnect).toHaveBeenCalledTimes(1)

    const remainingBytes = Array.from(allocatedCanvases.values()).reduce(
      (sum, canvas) => sum + canvas.width * canvas.height * 4,
      0,
    )
    expect(remainingBytes).toBe(0)

    unmount()
    expect(io.records[0].disconnect).toHaveBeenCalledTimes(1)
  })
})
