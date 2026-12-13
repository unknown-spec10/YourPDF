import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

import {
  CHANGE_COLOR,
  CONTOUR_COLOR,
  MAX_VISUAL_DIMENSION,
  MAX_VISUAL_PIXELS,
  VISUAL_DIFF_SCALE,
  VisualDiffAbortError,
  VisualDiffCache,
  VisualDiffCanvasLimitError,
  computeVisualDiffPixels,
  renderClientVisualDiff,
  validateVisualCanvasSize,
} from '@/lib/visualDiff'

function makeRgba(width: number, height: number, fill: [number, number, number, number]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const p = i * 4
    data[p] = fill[0]
    data[p + 1] = fill[1]
    data[p + 2] = fill[2]
    data[p + 3] = fill[3]
  }
  return data
}

function pixelAt(data: Uint8ClampedArray, width: number, x: number, y: number) {
  const p = (y * width + x) * 4
  return [data[p], data[p + 1], data[p + 2], data[p + 3]]
}

describe('computeVisualDiffPixels', () => {
  it('returns 0% changed and dimmed grayscale composite for identical images', async () => {
    const dataA = makeRgba(4, 4, [200, 200, 200, 255])
    const dataB = makeRgba(4, 4, [200, 200, 200, 255])

    const { output, percent } = await computeVisualDiffPixels(dataA, dataB, 4, 4)

    expect(percent).toBe(0)
    // gray = 200, dimmed = trunc(200 * 0.45 + 100) = 190
    expect(pixelAt(output, 4, 0, 0)).toEqual([190, 190, 190, 255])
    expect(pixelAt(output, 4, 3, 3)).toEqual([190, 190, 190, 255])
  })

  it('ignores deltas <= 25 and highlights deltas > 25 with terracotta and 4-connected charcoal contour', async () => {
    const width = 5
    const height = 5
    const dataA = makeRgba(width, height, [200, 200, 200, 255])
    const dataB = makeRgba(width, height, [200, 200, 200, 255])

    // Pixel (0, 0): delta == 25 (must NOT be flagged as changed)
    dataB[0] = 225

    // Center pixel (2, 2): delta == 26 (must be terracotta, 4-neighbors charcoal)
    const center = (2 * width + 2) * 4
    dataB[center] = 174

    const { output, percent } = await computeVisualDiffPixels(dataA, dataB, width, height, {
      chunkRows: 2,
    })

    // 1 changed pixel out of 25 = 4.00%
    expect(percent).toBe(4)

    // Threshold-boundary pixel (0, 0) stays dimmed grayscale, not terracotta
    expect(pixelAt(output, width, 0, 0)).not.toEqual([...CHANGE_COLOR, 255])
    expect(pixelAt(output, width, 0, 0)).not.toEqual([...CONTOUR_COLOR, 255])

    // Center pixel is terracotta
    expect(pixelAt(output, width, 2, 2)).toEqual([...CHANGE_COLOR, 255])

    // 4-connected neighbors are dark charcoal contour
    expect(pixelAt(output, width, 2, 1)).toEqual([...CONTOUR_COLOR, 255])
    expect(pixelAt(output, width, 2, 3)).toEqual([...CONTOUR_COLOR, 255])
    expect(pixelAt(output, width, 1, 2)).toEqual([...CONTOUR_COLOR, 255])
    expect(pixelAt(output, width, 3, 2)).toEqual([...CONTOUR_COLOR, 255])

    // Diagonal neighbors remain dimmed grayscale (190)
    expect(pixelAt(output, width, 1, 1)).toEqual([190, 190, 190, 255])
    expect(pixelAt(output, width, 3, 3)).toEqual([190, 190, 190, 255])
  })

  it('aborts cleanly when signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const dataA = makeRgba(4, 4, [255, 255, 255, 255])
    const dataB = makeRgba(4, 4, [0, 0, 0, 255])

    await expect(
      computeVisualDiffPixels(dataA, dataB, 4, 4, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(VisualDiffAbortError)
  })
})

describe('validateVisualCanvasSize', () => {
  it('accepts standard 150 DPI page dimensions', () => {
    expect(() => validateVisualCanvasSize(1275, 1650)).not.toThrow()
  })

  it('rejects dimensions exceeding MAX_VISUAL_DIMENSION or MAX_VISUAL_PIXELS', () => {
    expect(() => validateVisualCanvasSize(MAX_VISUAL_DIMENSION + 1, 100)).toThrow(
      VisualDiffCanvasLimitError,
    )
    expect(() => validateVisualCanvasSize(100, MAX_VISUAL_DIMENSION + 1)).toThrow(
      VisualDiffCanvasLimitError,
    )
    expect(() => validateVisualCanvasSize(5001, 5000)).toThrow(VisualDiffCanvasLimitError)
    expect(5001 * 5000).toBeGreaterThan(MAX_VISUAL_PIXELS)
  })
})

describe('VisualDiffCache', () => {
  beforeEach(() => {
    URL.revokeObjectURL = vi.fn()
  })

  it('evicts the least-recently-used entry and revokes its object URL immediately', () => {
    const cache = new VisualDiffCache(2)
    cache.set('0:0', { url: 'blob:0', percent: 1.0 })
    cache.set('1:1', { url: 'blob:1', percent: 2.0 })

    // Touch 0:0 so 1:1 becomes least-recently-used.
    expect(cache.get('0:0')).toEqual({ url: 'blob:0', percent: 1.0 })

    // Adding 2:2 must evict 1:1 and revoke blob:1.
    cache.set('2:2', { url: 'blob:2', percent: 3.0 })
    expect(cache.size).toBe(2)
    expect(cache.get('1:1')).toBeUndefined()
    expect(cache.get('0:0')).toBeDefined()
    expect(cache.get('2:2')).toBeDefined()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  })

  it('evicts least-recently-used entries to stay within the retained byte budget', () => {
    const cache = new VisualDiffCache(20, 100)
    cache.set('0:0', { url: 'blob:a', percent: 0, size: 60 })
    cache.set('1:1', { url: 'blob:b', percent: 1, size: 60 })

    // 60 + 60 > 100-byte budget: the older entry is evicted and revoked.
    expect(cache.size).toBe(1)
    expect(cache.get('0:0')).toBeUndefined()
    expect(cache.get('1:1')).toBeDefined()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a')

    // A single entry larger than the whole budget is kept (its URL is being displayed).
    cache.set('2:2', { url: 'blob:c', percent: 2, size: 500 })
    expect(cache.size).toBe(1)
    expect(cache.get('2:2')).toBeDefined()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:b')
  })

  it('revokes every cached URL on clear()', () => {
    const cache = new VisualDiffCache(5)
    cache.set('0:0', { url: 'blob:a', percent: 0 })
    cache.set('1:1', { url: 'blob:b', percent: 1 })
    cache.set('2:2', { url: 'blob:c', percent: 2 })

    cache.clear()
    expect(cache.size).toBe(0)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:b')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:c')
  })
})

describe('renderClientVisualDiff', () => {
  it('renders at 150 DPI, pads mismatched dimensions with white, and encodes a PNG blob', async () => {
    const canvases: Array<{
      width: number
      height: number
      fillRect: ReturnType<typeof vi.fn>
      clip: ReturnType<typeof vi.fn>
      putImageData: ReturnType<typeof vi.fn>
    }> = []

    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
    ) => {
      if (tag !== 'canvas') {
        return document.createElementNS('http://www.w3.org/1999/xhtml', tag)
      }
      const record = {
        width: 0,
        height: 0,
        fillRect: vi.fn(),
        clip: vi.fn(),
        putImageData: vi.fn(),
      }
      const canvasIndex = canvases.length
      canvases.push(record)

      const ctx = {
        fillStyle: '',
        fillRect: record.fillRect,
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: record.clip,
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
          // Canvas 0 (page A): white everywhere except top-left pixel is black
          // Canvas 1 (page B): white everywhere
          const data = makeRgba(w, h, [255, 255, 255, 255])
          if (canvasIndex === 0) {
            data[0] = 0
            data[1] = 0
            data[2] = 0
          }
          return { data, width: w, height: h }
        }),
        createImageData: vi.fn((w: number, h: number) => ({
          data: new Uint8ClampedArray(w * h * 4),
          width: w,
          height: h,
        })),
        putImageData: record.putImageData,
      }

      return {
        get width() {
          return record.width
        },
        set width(val: number) {
          record.width = val
        },
        get height() {
          return record.height
        },
        set height(val: number) {
          record.height = val
        },
        getContext: () => ctx,
        toBlob: (cb: (b: Blob | null) => void) =>
          cb(new Blob(['fake-png'], { type: 'image/png' })),
      } as unknown as HTMLCanvasElement
    }) as typeof document.createElement)

    try {
      const getViewportA = vi.fn(({ scale }: { scale: number }) => ({
        width: 4 * (scale / VISUAL_DIFF_SCALE),
        height: 4 * (scale / VISUAL_DIFF_SCALE),
      }))
      const getViewportB = vi.fn(({ scale }: { scale: number }) => ({
        width: 5 * (scale / VISUAL_DIFF_SCALE),
        height: 4 * (scale / VISUAL_DIFF_SCALE),
      }))

      const docA = {
        numPages: 1,
        getPage: vi.fn(async () => ({
          getViewport: getViewportA,
          render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
        })),
      } as unknown as PDFDocumentProxy

      const docB = {
        numPages: 1,
        getPage: vi.fn(async () => ({
          getViewport: getViewportB,
          render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
        })),
      } as unknown as PDFDocumentProxy

      const result = await renderClientVisualDiff(docA, docB, 0, 0)

      expect(getViewportA).toHaveBeenCalledWith({ scale: VISUAL_DIFF_SCALE })
      expect(getViewportB).toHaveBeenCalledWith({ scale: VISUAL_DIFF_SCALE })
      // 1 changed pixel out of combined 5x4 = 20 pixels => 5.00%
      expect(result.percent).toBe(5)
      expect(result.blob.type).toBe('image/png')
      // Page A was narrower (4 vs 5), so it was padded with white and clipped to (4, 4).
      expect(canvases[0].fillRect).toHaveBeenCalledWith(0, 0, 5, 4)
      expect(canvases[0].clip).toHaveBeenCalledTimes(1)
      // All temporary canvases were released in finally.
      expect(canvases[0].width).toBe(0)
      expect(canvases[1].width).toBe(0)
      expect(canvases[2].width).toBe(0)
    } finally {
      createElementSpy.mockRestore()
    }
  })

  it('rejects before allocating canvases when a page exceeds canvas safety limits', async () => {
    const createElementSpy = vi.spyOn(document, 'createElement')

    const oversizedDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: () => ({ width: MAX_VISUAL_DIMENSION + 10, height: 100 }),
        render: vi.fn(),
      })),
    } as unknown as PDFDocumentProxy

    try {
      await expect(renderClientVisualDiff(oversizedDoc, oversizedDoc, 0, 0)).rejects.toBeInstanceOf(
        VisualDiffCanvasLimitError,
      )
      expect(createElementSpy).not.toHaveBeenCalledWith('canvas')
    } finally {
      createElementSpy.mockRestore()
    }
  })
})
