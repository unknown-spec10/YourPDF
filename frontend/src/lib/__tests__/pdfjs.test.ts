import type { PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pdfjsMock = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => pdfjsMock)

import {
  PDF_WORKER_SRC,
  isRenderCancelledError,
  loadPdfjs,
  renderPdfPageToCanvas,
} from '../pdfjs'

function createPageAndCanvas(context: CanvasRenderingContext2D | null = {} as CanvasRenderingContext2D) {
  const renderTask = { promise: Promise.resolve(), cancel: vi.fn() } as unknown as RenderTask
  const render = vi.fn(() => renderTask)
  const page = { render } as unknown as PDFPageProxy
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(context)
  return { page, render, renderTask, canvas }
}

function makeViewport(width: number, height: number): PageViewport {
  return { width, height, scale: 1 } as unknown as PageViewport
}

describe('loadPdfjs', () => {
  beforeEach(() => {
    pdfjsMock.GlobalWorkerOptions.workerSrc = ''
  })

  it('lazily loads pdfjs-dist, configures workerSrc, and caches the promise', async () => {
    const firstPromise = loadPdfjs()
    const secondPromise = loadPdfjs()

    expect(secondPromise).toBe(firstPromise)

    const loaded = await firstPromise
    expect(loaded.getDocument).toBe(pdfjsMock.getDocument)
    expect(loaded.GlobalWorkerOptions).toBe(pdfjsMock.GlobalWorkerOptions)
    expect(pdfjsMock.GlobalWorkerOptions.workerSrc).toBe(PDF_WORKER_SRC)
    expect(PDF_WORKER_SRC).toBe('/pdf.worker.min.mjs')
  })
})

describe('renderPdfPageToCanvas', () => {
  beforeEach(() => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses uncapped devicePixelRatio when no options are provided', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    const { page, render, renderTask, canvas } = createPageAndCanvas()
    const viewport = makeViewport(400, 600)

    const task = renderPdfPageToCanvas(page, canvas, viewport)

    expect(task).toBe(renderTask)
    expect(canvas.width).toBe(1200)
    expect(canvas.height).toBe(1800)
    expect(canvas.style.width).toBe('400px')
    expect(canvas.style.height).toBe('600px')
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport,
      transform: [3, 0, 0, 3, 0, 0],
    })
  })

  it('caps DPR with maxDpr: 2 and omits transform when effective ratio is 1', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    const { page, render, canvas } = createPageAndCanvas()
    const viewport = makeViewport(400, 600)

    renderPdfPageToCanvas(page, canvas, viewport, { maxDpr: 2 })

    expect(canvas.width).toBe(800)
    expect(canvas.height).toBe(1200)
    expect(canvas.style.width).toBe('400px')
    expect(canvas.style.height).toBe('600px')
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport,
      transform: [2, 0, 0, 2, 0, 0],
    })

    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
    render.mockClear()

    renderPdfPageToCanvas(page, canvas, viewport, { maxDpr: 2 })

    expect(canvas.width).toBe(400)
    expect(canvas.height).toBe(600)
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport,
      transform: undefined,
    })
  })

  it('caps only width when pixelCapAxis is "width" (2400px cap)', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    const { page, render, canvas } = createPageAndCanvas()

    // Wide page: 1600 * 2 = 3200 > 2400 -> ratio clamped to 2400 / 1600 = 1.5
    const wideViewport = makeViewport(1600, 1000)
    renderPdfPageToCanvas(page, canvas, wideViewport, {
      maxDpr: 2,
      maxPixels: 2400,
      pixelCapAxis: 'width',
    })

    expect(canvas.width).toBe(2400)
    expect(canvas.height).toBe(1500)
    expect(canvas.style.width).toBe('1600px')
    expect(canvas.style.height).toBe('1000px')
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport: wideViewport,
      transform: [1.5, 0, 0, 1.5, 0, 0],
    })

    // Tall page: width 800 * 2 = 1600 <= 2400, height 2000 * 2 = 4000 is not capped on width-only axis
    render.mockClear()
    const tallViewport = makeViewport(800, 2000)
    renderPdfPageToCanvas(page, canvas, tallViewport, {
      maxDpr: 2,
      maxPixels: 2400,
      pixelCapAxis: 'width',
    })

    expect(canvas.width).toBe(1600)
    expect(canvas.height).toBe(4000)
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport: tallViewport,
      transform: [2, 0, 0, 2, 0, 0],
    })
  })

  it('caps both axes when pixelCapAxis is "both" (3200px cap)', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    const { page, render, canvas } = createPageAndCanvas()

    // Tall page: height 2000 * 2 = 4000 > 3200 -> ratio clamped to 3200 / 2000 = 1.6
    const tallViewport = makeViewport(1000, 2000)
    renderPdfPageToCanvas(page, canvas, tallViewport, {
      maxDpr: 2,
      maxPixels: 3200,
      pixelCapAxis: 'both',
    })

    expect(canvas.width).toBe(1600)
    expect(canvas.height).toBe(3200)
    expect(canvas.style.width).toBe('1000px')
    expect(canvas.style.height).toBe('2000px')
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport: tallViewport,
      transform: [1.6, 0, 0, 1.6, 0, 0],
    })

    // Wide page: width 2000 * 2 = 4000 > 3200 -> ratio clamped to 3200 / 2000 = 1.6
    render.mockClear()
    const wideViewport = makeViewport(2000, 1000)
    renderPdfPageToCanvas(page, canvas, wideViewport, {
      maxDpr: 2,
      maxPixels: 3200,
      pixelCapAxis: 'both',
    })

    expect(canvas.width).toBe(3200)
    expect(canvas.height).toBe(1600)
    expect(render).toHaveBeenCalledWith({
      canvas,
      canvasContext: expect.anything(),
      viewport: wideViewport,
      transform: [1.6, 0, 0, 1.6, 0, 0],
    })
  })

  it('returns null without calling page.render when 2d context is unavailable', () => {
    const { page, render, canvas } = createPageAndCanvas(null)
    const viewport = makeViewport(400, 600)

    const task = renderPdfPageToCanvas(page, canvas, viewport, { maxDpr: 2 })

    expect(task).toBeNull()
    expect(render).not.toHaveBeenCalled()
  })
})

describe('isRenderCancelledError', () => {
  it('returns true for RenderingCancelledException errors', () => {
    const err = Object.assign(new Error('Rendering cancelled'), {
      name: 'RenderingCancelledException',
    })
    expect(isRenderCancelledError(err)).toBe(true)
    expect(isRenderCancelledError({ name: 'RenderingCancelledException' })).toBe(true)
  })

  it('returns false for other errors and non-error values', () => {
    expect(isRenderCancelledError(new Error('Corrupt PDF'))).toBe(false)
    expect(isRenderCancelledError({ name: 'InvalidPDFException' })).toBe(false)
    expect(isRenderCancelledError(null)).toBe(false)
    expect(isRenderCancelledError(undefined)).toBe(false)
    expect(isRenderCancelledError('RenderingCancelledException')).toBe(false)
  })
})
