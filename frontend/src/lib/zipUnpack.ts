import { MAX_CLIENT_UNZIP_BYTES } from '@/lib/limits'

export interface ZipEntryMetadata {
  /** Original path inside the ZIP archive. */
  path: string
  /** Basename without directory prefix (e.g. `page_1.pdf`). */
  name: string
  /** Inferred MIME type from the entry extension, or `application/octet-stream`. */
  mimeType: string
  /** Uncompressed size in bytes reported by the ZIP Central Directory header. */
  size: number
}

export interface UnpackedZipEntry extends ZipEntryMetadata {
  /** Uncompressed entry bytes backed by an ArrayBuffer (zero-copy when already full-buffer). */
  bytes: Uint8Array<ArrayBuffer>
}

export type UnpackZipFailureReason =
  | 'compressed-too-large'
  | 'uncompressed-too-large'
  | 'too-many-entries'
  | 'corrupt'

export type InspectZipManifestResult =
  | {
      ok: true
      entries: ZipEntryMetadata[]
      totalUncompressedBytes: number
      /** Non-ignored entries excluded by `filterEntry` (still counted from headers). */
      skippedCount: number
    }
  | {
      ok: false
      reason: UnpackZipFailureReason
      message: string
    }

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

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CD_ENTRY_SIGNATURE = 0x02014b50
const EOCD_MIN_SIZE = 22
const MAX_ZIP_COMMENT_SIZE = 0xffff
const ZIP64_LOCATOR_SIZE = 20
const ZIP64_EOCD_MIN_SIZE = 56
const UTF8_FILENAME_FLAG = 0x0800
const ZIP64_EXTRA_FIELD_ID = 0x0001

const utf8Decoder = new TextDecoder('utf-8')
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

function decodeZipEntryName(bytes: Uint8Array, isUtf8: boolean): string {
  if (isUtf8) return utf8Decoder.decode(bytes)
  try {
    return utf8FatalDecoder.decode(bytes)
  } catch {
    let out = ''
    for (let i = 0; i < bytes.byteLength; i += 1) {
      out += String.fromCharCode(bytes[i])
    }
    return out
  }
}

function toSafeNumber(value: bigint): number | null {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null
}

async function readBlobSlice(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer())
}

function compareEntryPaths(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

function corruptResult(message = 'Could not unpack the ZIP archive in your browser.'): {
  ok: false
  reason: 'corrupt'
  message: string
} {
  return { ok: false, reason: 'corrupt', message }
}

/**
 * Inspect a ZIP archive's Central Directory headers using targeted `blob.slice()` reads
 * without decompressing any payloads or calling `blob.arrayBuffer()` on the full archive.
 * Supports standard ZIP and ZIP64 headers, UTF-8 filename flags, and archive comments.
 */
export async function inspectZipManifest(
  blob: Blob,
  options: UnpackZipOptions = {},
): Promise<InspectZipManifestResult> {
  const maxBytes = options.maxBytes ?? MAX_CLIENT_UNZIP_BYTES
  const filterEntry = options.filterEntry
  const maxEntries = options.maxEntries

  if (blob.size > maxBytes) {
    return {
      ok: false,
      reason: 'compressed-too-large',
      message: `ZIP archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB in-browser unpacking limit.`,
    }
  }

  if (blob.size < EOCD_MIN_SIZE) {
    return corruptResult()
  }

  try {
    const maxTailBytes = EOCD_MIN_SIZE + MAX_ZIP_COMMENT_SIZE + ZIP64_LOCATOR_SIZE
    const tailStart = Math.max(0, blob.size - maxTailBytes)
    const tailBytes = await readBlobSlice(blob, tailStart, blob.size)
    const tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength)

    let eocdOffset = -1
    for (let pos = tailBytes.byteLength - EOCD_MIN_SIZE; pos >= 0; pos -= 1) {
      if (tailView.getUint32(pos, true) !== EOCD_SIGNATURE) continue
      const commentLen = tailView.getUint16(pos + 20, true)
      if (pos + EOCD_MIN_SIZE + commentLen === tailBytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
    if (eocdOffset < 0) return corruptResult()

    const diskNumber = tailView.getUint16(eocdOffset + 4, true)
    const cdStartDisk = tailView.getUint16(eocdOffset + 6, true)
    const entriesOnDisk = tailView.getUint16(eocdOffset + 8, true)
    let totalEntries = tailView.getUint16(eocdOffset + 10, true)
    let cdSize = tailView.getUint32(eocdOffset + 12, true)
    let cdOffset = tailView.getUint32(eocdOffset + 16, true)
    const eocdAbsOffset = tailStart + eocdOffset

    const needsZip64 =
      diskNumber === 0xffff ||
      cdStartDisk === 0xffff ||
      entriesOnDisk === 0xffff ||
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff

    const hasZip64Locator =
      eocdOffset >= ZIP64_LOCATOR_SIZE &&
      tailView.getUint32(eocdOffset - ZIP64_LOCATOR_SIZE, true) === ZIP64_EOCD_LOCATOR_SIGNATURE

    if (hasZip64Locator) {
      const locatorOffset = eocdOffset - ZIP64_LOCATOR_SIZE
      const zip64EocdDisk = tailView.getUint32(locatorOffset + 4, true)
      const zip64EocdOffsetBig = tailView.getBigUint64(locatorOffset + 8, true)
      const totalDisks = tailView.getUint32(locatorOffset + 16, true)
      const zip64EocdOffset = toSafeNumber(zip64EocdOffsetBig)

      if (
        zip64EocdDisk !== 0 ||
        totalDisks > 1 ||
        zip64EocdOffset === null ||
        zip64EocdOffset < 0 ||
        zip64EocdOffset + ZIP64_EOCD_MIN_SIZE > eocdAbsOffset - ZIP64_LOCATOR_SIZE
      ) {
        return corruptResult()
      }

      const z64Bytes =
        zip64EocdOffset >= tailStart
          ? tailBytes.subarray(
              zip64EocdOffset - tailStart,
              zip64EocdOffset - tailStart + ZIP64_EOCD_MIN_SIZE,
            )
          : await readBlobSlice(blob, zip64EocdOffset, zip64EocdOffset + ZIP64_EOCD_MIN_SIZE)
      if (z64Bytes.byteLength < ZIP64_EOCD_MIN_SIZE) return corruptResult()

      const z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength)
      if (z64View.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) return corruptResult()
      if (z64View.getBigUint64(4, true) < BigInt(44)) return corruptResult()
      if (z64View.getUint32(16, true) !== 0 || z64View.getUint32(20, true) !== 0) {
        return corruptResult()
      }

      const z64TotalEntries = toSafeNumber(z64View.getBigUint64(32, true))
      const z64CdSize = toSafeNumber(z64View.getBigUint64(40, true))
      const z64CdOffset = toSafeNumber(z64View.getBigUint64(48, true))
      if (z64TotalEntries === null || z64CdSize === null || z64CdOffset === null) {
        return corruptResult()
      }
      totalEntries = z64TotalEntries
      cdSize = z64CdSize
      cdOffset = z64CdOffset
    } else if (needsZip64 || diskNumber !== 0 || cdStartDisk !== 0) {
      return corruptResult()
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdAbsOffset) {
      return corruptResult()
    }

    if (cdSize === 0) {
      if (totalEntries !== 0) return corruptResult()
      return { ok: true, entries: [], totalUncompressedBytes: 0, skippedCount: 0 }
    }

    const cdBytes =
      cdOffset >= tailStart && cdOffset + cdSize <= blob.size
        ? tailBytes.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
        : await readBlobSlice(blob, cdOffset, cdOffset + cdSize)
    if (cdBytes.byteLength < cdSize) return corruptResult()

    const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength)

    let pos = 0
    let includedEntries = 0
    let skippedEntries = 0
    let totalUncompressedBytes = 0
    let tooManyEntries = false
    let unpackedOverLimit = false
    const entries: ZipEntryMetadata[] = []

    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdBytes.byteLength) return corruptResult()
      if (cdView.getUint32(pos, true) !== CD_ENTRY_SIGNATURE) return corruptResult()

      const flags = cdView.getUint16(pos + 8, true)
      const uncompressedSize32 = cdView.getUint32(pos + 24, true)
      const fileNameLen = cdView.getUint16(pos + 28, true)
      const extraFieldLen = cdView.getUint16(pos + 30, true)
      const commentLen = cdView.getUint16(pos + 32, true)
      const recordEnd = pos + 46 + fileNameLen + extraFieldLen + commentLen
      if (recordEnd > cdBytes.byteLength) return corruptResult()

      const nameBytes = cdBytes.subarray(pos + 46, pos + 46 + fileNameLen)
      const entryPath = decodeZipEntryName(nameBytes, (flags & UTF8_FILENAME_FLAG) !== 0)

      let originalSize = uncompressedSize32
      if (uncompressedSize32 === 0xffffffff) {
        let extraPos = pos + 46 + fileNameLen
        const extraEnd = extraPos + extraFieldLen
        let foundZip64Size = false
        while (extraPos + 4 <= extraEnd) {
          const headerId = cdView.getUint16(extraPos, true)
          const dataSize = cdView.getUint16(extraPos + 2, true)
          const dataStart = extraPos + 4
          if (dataStart + dataSize > extraEnd) return corruptResult()
          if (headerId === ZIP64_EXTRA_FIELD_ID) {
            if (dataSize < 8) return corruptResult()
            const size64 = cdView.getBigUint64(dataStart, true)
            originalSize = size64 > BigInt(maxBytes) ? maxBytes + 1 : Number(size64)
            foundZip64Size = true
            break
          }
          extraPos = dataStart + dataSize
        }
        if (!foundZip64Size) return corruptResult()
      }

      pos = recordEnd

      if (isIgnoredZipEntry(entryPath)) continue
      if (filterEntry && !filterEntry(entryPath)) {
        skippedEntries += 1
        continue
      }

      // Encrypted entries cannot be unpacked in the browser; don't list them as
      // chainable (this only ever inspects server-generated ZIPs, so this is hardening).
      if ((flags & 0x0001) !== 0) return corruptResult()

      includedEntries += 1
      if (maxEntries !== undefined && includedEntries > maxEntries) tooManyEntries = true
      totalUncompressedBytes += originalSize
      if (totalUncompressedBytes > maxBytes) unpackedOverLimit = true

      if (!tooManyEntries && !unpackedOverLimit) {
        entries.push({
          path: entryPath,
          name: zipEntryBaseName(entryPath),
          mimeType: inferZipEntryMime(entryPath),
          size: originalSize,
        })
      }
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

    entries.sort((a, b) => compareEntryPaths(a.path, b.path))
    return { ok: true, entries, totalUncompressedBytes, skippedCount: skippedEntries }
  } catch {
    return corruptResult()
  }
}

interface SharedZipArchive {
  entriesByPath: Map<string, UnpackedZipEntry>
  allPaths: string[]
  corrupt?: boolean
}

interface SharedZipEntry {
  inFlight: Promise<void> | null
  archive: SharedZipArchive | null
}

const sharedZipCache = new WeakMap<Blob, SharedZipEntry>()

function toEntryBytes(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    raw.buffer instanceof ArrayBuffer &&
    raw.byteOffset === 0 &&
    raw.byteLength === raw.buffer.byteLength
  ) {
    return raw as Uint8Array<ArrayBuffer>
  }
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  return copy
}

function projectCachedArchive(
  archive: SharedZipArchive,
  options: UnpackZipOptions,
  maxBytes: number,
): UnpackZipResult | null {
  if (archive.corrupt) return corruptResult()

  const filterEntry = options.filterEntry
  const maxEntries = options.maxEntries
  let includedEntries = 0
  let skippedCount = 0
  let totalUncompressedBytes = 0
  let tooManyEntries = false
  let unpackedOverLimit = false
  const entries: UnpackedZipEntry[] = []

  for (const path of archive.allPaths) {
    if (filterEntry && !filterEntry(path)) {
      skippedCount += 1
      continue
    }
    includedEntries += 1
    if (maxEntries !== undefined && includedEntries > maxEntries) {
      tooManyEntries = true
    }
    const cached = archive.entriesByPath.get(path)
    if (!cached) {
      if (!tooManyEntries) return null
      continue
    }
    totalUncompressedBytes += cached.size
    if (totalUncompressedBytes > maxBytes) {
      unpackedOverLimit = true
    }
    if (!tooManyEntries && !unpackedOverLimit) {
      entries.push(cached)
    }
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

  entries.sort((a, b) => compareEntryPaths(a.path, b.path))
  return { ok: true, entries, totalUncompressedBytes, skippedCount }
}

/**
 * Unpack a ZIP archive in the browser using dynamic `import('fflate')` with `unzipSync`
 * fallback when Web Workers are unavailable. Enforces `maxBytes` (default 50 MB) on BOTH
 * compressed and uncompressed totals before materializing entry arrays.
 *
 * Results are cached per `Blob` instance in a `WeakMap` with in-flight deduplication so
 * concurrent or sequential callers (such as `ImageResultGallery` and `ToolShell` chaining)
 * share a single decompression pass and release buffers automatically when the `Blob` is GC'd.
 */
export async function unpackZipEntries(
  blob: Blob,
  options: UnpackZipOptions = {},
): Promise<UnpackZipResult> {
  const maxBytes = options.maxBytes ?? MAX_CLIENT_UNZIP_BYTES
  const filterEntry = options.filterEntry
  const maxEntries = options.maxEntries

  if (blob.size > maxBytes) {
    return {
      ok: false,
      reason: 'compressed-too-large',
      message: `ZIP archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB in-browser unpacking limit.`,
    }
  }

  let cacheEntry = sharedZipCache.get(blob)
  // Await any in-flight unpack, then re-check: another waiter may have started a
  // new unpack (incompatible filter) while we were awaiting the previous one.
  const awaitedInFlight = new Set<Promise<void>>()
  while (cacheEntry?.inFlight && !awaitedInFlight.has(cacheEntry.inFlight)) {
    awaitedInFlight.add(cacheEntry.inFlight)
    await cacheEntry.inFlight
    cacheEntry = sharedZipCache.get(blob)
    if (cacheEntry?.archive) {
      const projected = projectCachedArchive(cacheEntry.archive, options, maxBytes)
      if (projected) return projected
    }
  }
  if (cacheEntry?.archive) {
    const projected = projectCachedArchive(cacheEntry.archive, options, maxBytes)
    if (projected) return projected
  }

  if (!cacheEntry) {
    cacheEntry = { inFlight: null, archive: null }
    sharedZipCache.set(blob, cacheEntry)
  }

  const shouldInclude = (name: string): boolean => {
    if (isIgnoredZipEntry(name)) return false
    return filterEntry ? filterEntry(name) : true
  }

  const runUnpack = async (): Promise<UnpackZipResult> => {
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
      let allPaths: string[] = []
      const resetCounters = () => {
        unpackedBytes = 0
        unpackedOverLimit = false
        includedEntries = 0
        skippedEntries = 0
        tooManyEntries = false
        allPaths = []
      }
      const unzipOptions = {
        filter: (file: { name: string; originalSize: number }) => {
          if (isIgnoredZipEntry(file.name)) return false
          allPaths.push(file.name)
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
        .sort(compareEntryPaths)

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
        const entryBytes = toEntryBytes(raw)
        entries.push({
          path,
          name: zipEntryBaseName(path),
          mimeType: inferZipEntryMime(path),
          bytes: entryBytes,
          size: entryBytes.byteLength,
        })
      }

      const existingEntries = cacheEntry.archive?.entriesByPath ?? new Map<string, UnpackedZipEntry>()
      for (const entry of entries) {
        existingEntries.set(entry.path, entry)
      }
      cacheEntry.archive = {
        entriesByPath: existingEntries,
        allPaths: allPaths.length > 0 ? allPaths : entries.map((entry) => entry.path),
      }

      return { ok: true, entries, totalUncompressedBytes, skippedCount: skippedEntries }
    } catch {
      // A failed unpack must not poison the cache or wipe a previously cached good
      // archive (the failure may be transient, e.g. blob.arrayBuffer()).
      if (!cacheEntry.archive || cacheEntry.archive.corrupt) {
        cacheEntry.archive = { entriesByPath: new Map(), allPaths: [], corrupt: true }
      }
      return corruptResult()
    }
  }

  const task = runUnpack()
  const inFlightMarker = task.then(() => undefined)
  cacheEntry.inFlight = inFlightMarker
  try {
    return await task
  } finally {
    if (cacheEntry.inFlight === inFlightMarker) {
      cacheEntry.inFlight = null
    }
  }
}
