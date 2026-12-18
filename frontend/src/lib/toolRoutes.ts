/**
 * Lightweight, icon-free list of standalone tool routes matching `TOOLS` in `@/lib/tools`.
 *
 * Kept separate from `@/lib/tools` so `Navbar` can check active tool routes without pulling
 * the full `lucide-react` icon set into the initial header bundle. Parity with `TOOLS` is
 * enforced by `tool-catalog.test.ts`.
 */
export const KNOWN_TOOL_ROUTES = [
  // PDF suite
  '/merge',
  '/split',
  '/compress',
  '/repair',
  '/pdf-to-images',
  '/images-to-pdf',
  '/extract-text',
  '/pdf-to-markdown',
  '/compare',
  '/markdown-to-pdf',
  '/html-to-pdf',
  '/pdf-to-docx',
  '/pdf-to-xlsx',
  '/pdf-to-pptx',
  '/redact',
  '/metadata',
  '/protect',
  '/flatten',
  '/unlock',
  '/rotate',
  '/crop-pdf',
  '/organize',
  '/nup',
  '/resize-pdf',
  '/watermark',
  '/add-page-numbers',
  '/ocr',
  '/sign',
  '/edit',
  // Image suite
  '/compress-image',
  '/resize-image',
  '/crop-image',
  '/convert-image',
  '/rotate-image',
  '/watermark-image',
  '/image-metadata',
  // Office suite
  '/merge-docx',
  '/docx-to-pdf',
  '/docx-to-images',
  '/xlsx-to-pdf',
  '/pptx-to-pdf',
  '/pptx-to-images',
  '/merge-pptx',
] as const

export const KNOWN_TOOL_ROUTE_SET: ReadonlySet<string> = new Set(KNOWN_TOOL_ROUTES)
