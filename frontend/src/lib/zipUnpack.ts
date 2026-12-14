import { MAX_CLIENT_UNZIP_BYTES } from '@/lib/limits'

export interface UnpackedZipEntry {
  /** Original path inside the ZIP archive. */
  path: string
  /** Basename without directory prefix (e.g. `page_1.pdf`). */
  name: string
  /** Inferred MIME type from the entry extension, or `application/octet-stream`. */
  mimeType: string
  /** Detached copy of the uncompressed entry bytes. */
  bytes: Uint8Array<ArrayBuffer>
  size: number
}

export type UnpackZipFailureReason =
  | 'compressed-too-large'
  | 'uncompressed-too-large'
  | 'too-many-entries'
  | 'corrupt'

export type UnpackZipResult =
  | {
      ok: true
      entries: UnpackedZipEntry[]
      totalUncompressedBytes: number
      /** Non-ignored entries excluded by `filterEntry` (still counted before decompression). */
      skippedCount: number
    }
  | {
      ok: false
      reason: UnpackZipFailureReason
      message: string
    }

export interface UnpackZipOptions {
  /** Maximum allowed compressed AND uncompressed byte total. Defaults to MAX_CLIENT_UNZIP_BYTES. */
  maxBytes?: number
  /** Optional predicate to select which entry paths to extract. */
  filterEntry?: (entryPath: string) => boolean
  /** Maximum number of included entries, enforced from entry headers before decompression. */
  maxEntries?: number
}

const ENTRY_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  md: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
}

export function zipEntryBaseName(entryName: string): string {
  const parts = entryName.split('/')
  return parts[parts.length - 1] || entryName
}

export function inferZipEntryMime(entryName: string): string {
  const ext = zipEntryBaseName(entryName).split('.').pop()?.toLowerCase() ?? ''
  return ENTRY_MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

function isIgnoredZipEntry(entryName: string): boolean {
  if (!entryName || entryName.endsWith('/')) return true
  if (entryName.startsWith('__MACOSX/')) return true
  const base = zipEntryBaseName(entryName)
  return base.startsWith('._')
}

export function isZipBlob(blob: Blob | null | undefined, fileName?: string | null): boolean {
  if (!blob) return false
  if ((fileName ?? '').toLowerCase().endsWith('.zip')) return true
  const mime = (blob.type || '').toLowerCase()
  return mime === 'application/zip' || mime === 'application/x-zip-compressed'
}

/**
 * Unpack a ZIP archive in the browser using dynamic `import('fflate')` with `unzipSync`
 * fallback when Web Workers are unavailable. Enforces `maxBytes` (default 50 MB) on BOTH
 * compressed and uncompressed totals before materializing entry arrays.
 */
export async function unpackZipEntries(
  blob: Blob,
  options: UnpackZipOptions = {},
): Promise<UnpackZipResult> {
  const maxBytes = options.maxBytes ?? MAX_CLIENT_UNZIP_BYTES
  const filterEntry = options.filterEntry

  if (blob.size > maxBytes) {
    return {
      ok: false,
      reason: 'compressed-too-large',
      message: `ZIP archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB in-browser unpacking limit.`,
    }
  }

  const shouldInclude = (name: string): boolean => {
    if (isIgnoredZipEntry(name)) return false
    return filterEntry ? filterEntry(name) : true
  }

  try {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const fflate = await import('fflate')

    // Bound the uncompressed total before decompressing: fflate's filter sees each
    // entry's originalSize and skips entries once the budget is exceeded. The same
    // filter (with counters reset) guards the synchronous fallback path.
    let unpackedBytes = 0
    let unpackedOverLimit = false
    let includedEntries = 0
    let skippedEntries = 0
    let tooManyEntries = false
    const maxEntries = options.maxEntries
    const resetCounters = () => {
      unpackedBytes = 0
      unpackedOverLimit = false
      includedEntries = 0
      skippedEntries = 0
      tooManyEntries = false
    }
    const unzipOptions = {
      filter: (file: { name: string; originalSize: number }) => {
        if (isIgnoredZipEntry(file.name)) return false
        if (filterEntry && !filterEntry(file.name)) {
          skippedEntries += 1
          return false
        }
        includedEntries += 1
        if (maxEntries !== undefined && includedEntries > maxEntries) tooManyEntries = true
        unpackedBytes += file.originalSize
        if (unpackedBytes > maxBytes) unpackedOverLimit = true
        return !unpackedOverLimit && !tooManyEntries
      },
    }

    let unzipped: Record<string, Uint8Array>
    try {
      unzipped = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
        fflate.unzip(bytes, unzipOptions, (err, data) => {
          if (err) reject(err)
          else resolve(data)
        })
      })
    } catch {
      resetCounters()
      unzipped = fflate.unzipSync(bytes, unzipOptions)
    }

    if (tooManyEntries) {
      return {
        ok: false,
        reason: 'too-many-entries',
        message: `ZIP archive contains more than ${maxEntries} files that can be opened in another tool.`,
      }
    }

    if (unpackedOverLimit) {
      return {
        ok: false,
        reason: 'uncompressed-too-large',
        message: `ZIP archive expands beyond the ${Math.round(maxBytes / (1024 * 1024))} MB in-browser unpacking limit.`,
      }
    }

    const entryNames = Object.keys(unzipped)
      .filter(shouldInclude)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))

    let totalUncompressedBytes = 0
    const entries: UnpackedZipEntry[] = []
    for (const path of entryNames) {
      const raw = unzipped[path]
      if (!raw) continue
      totalUncompressedBytes += raw.byteLength
      if (totalUncompressedBytes > maxBytes) {
        return {
          ok: false,
          reason: 'uncompressed-too-large',
          message: `ZIP archive expands beyond the ${Math.round(maxBytes / (1024 * 1024))} MB in-browser unpacking limit.`,
        }
      }
      const copy = new Uint8Array(raw.byteLength)
      copy.set(raw)
      entries.push({
        path,
        name: zipEntryBaseName(path),
        mimeType: inferZipEntryMime(path),
        bytes: copy,
        size: copy.byteLength,
      })
    }

    return { ok: true, entries, totalUncompressedBytes, skippedCount: skippedEntries }
  } catch {
    return {
      ok: false,
      reason: 'corrupt',
      message: 'Could not unpack the ZIP archive in your browser.',
    }
  }
}
