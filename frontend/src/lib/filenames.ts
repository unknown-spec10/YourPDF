/**
 * Output file naming, mirrored from `backend/app/tasks/common.py`.
 *
 * Every download is `<operation>_<input stem><extension>`: `merged_quarterly.pdf`,
 * `compressed_scan.pdf`, `images_photo-set.zip`. The server sets the real
 * `Content-Disposition`; this helper keeps previews and client-side labels in agreement instead
 * of re-deriving the old suffix names on each page.
 */
export function outputFileName(
  operation: string,
  originalName?: string | null,
  extension = '.pdf',
): string {
  const leaf = (originalName ?? '').split(/[\\/]/).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  const rawStem = dot > 0 ? leaf.slice(0, dot) : leaf
  const stem =
    rawStem
      .replace(/[\u0000-\u001f\u007f"\\/]+/g, '_')
      .replace(/^[ .]+|[ .]+$/g, '')
      .slice(0, 100) || 'document'
  return `${operation}_${stem}${extension}`
}
