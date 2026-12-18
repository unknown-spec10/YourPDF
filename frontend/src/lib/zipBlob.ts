/**
 * Lightweight, dependency-free ZIP blob check.
 *
 * Kept separate from `@/lib/zipUnpack` so `ToolShell` can detect ZIP results without
 * pulling the Central Directory parser into the initial tool bundle.
 */
export function isZipBlob(blob: Blob | null | undefined, fileName?: string | null): boolean {
  if (!blob) return false
  if ((fileName ?? '').toLowerCase().endsWith('.zip')) return true
  const mime = (blob.type || '').toLowerCase()
  return mime === 'application/zip' || mime === 'application/x-zip-compressed'
}
