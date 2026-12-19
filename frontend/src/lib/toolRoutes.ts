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
  '/bookmarks',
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

export type KnownToolRoute = (typeof KNOWN_TOOL_ROUTES)[number]

export interface ToolRouteSummary {
  href: string
  name: string
}

/**
 * Icon-free mapping of every standalone tool route to its display name.
 * Parity with `TOOLS` in `@/lib/tools` is enforced by `tool-catalog.test.ts`.
 */
export const KNOWN_TOOL_ROUTE_NAMES: Readonly<Record<KnownToolRoute, string>> = {
  // PDF suite
  '/merge': 'Merge PDF',
  '/split': 'Split PDF',
  '/compress': 'Compress PDF',
  '/repair': 'Repair PDF',
  '/pdf-to-images': 'PDF to Images',
  '/images-to-pdf': 'Images to PDF',
  '/extract-text': 'Extract Text',
  '/pdf-to-markdown': 'PDF to Markdown',
  '/compare': 'Compare PDF',
  '/markdown-to-pdf': 'Markdown to PDF',
  '/html-to-pdf': 'HTML to PDF',
  '/pdf-to-docx': 'PDF to Word',
  '/pdf-to-xlsx': 'PDF to Excel',
  '/pdf-to-pptx': 'PDF to PPT',
  '/redact': 'True Redact',
  '/metadata': 'Edit Metadata',
  '/protect': 'Protect PDF',
  '/flatten': 'Flatten PDF',
  '/unlock': 'Unlock PDF',
  '/rotate': 'Rotate PDF',
  '/crop-pdf': 'Crop PDF',
  '/organize': 'Organize PDF',
  '/bookmarks': 'Edit Bookmarks',
  '/nup': 'Multiple Pages per Sheet',
  '/resize-pdf': 'Resize PDF Pages',
  '/watermark': 'Watermark PDF',
  '/add-page-numbers': 'Add Page Numbers',
  '/ocr': 'OCR PDF',
  '/sign': 'Sign PDF',
  '/edit': 'Edit PDF',
  // Image suite
  '/compress-image': 'Compress Image',
  '/resize-image': 'Resize Image',
  '/crop-image': 'Crop Image',
  '/convert-image': 'Convert Image',
  '/rotate-image': 'Rotate Image',
  '/watermark-image': 'Watermark Image',
  '/image-metadata': 'Image Metadata',
  // Office suite
  '/merge-docx': 'Merge Word',
  '/docx-to-pdf': 'Word to PDF',
  '/docx-to-images': 'Word to Images',
  '/xlsx-to-pdf': 'Excel to PDF',
  '/pptx-to-pdf': 'PPT to PDF',
  '/pptx-to-images': 'PPT to Images',
  '/merge-pptx': 'Merge PPT',
}

export const WORKFLOWS_ROUTE_INFO: ToolRouteSummary = {
  href: '/workflows',
  name: 'Custom Workflows',
}

/**
 * Tools whose backend endpoint enforces the 30 MB aggregate upload cap
 * (`validate_total_size`): merge, images-to-pdf, office merges, sign, compare, workflows.
 * Batch chaining must not silently truncate file sets over the cap for these targets.
 */
export const AGGREGATE_TOOL_HREFS: ReadonlySet<string> = new Set([
  '/merge',
  '/images-to-pdf',
  '/merge-docx',
  '/merge-pptx',
  '/sign',
  '/compare',
  '/workflows',
])

/** Normalize an internal route by stripping trailing slashes (e.g. `/compress/` -> `/compress`). */
export function normalizeToolRoute(route: string): string {
  return route.trim().replace(/\/+$/, '') || '/'
}

/**
 * Validate a `returnTo` route against the known internal tool catalog, excluding `excludeRoute`
 * (defaults to `/unlock`). Rejects external URLs, protocol-relative paths, query strings,
 * hashes, and unknown routes to prevent open redirects.
 */
export function resolveReturnTool(
  returnTo: string | null | undefined,
  excludeRoute = '/unlock',
): ToolRouteSummary | null {
  if (!returnTo) return null
  const trimmed = returnTo.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\')
  ) {
    return null
  }
  const normalized = normalizeToolRoute(trimmed)
  if (normalized === normalizeToolRoute(excludeRoute)) return null
  if (normalized === WORKFLOWS_ROUTE_INFO.href) return WORKFLOWS_ROUTE_INFO
  if (KNOWN_TOOL_ROUTE_SET.has(normalized)) {
    const href = normalized as KnownToolRoute
    return { href, name: KNOWN_TOOL_ROUTE_NAMES[href] }
  }
  return null
}

/** Build the `/unlock` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildUnlockHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/unlock')
  if (!tool) return '/unlock'
  return `/unlock?returnTo=${encodeURIComponent(tool.href)}`
}

/** Build the `/repair` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildRepairHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/repair')
  if (!tool) return '/repair'
  return `/repair?returnTo=${encodeURIComponent(tool.href)}`
}

/** Build the `/ocr` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildOcrHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/ocr')
  if (!tool) return '/ocr'
  return `/ocr?returnTo=${encodeURIComponent(tool.href)}`
}
