import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'

/**
 * Client-side pixel-level page diff for Compare -> Visual Diff mode.
 *
 * Mirrors `backend/app/tasks/pdf/compare/visual.py` so pages rendered locally
 * with the already-loaded PDF.js documents match the server output semantics:
 * 150 DPI rendering, white padding for mismatched page dimensions, max RGB
 * channel delta > 25, dimmed grayscale composite, terracotta highlight fill,
 * 1 px 4-connected dark charcoal contour, and rounded changed-pixel percentage.
 *
 * Parity tolerance: semantics match, but PDF.js rasterization (anti-aliasing,
 * rounding) differs from MuPDF's, so the same page pair can report a slightly
 * different percent here than via the server fallback. Results are
 * self-consistent within the client path.
 */

export const VISUAL_DIFF_DPI = 150
export const VISUAL_DIFF_SCALE = VISUAL_DIFF_DPI / 72
export const CHANGE_THRESHOLD = 25
export const CHANGE_COLOR = [212, 101, 55] as const // --accent-signal (terracotta)
export const CONTOUR_COLOR = [31, 33, 31] as const // --foreground (1 px dark charcoal)
export const MAX_VISUAL_PIXELS = 25_000_000
export const MAX_VISUAL_DIMENSION = 16_384
export const DEFAULT_VISUAL_CACHE_LIMIT = 20
/** Retained-PNG budget for the session cache, on top of the entry-count limit. */
export const DEFAULT_VISUAL_CACHE_MAX_BYTES = 100 * 1024 * 1024

const CHUNK_ROWS = 64
const TIME_SLICE_MS = 8

export class VisualDiffAbortError extends Error {
  constructor() {
    super('Visual diff cancelled')
    this.name = 'AbortError'
  }
}

export class VisualDiffCanvasLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VisualDiffCanvasLimitError'
  }
}

export interface VisualDiffEntry {
  url: string
  percent: number
  /** PNG blob size in bytes, when known; feeds the cache byte budget. */
  size?: number
}

export interface VisualDiffPixelResult {
  output: Uint8ClampedArray
  percent: number
}

export interface VisualDiffRenderResult {
  blob: Blob
  percent: number
}

/**
 * Bounded in-memory LRU cache for Visual Diff object URLs.
 *
 * Evicts the least-recently-used entry when either the entry count or the retained
 * byte budget is exceeded (a single entry larger than the whole budget is kept —
 * evicting it would revoke the URL the page is displaying) and revokes its object
 * URL immediately so browser memory stays bounded.
 */
export class VisualDiffCache {
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly entries = new Map<string, VisualDiffEntry>()
  private totalBytes = 0

  constructor(
    maxEntries = DEFAULT_VISUAL_CACHE_LIMIT,
    maxBytes = DEFAULT_VISUAL_CACHE_MAX_BYTES,
  ) {
    this.maxEntries = Math.max(1, maxEntries)
    this.maxBytes = Math.max(0, maxBytes)
  }

  get size(): number {
    return this.entries.size
  }

  get(key: string): VisualDiffEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    // Promote to most-recently-used.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(key: string, entry: VisualDiffEntry): void {
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.url !== entry.url) {
        URL.revokeObjectURL(existing.url)
      }
      this.totalBytes -= existing.size ?? 0
      this.entries.delete(key)
    }
    this.entries.set(key, entry)
    this.totalBytes += entry.size ?? 0

    while (
      this.entries.size > 1 &&
      (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (evicted) {
        this.totalBytes -= evicted.size ?? 0
        URL.revokeObjectURL(evicted.url)
      }
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      URL.revokeObjectURL(entry.url)
    }
    this.entries.clear()
    this.totalBytes = 0
  }
}

/**
 * Enforce canvas dimension and total pixel limits matching the backend
 * (`MAX_VISUAL_DIMENSION` and `MAX_VISUAL_PIXELS`) before allocating buffers.
 */
export function validateVisualCanvasSize(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new VisualDiffCanvasLimitError('Invalid page dimensions for visual diff.')
  }
  if (
    width > MAX_VISUAL_DIMENSION ||
    height > MAX_VISUAL_DIMENSION ||
    width * height > MAX_VISUAL_PIXELS
  ) {
    throw new VisualDiffCanvasLimitError(
      'This page exceeds the browser canvas safety limit for 150 DPI visual diff.',
    )
  }
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new VisualDiffAbortError()
  }
}

/**
 * Compute the dimmed grayscale + terracotta + 1 px dark charcoal contour RGBA
 * buffer in chunked asynchronous slices so typing and navigation stay responsive.
 */
export async function computeVisualDiffPixels(
  dataA: Uint8ClampedArray,
  dataB: Uint8ClampedArray,
  width: number,
  height: number,
  options: { signal?: AbortSignal; chunkRows?: number } = {},
): Promise<VisualDiffPixelResult> {
  const { signal, chunkRows = CHUNK_ROWS } = options
  validateVisualCanvasSize(width, height)

  const totalPixels = width * height
  const expectedLength = totalPixels * 4
  if (dataA.length < expectedLength || dataB.length < expectedLength) {
    throw new Error('Pixel buffer is smaller than the declared dimensions.')
  }

  checkAborted(signal)

  const changed = new Uint8Array(totalPixels)
  const output = new Uint8ClampedArray(expectedLength)
  let changedCount = 0

  // Pass 1: detect changed pixels (max RGB delta > 25) and write dimmed grayscale base.
  let sliceStart = nowMs()
  for (let startY = 0; startY < height; startY += chunkRows) {
    checkAborted(signal)
    const endY = Math.min(height, startY + chunkRows)
    for (let y = startY; y < endY; y++) {
      let i = y * width
      let p = i * 4
      const rowEnd = i + width
      for (; i < rowEnd; i++, p += 4) {
        const rA = dataA[p]
        const gA = dataA[p + 1]
        const bA = dataA[p + 2]
        const rB = dataB[p]
        const gB = dataB[p + 1]
        const bB = dataB[p + 2]

        const dr = rA > rB ? rA - rB : rB - rA
        const dg = gA > gB ? gA - gB : gB - gA
        const db = bA > bB ? bA - bB : bB - bA
        const maxDelta = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db

        if (maxDelta > CHANGE_THRESHOLD) {
          changed[i] = 1
          changedCount += 1
        }

        const gray =
          (rA * 0.299 + gA * 0.587 + bA * 0.114 + rB * 0.299 + gB * 0.587 + bB * 0.114) * 0.5
        const rawDimmed = Math.trunc(gray * 0.45 + 100.0)
        const dimmed = rawDimmed < 0 ? 0 : rawDimmed > 255 ? 255 : rawDimmed
        output[p] = dimmed
        output[p + 1] = dimmed
        output[p + 2] = dimmed
        output[p + 3] = 255
      }
    }

    if (endY < height && nowMs() - sliceStart >= TIME_SLICE_MS) {
      await yieldToMainThread()
      sliceStart = nowMs()
    }
  }

  const percent = Math.round((changedCount / totalPixels) * 10_000) / 100

  if (changedCount === 0) {
    checkAborted(signal)
    return { output, percent }
  }

  // Pass 2: apply terracotta fill to changed pixels and 1 px 4-connected charcoal contour.
  const [cr, cg, cb] = CHANGE_COLOR
  const [kr, kg, kb] = CONTOUR_COLOR
  sliceStart = nowMs()
  for (let startY = 0; startY < height; startY += chunkRows) {
    checkAborted(signal)
    const endY = Math.min(height, startY + chunkRows)
    for (let y = startY; y < endY; y++) {
      const hasUp = y > 0
      const hasDown = y + 1 < height
      const rowOffset = y * width
      for (let x = 0; x < width; x++) {
        const i = rowOffset + x
        const p = i * 4
        if (changed[i] === 1) {
          output[p] = cr
          output[p + 1] = cg
          output[p + 2] = cb
          output[p + 3] = 255
        } else if (
          (hasUp && changed[i - width] === 1) ||
          (hasDown && changed[i + width] === 1) ||
          (x > 0 && changed[i - 1] === 1) ||
          (x + 1 < width && changed[i + 1] === 1)
        ) {
          output[p] = kr
          output[p + 1] = kg
          output[p + 2] = kb
          output[p + 3] = 255
        }
      }
    }

    if (endY < height && nowMs() - sliceStart >= TIME_SLICE_MS) {
      await yieldToMainThread()
      sliceStart = nowMs()
    }
  }

  checkAborted(signal)
  return { output, percent }
}

async function renderPageToCanvas(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  pageWidth: number,
  pageHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  scale: number,
  signal?: AbortSignal,
): Promise<Uint8ClampedArray> {
  checkAborted(signal)

  canvas.width = canvasWidth
  canvas.height = canvasHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.')
  }

  // White background + white padding for mismatched page dimensions (matches PyMuPDF alpha=False).
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvasWidth, canvasHeight)

  const clipped = pageWidth < canvasWidth || pageHeight < canvasHeight
  if (clipped) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, pageWidth, pageHeight)
    ctx.clip()
  }

  const viewport = page.getViewport({ scale })
  let renderTask: RenderTask | null = null
  const onAbort = () => {
    try {
      renderTask?.cancel()
    } catch {
      // Best-effort cancellation.
    }
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    renderTask = page.render({ canvas, viewport })
    await renderTask.promise
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (clipped) {
      ctx.restore()
    }
  }

  checkAborted(signal)
  return ctx.getImageData(0, 0, canvasWidth, canvasHeight).data
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob)
      } else {
        reject(new Error('Failed to encode visual diff PNG.'))
      }
    }, 'image/png')
  })
}

/**
 * Render a single page pair locally using the two already-loaded PDF.js documents.
 *
 * Throws on invalid/unloaded documents, canvas limit violations, or rendering errors
 * so the caller can automatically fall back to `/api/v1/compare/visual`.
 */
export async function renderClientVisualDiff(
  docA: PDFDocumentProxy,
  docB: PDFDocumentProxy,
  pageA: number,
  pageB: number,
  signal?: AbortSignal,
): Promise<VisualDiffRenderResult> {
  checkAborted(signal)

  if (typeof docA?.getPage !== 'function' || typeof docB?.getPage !== 'function') {
    throw new Error('PDF.js documents are not ready for client-side visual diff.')
  }
  if (
    pageA < 0 ||
    pageB < 0 ||
    (typeof docA.numPages === 'number' && pageA >= docA.numPages) ||
    (typeof docB.numPages === 'number' && pageB >= docB.numPages)
  ) {
    throw new Error('Requested page index is out of bounds.')
  }

  const [pdfPageA, pdfPageB] = await Promise.all([
    docA.getPage(pageA + 1),
    docB.getPage(pageB + 1),
  ])
  checkAborted(signal)

  const viewportA = pdfPageA.getViewport({ scale: VISUAL_DIFF_SCALE })
  const viewportB = pdfPageB.getViewport({ scale: VISUAL_DIFF_SCALE })

  const widthA = Math.ceil(viewportA.width)
  const heightA = Math.ceil(viewportA.height)
  const widthB = Math.ceil(viewportB.width)
  const heightB = Math.ceil(viewportB.height)
  const width = Math.max(widthA, widthB)
  const height = Math.max(heightA, heightB)

  // Validate individual and combined padded sizes before allocating any canvas buffers.
  validateVisualCanvasSize(widthA, heightA)
  validateVisualCanvasSize(widthB, heightB)
  validateVisualCanvasSize(width, height)

  const canvasA = document.createElement('canvas')
  const canvasB = document.createElement('canvas')
  const outCanvas = document.createElement('canvas')

  try {
    const dataA = await renderPageToCanvas(
      pdfPageA,
      canvasA,
      widthA,
      heightA,
      width,
      height,
      VISUAL_DIFF_SCALE,
      signal,
    )
    const dataB = await renderPageToCanvas(
      pdfPageB,
      canvasB,
      widthB,
      heightB,
      width,
      height,
      VISUAL_DIFF_SCALE,
      signal,
    )

    // Release source canvas backing stores early before computing the diff.
    canvasA.width = 0
    canvasA.height = 0
    canvasB.width = 0
    canvasB.height = 0

    const { output, percent } = await computeVisualDiffPixels(dataA, dataB, width, height, {
      signal,
    })

    checkAborted(signal)

    outCanvas.width = width
    outCanvas.height = height
    const outCtx = outCanvas.getContext('2d')
    if (!outCtx) {
      throw new Error('Canvas 2D context is unavailable for output encoding.')
    }
    const imageData = outCtx.createImageData(width, height)
    imageData.data.set(output)
    outCtx.putImageData(imageData, 0, 0)

    const blob = await canvasToPngBlob(outCanvas)
    checkAborted(signal)
    return { blob, percent }
  } finally {
    canvasA.width = 0
    canvasA.height = 0
    canvasB.width = 0
    canvasB.height = 0
    outCanvas.width = 0
    outCanvas.height = 0
  }
}
