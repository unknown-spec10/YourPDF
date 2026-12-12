import type { PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist'

/**
 * One place to point PDF.js at the worker.
 *
 * `scripts/copy-pdf-worker.mjs` copies the worker from `node_modules` into `public/` after
 * install. Every viewer and hook loads PDF.js through `loadPdfjs()` so the ~440 KB bundle stays
 * dynamically split until needed and always uses the same worker URL.
 */
export const PDF_WORKER_SRC = '/pdf.worker.min.mjs'

export type PdfjsModule = typeof import('pdfjs-dist')

let pdfjsPromise: Promise<PdfjsModule> | null = null

/**
 * Lazily import `pdfjs-dist` once and configure `GlobalWorkerOptions.workerSrc`.
 * The promise is cached so multiple viewers or concurrent document loads share one fetch.
 */
export function loadPdfjs(): Promise<PdfjsModule> {
  // Reset the cached promise on failure (from #25's loader): a transient chunk
  // load error must not brick every preview until a full page reload.
  pdfjsPromise ??= import('pdfjs-dist')
    .then((module) => {
      module.GlobalWorkerOptions.workerSrc = PDF_WORKER_SRC
      return module
    })
    .catch((err) => {
      pdfjsPromise = null
      throw err
    })
  return pdfjsPromise
}

export interface RenderPdfPageOptions {
  /** Maximum device pixel ratio multiplier (uncapped when omitted). */
  maxDpr?: number
  /** Maximum canvas backing-store pixels along the capped axis (uncapped when omitted). */
  maxPixels?: number
  /** Which viewport dimension(s) `maxPixels` caps: `'width'` or `'both'` (default `'both'`). */
  pixelCapAxis?: 'width' | 'both'
}

/**
 * Size a canvas for crisp HiDPI rendering and start `page.render(...)`, returning the `RenderTask`
 * so callers can await paint (e.g. before building a `TextLayer`) or cancel on cleanup.
 */
export function renderPdfPageToCanvas(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  viewport: PageViewport,
  options: RenderPdfPageOptions = {},
): RenderTask | null {
  const { maxDpr, maxPixels, pixelCapAxis = 'both' } = options
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  let ratio = maxDpr !== undefined ? Math.min(dpr, maxDpr) : dpr
  if (maxPixels !== undefined) {
    const axisSize =
      pixelCapAxis === 'width'
        ? Math.max(viewport.width, 1)
        : Math.max(viewport.width, viewport.height, 1)
    ratio = Math.min(ratio, maxPixels / axisSize)
  }

  canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
  canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
  canvas.style.width = `${viewport.width}px`
  canvas.style.height = `${viewport.height}px`

  const context = canvas.getContext('2d')
  if (!context) return null

  return page.render({
    canvas,
    canvasContext: context,
    viewport,
    transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
  })
}

/** Returns true when a PDF.js render rejection is an expected cancellation. */
export function isRenderCancelledError(error: unknown): boolean {
  return (error as { name?: string } | null | undefined)?.name === 'RenderingCancelledException'
}

