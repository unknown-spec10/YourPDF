/**
 * Output file naming, mirrored from `backend/app/tasks/common.py`.
 *
 * Every download is `<operation>_<input stem><extension>`: `merged_quarterly.pdf`,
 * `compressed_scan.pdf`, `images_photo-set.zip`. The server sets the real
 * `Content-Disposition`; this helper keeps previews and client-side labels in agreement instead
 * of re-deriving the old suffix names on each page.
 */
/**
 * Sanitize a user-supplied filename stem by replacing unsafe path/control characters
 * and stripping leading/trailing dots and whitespace.
 */
export function sanitizeFileStem(raw: string, fallback = 'document'): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, '_')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 100)
  return cleaned || fallback
}

/**
 * Split a filename into its editable stem and locked extension (including the leading dot).
 */
export function splitFileName(
  name?: string | null,
  fallbackStem = 'document',
  fallbackExtension = '',
): { stem: string; extension: string } {
  const leaf = (name ?? '').split(/[\\/]/).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  if (dot > 0 && dot < leaf.length - 1) {
    return {
      stem: leaf.slice(0, dot),
      extension: leaf.slice(dot),
    }
  }
  return {
    stem: leaf || fallbackStem,
    extension: fallbackExtension,
  }
}

/**
 * Build a safe output filename from a user-edited stem and a locked extension.
 * If the user typed the extension again at the end of the stem, it is not duplicated.
 */
export function buildEditedFileName(
  editedStem: string,
  extension: string,
  fallbackStem = 'document',
): string {
  const trimmed = editedStem.trim()
  const withoutDupExt =
    extension &&
    trimmed.length > extension.length &&
    trimmed.toLowerCase().endsWith(extension.toLowerCase())
      ? trimmed.slice(0, -extension.length)
      : trimmed
  const safeStem = sanitizeFileStem(withoutDupExt, sanitizeFileStem(fallbackStem, 'document'))
  return `${safeStem}${extension}`
}

const MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
}

/**
 * Resolve a file extension (including the leading dot) from a MIME type header or Blob type.
 * Strips parameters (e.g. `; charset=utf-8`), trims whitespace, and normalizes case.
 */
export function extensionFromMime(mimeType?: string | null, fallback = ''): string {
  const normalized = (mimeType ?? '').split(';')[0].trim().toLowerCase()
  return Object.hasOwn(MIME_EXTENSIONS, normalized) ? MIME_EXTENSIONS[normalized] : fallback
}

export function outputFileName(
  operation: string,
  originalName?: string | null,
  extension = '.pdf',
): string {
  const leaf = (originalName ?? '').split(/[\\/]/).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  const rawStem = dot > 0 ? leaf.slice(0, dot) : leaf
  const stem = sanitizeFileStem(rawStem, 'document')
  return `${operation}_${stem}${extension}`
}
