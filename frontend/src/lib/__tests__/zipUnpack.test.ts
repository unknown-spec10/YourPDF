import { zipSync } from 'fflate'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fflateCounts = vi.hoisted(() => ({
  unzip: 0,
  unzipSync: 0,
}))

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    unzip: (...args: Parameters<typeof actual.unzip>) => {
      fflateCounts.unzip += 1
      return actual.unzip(...args)
    },
    unzipSync: (...args: Parameters<typeof actual.unzipSync>) => {
      fflateCounts.unzipSync += 1
      return actual.unzipSync(...args)
    },
  }
})

import { MAX_CLIENT_UNZIP_BYTES } from '@/lib/limits'
import {
  inferZipEntryMime,
  inspectZipManifest,
  isZipBlob,
  unpackZipEntries,
} from '../zipUnpack'

function makeZipBlob(files: Record<string, Uint8Array>): Blob {
  const archived = zipSync(files)
  const copy = new Uint8Array(archived.byteLength)
  copy.set(archived)
  return new Blob([copy], { type: 'application/zip' })
}

/**
 * Append a ZIP archive comment to a standard ZIP buffer by updating the EOCD comment length.
 */
function withZipComment(zipBytes: Uint8Array, commentBytes: Uint8Array): Blob {
  const out = new Uint8Array(zipBytes.byteLength + commentBytes.byteLength)
  out.set(zipBytes, 0)
  out.set(commentBytes, zipBytes.byteLength)
  const view = new DataView(out.buffer)
  // Standard fflate output ends with a 22-byte EOCD with 0-length comment
  view.setUint16(zipBytes.byteLength - 2, commentBytes.byteLength, true)
  return new Blob([out], { type: 'application/zip' })
}

/**
 * Build a minimal valid ZIP64 archive (CD + ZIP64 EOCD + ZIP64 EOCD Locator + EOCD)
 * where entry uncompressed sizes are stored in the ZIP64 extra field (0x0001).
 */
function makeSyntheticZip64Blob(
  entries: Array<{ name: string; uncompressedSize: bigint; utf8?: boolean }>,
): Blob {
  const encoder = new TextEncoder()
  const cdRecords: Uint8Array[] = []
  let cdTotalSize = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    // ZIP64 extra field (headerId 0x0001, dataSize 8, uint64 originalSize)
    const extra = new Uint8Array(12)
    const extraView = new DataView(extra.buffer)
    extraView.setUint16(0, 0x0001, true)
    extraView.setUint16(2, 8, true)
    extraView.setBigUint64(4, entry.uncompressedSize, true)

    const rec = new Uint8Array(46 + nameBytes.byteLength + extra.byteLength)
    const v = new DataView(rec.buffer)
    v.setUint32(0, 0x02014b50, true) // CD entry signature
    v.setUint16(4, 45, true) // version made by
    v.setUint16(6, 45, true) // version needed (4.5 for ZIP64)
    v.setUint16(8, entry.utf8 ? 0x0800 : 0, true) // flags
    v.setUint32(20, 0, true) // compressed size
    v.setUint32(24, 0xffffffff, true) // ZIP64 sentinel for uncompressed size
    v.setUint16(28, nameBytes.byteLength, true)
    v.setUint16(30, extra.byteLength, true)
    v.setUint16(32, 0, true) // comment length
    rec.set(nameBytes, 46)
    rec.set(extra, 46 + nameBytes.byteLength)
    cdRecords.push(rec)
    cdTotalSize += rec.byteLength
  }

  const cdOffset = 0
  const zip64EocdOffset = cdOffset + cdTotalSize
  const zip64Eocd = new Uint8Array(56)
  const z64View = new DataView(zip64Eocd.buffer)
  z64View.setUint32(0, 0x06064b50, true) // ZIP64 EOCD signature
  z64View.setBigUint64(4, BigInt(44), true) // size of remaining record
  z64View.setUint16(12, 45, true)
  z64View.setUint16(14, 45, true)
  z64View.setUint32(16, 0, true) // disk number
  z64View.setUint32(20, 0, true) // CD start disk
  z64View.setBigUint64(24, BigInt(entries.length), true) // entries on disk
  z64View.setBigUint64(32, BigInt(entries.length), true) // total entries
  z64View.setBigUint64(40, BigInt(cdTotalSize), true) // CD size
  z64View.setBigUint64(48, BigInt(cdOffset), true) // CD offset

  const zip64Locator = new Uint8Array(20)
  const locView = new DataView(zip64Locator.buffer)
  locView.setUint32(0, 0x07064b50, true) // ZIP64 EOCD locator signature
  locView.setUint32(4, 0, true) // disk with ZIP64 EOCD
  locView.setBigUint64(8, BigInt(zip64EocdOffset), true)
  locView.setUint32(16, 1, true) // total disks

  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true) // EOCD signature
  eocdView.setUint16(8, 0xffff, true)
  eocdView.setUint16(10, 0xffff, true)
  eocdView.setUint32(12, 0xffffffff, true)
  eocdView.setUint32(16, 0xffffffff, true)

  const totalLen = cdTotalSize + zip64Eocd.byteLength + zip64Locator.byteLength + eocd.byteLength
  const out = new Uint8Array(totalLen)
  let offset = 0
  for (const rec of cdRecords) {
    out.set(rec, offset)
    offset += rec.byteLength
  }
  out.set(zip64Eocd, offset)
  offset += zip64Eocd.byteLength
  out.set(zip64Locator, offset)
  offset += zip64Locator.byteLength
  out.set(eocd, offset)
  return new Blob([out], { type: 'application/zip' })
}

describe('zipUnpack', () => {
  beforeEach(() => {
    fflateCounts.unzip = 0
    fflateCounts.unzipSync = 0
  })
  it('identifies ZIP blobs by extension or MIME type', () => {
    expect(isZipBlob(new Blob(['x'], { type: 'application/zip' }), 'out.bin')).toBe(true)
    expect(isZipBlob(new Blob(['x'], { type: 'application/octet-stream' }), 'split.ZIP')).toBe(true)
    expect(isZipBlob(new Blob(['x'], { type: 'application/pdf' }), 'doc.pdf')).toBe(false)
    expect(isZipBlob(null, 'split.zip')).toBe(false)
  })

  it('unpacks entries sorted naturally, infers MIME types, and skips __MACOSX and directories', async () => {
    const zipBlob = makeZipBlob({
      'folder/': new Uint8Array(0),
      '__MACOSX/._part_1.pdf': new Uint8Array([1, 2, 3]),
      'part_10.pdf': new Uint8Array([37, 80, 68, 70]),
      'part_2.pdf': new Uint8Array([37, 80, 68, 70, 45]),
      'images/photo.png': new Uint8Array([137, 80, 78, 71]),
      'README.md': new Uint8Array([35, 32, 72, 105]),
    })

    const result = await unpackZipEntries(zipBlob)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.entries.map((entry) => entry.name)).toEqual([
      'photo.png',
      'part_2.pdf',
      'part_10.pdf',
      'README.md',
    ])
    expect(result.entries.map((entry) => entry.mimeType)).toEqual([
      'image/png',
      'application/pdf',
      'application/pdf',
      'text/markdown',
    ])
    expect(inferZipEntryMime('nested/doc.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  it('refuses archives whose compressed size exceeds maxBytes without reading them', async () => {
    const bigBlob = new Blob([new Uint8Array(8)], { type: 'application/zip' })
    Object.defineProperty(bigBlob, 'size', { value: MAX_CLIENT_UNZIP_BYTES + 1 })
    const arrayBufferSpy = vi.spyOn(bigBlob, 'arrayBuffer')

    const result = await unpackZipEntries(bigBlob)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('compressed-too-large')
    expect(result.message).toBe(
      `ZIP archive exceeds the ${Math.round(MAX_CLIENT_UNZIP_BYTES / (1024 * 1024))} MB in-browser unpacking limit.`,
    )
    expect(arrayBufferSpy).not.toHaveBeenCalled()
  })

  it('refuses archives whose uncompressed size exceeds maxBytes (ZIP bomb guard)', async () => {
    // 2 KB of zeros compresses tiny, but exceeds a 1024-byte maxBytes cap
    const zipBlob = makeZipBlob({
      'bomb.pdf': new Uint8Array(2048),
    })
    expect(zipBlob.size).toBeLessThan(1024)

    const result = await unpackZipEntries(zipBlob, { maxBytes: 1024 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('uncompressed-too-large')
    expect(result.message).toBe('ZIP archive expands beyond the 0 MB in-browser unpacking limit.')
  })

  it('enforces maxEntries from entry headers before decompression completes', async () => {
    const zipBlob = makeZipBlob({
      'a.pdf': new Uint8Array([1]),
      'b.pdf': new Uint8Array([2]),
      'c.pdf': new Uint8Array([3]),
    })

    const result = await unpackZipEntries(zipBlob, { maxEntries: 2 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('too-many-entries')
    expect(result.message).toBe(
      'ZIP archive contains more than 2 files that can be opened in another tool.',
    )
  })

  it('prioritizes too-many-entries over uncompressed-too-large when both limits fail', async () => {
    const zipBlob = makeZipBlob({
      'a.pdf': new Uint8Array(1024),
      'b.pdf': new Uint8Array(1024),
      'c.pdf': new Uint8Array(1024),
    })
    expect(zipBlob.size).toBeLessThan(1024)

    const result = await unpackZipEntries(zipBlob, { maxEntries: 2, maxBytes: 1024 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('too-many-entries')
    expect(result.message).toBe(
      'ZIP archive contains more than 2 files that can be opened in another tool.',
    )
  })

  it('counts filterEntry exclusions as skippedCount without extracting them', async () => {
    const zipBlob = makeZipBlob({
      'keep.pdf': new Uint8Array([1]),
      'notes.md': new Uint8Array([2]),
      'data.json': new Uint8Array([3]),
    })

    const result = await unpackZipEntries(zipBlob, {
      filterEntry: (path) => path.endsWith('.pdf'),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.entries.map((entry) => entry.name)).toEqual(['keep.pdf'])
    expect(result.skippedCount).toBe(2)
  })

  it('returns corrupt failure for non-ZIP bytes', async () => {
    const badBlob = new Blob(['not a zip archive'], { type: 'application/zip' })
    const result = await unpackZipEntries(badBlob)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('corrupt')
    expect(result.message).toBe('Could not unpack the ZIP archive in your browser.')
  })

  describe('inspectZipManifest', () => {
    it('reads standard ZIP Central Directory entries without calling blob.arrayBuffer()', async () => {
      const zipBlob = makeZipBlob({
        'folder/': new Uint8Array(0),
        '__MACOSX/._part_1.pdf': new Uint8Array([1, 2, 3]),
        'part_10.pdf': new Uint8Array(10),
        'part_2.pdf': new Uint8Array(5),
        'images/photo.png': new Uint8Array(4),
        'README.md': new Uint8Array(3),
      })
      const arrayBufferSpy = vi.spyOn(zipBlob, 'arrayBuffer')

      const result = await inspectZipManifest(zipBlob)
      expect(result.ok).toBe(true)
      if (!result.ok) return

      expect(arrayBufferSpy).not.toHaveBeenCalled()
      expect(fflateCounts.unzip).toBe(0)
      expect(fflateCounts.unzipSync).toBe(0)
      expect(result.entries).toEqual([
        { path: 'images/photo.png', name: 'photo.png', mimeType: 'image/png', size: 4 },
        { path: 'part_2.pdf', name: 'part_2.pdf', mimeType: 'application/pdf', size: 5 },
        { path: 'part_10.pdf', name: 'part_10.pdf', mimeType: 'application/pdf', size: 10 },
        { path: 'README.md', name: 'README.md', mimeType: 'text/markdown', size: 3 },
      ])
      expect(result.totalUncompressedBytes).toBe(22)
      expect(result.skippedCount).toBe(0)
    })

    it('parses UTF-8 filenames and archive comments including comment bytes resembling EOCD', async () => {
      const zipped = zipSync({
        'résumé_日本語.pdf': new Uint8Array([37, 80, 68, 70]),
        'notes/café.png': new Uint8Array([137, 80, 78, 71, 1]),
      })
      const comment = new Uint8Array([
        ...new TextEncoder().encode('archive comment '),
        0x50,
        0x4b,
        0x05,
        0x06, // fake EOCD signature inside comment
        0x00,
        0x00,
      ])
      const zipBlob = withZipComment(zipped, comment)
      const arrayBufferSpy = vi.spyOn(zipBlob, 'arrayBuffer')

      const result = await inspectZipManifest(zipBlob)
      expect(result.ok).toBe(true)
      if (!result.ok) return

      expect(arrayBufferSpy).not.toHaveBeenCalled()
      expect(result.entries.map((entry) => entry.name)).toEqual(['café.png', 'résumé_日本語.pdf'])
      expect(result.entries.map((entry) => entry.size)).toEqual([5, 4])
    })

    it('parses ZIP64 EOCD, locator, and 64-bit extra field entry sizes', async () => {
      const zip64Blob = makeSyntheticZip64Blob([
        { name: 'chapter_10.pdf', uncompressedSize: BigInt(4096), utf8: true },
        { name: 'chapter_2.pdf', uncompressedSize: BigInt(2048), utf8: true },
      ])
      const arrayBufferSpy = vi.spyOn(zip64Blob, 'arrayBuffer')

      const result = await inspectZipManifest(zip64Blob)
      expect(result.ok).toBe(true)
      if (!result.ok) return

      expect(arrayBufferSpy).not.toHaveBeenCalled()
      expect(result.entries).toEqual([
        { path: 'chapter_2.pdf', name: 'chapter_2.pdf', mimeType: 'application/pdf', size: 2048 },
        {
          path: 'chapter_10.pdf',
          name: 'chapter_10.pdf',
          mimeType: 'application/pdf',
          size: 4096,
        },
      ])
      expect(result.totalUncompressedBytes).toBe(6144)
    })

    it('rejects ZIP64 archives whose 64-bit uncompressed size exceeds maxBytes', async () => {
      const zip64Bomb = makeSyntheticZip64Blob([
        { name: 'huge.pdf', uncompressedSize: BigInt(5 * 1024 * 1024 * 1024), utf8: true },
      ])

      const result = await inspectZipManifest(zip64Bomb, { maxBytes: MAX_CLIENT_UNZIP_BYTES })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.reason).toBe('uncompressed-too-large')
      expect(result.message).toBe(
        `ZIP archive expands beyond the ${Math.round(MAX_CLIENT_UNZIP_BYTES / (1024 * 1024))} MB in-browser unpacking limit.`,
      )
    })

    it('enforces maxBytes (compressed and uncompressed), maxEntries, and filterEntry skippedCount', async () => {
      const oversizedCompressed = new Blob([new Uint8Array(8)], { type: 'application/zip' })
      Object.defineProperty(oversizedCompressed, 'size', { value: MAX_CLIENT_UNZIP_BYTES + 1 })
      const sliceSpy = vi.spyOn(oversizedCompressed, 'slice')
      const compressedRes = await inspectZipManifest(oversizedCompressed)
      expect(compressedRes.ok).toBe(false)
      if (!compressedRes.ok) {
        expect(compressedRes.reason).toBe('compressed-too-large')
        expect(compressedRes.message).toBe(
          `ZIP archive exceeds the ${Math.round(MAX_CLIENT_UNZIP_BYTES / (1024 * 1024))} MB in-browser unpacking limit.`,
        )
      }
      expect(sliceSpy).not.toHaveBeenCalled()

      const bombBlob = makeZipBlob({ 'bomb.pdf': new Uint8Array(2048) })
      const bombRes = await inspectZipManifest(bombBlob, { maxBytes: 1024 })
      expect(bombRes.ok).toBe(false)
      if (!bombRes.ok) {
        expect(bombRes.reason).toBe('uncompressed-too-large')
        expect(bombRes.message).toBe(
          'ZIP archive expands beyond the 0 MB in-browser unpacking limit.',
        )
      }

      const manyBlob = makeZipBlob({
        'a.pdf': new Uint8Array([1]),
        'b.pdf': new Uint8Array([2]),
        'c.pdf': new Uint8Array([3]),
      })
      const manyRes = await inspectZipManifest(manyBlob, { maxEntries: 2 })
      expect(manyRes.ok).toBe(false)
      if (!manyRes.ok) {
        expect(manyRes.reason).toBe('too-many-entries')
        expect(manyRes.message).toBe(
          'ZIP archive contains more than 2 files that can be opened in another tool.',
        )
      }

      const mixedBlob = makeZipBlob({
        'keep.pdf': new Uint8Array([1, 2]),
        'notes.md': new Uint8Array([3, 4]),
        'data.json': new Uint8Array([5]),
      })
      const filteredRes = await inspectZipManifest(mixedBlob, {
        filterEntry: (path) => path.endsWith('.pdf'),
      })
      expect(filteredRes.ok).toBe(true)
      if (filteredRes.ok) {
        expect(filteredRes.entries.map((entry) => entry.name)).toEqual(['keep.pdf'])
        expect(filteredRes.skippedCount).toBe(2)
      }
    })

    it('prioritizes too-many-entries over uncompressed-too-large when both limits fail', async () => {
      const zipBlob = makeZipBlob({
        'a.pdf': new Uint8Array(1024),
        'b.pdf': new Uint8Array(1024),
        'c.pdf': new Uint8Array(1024),
      })
      expect(zipBlob.size).toBeLessThan(1024)

      const result = await inspectZipManifest(zipBlob, { maxEntries: 2, maxBytes: 1024 })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.reason).toBe('too-many-entries')
      expect(result.message).toBe(
        'ZIP archive contains more than 2 files that can be opened in another tool.',
      )
    })

    it('returns corrupt for truncated or non-ZIP blobs', async () => {
      const nonZip = new Blob(['not a zip archive'], { type: 'application/zip' })
      const nonZipRes = await inspectZipManifest(nonZip)
      expect(nonZipRes.ok).toBe(false)
      if (!nonZipRes.ok) {
        expect(nonZipRes.reason).toBe('corrupt')
        expect(nonZipRes.message).toBe('Could not unpack the ZIP archive in your browser.')
      }

      const tiny = new Blob([new Uint8Array(4)], { type: 'application/zip' })
      const tinyRes = await inspectZipManifest(tiny)
      expect(tinyRes.ok).toBe(false)
      if (!tinyRes.ok) {
        expect(tinyRes.reason).toBe('corrupt')
        expect(tinyRes.message).toBe('Could not unpack the ZIP archive in your browser.')
      }
    })
  })

  describe('shared WeakMap cache and deduplication', () => {
    it('deduplicates concurrent unpackZipEntries calls on the same Blob to a single fflate.unzip call', async () => {
      const zipBlob = makeZipBlob({
        'page_1.png': new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
        'page_2.png': new Uint8Array([137, 80, 78, 71, 4, 5, 6, 7]),
      })

      const [first, second] = await Promise.all([
        unpackZipEntries(zipBlob),
        unpackZipEntries(zipBlob),
      ])

      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(true)
      if (!first.ok || !second.ok) return
      expect(first.entries).toEqual(second.entries)
      expect(first.totalUncompressedBytes).toBe(second.totalUncompressedBytes)
    })

    it('reuses cached entries across sequential callers with compatible filters without re-unzipping', async () => {
      const zipBlob = makeZipBlob({
        'page_1.png': new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
        'page_2.png': new Uint8Array([137, 80, 78, 71, 4, 5, 6, 7]),
        'readme.txt': new Uint8Array([65, 66, 67]),
      })

      const galleryResult = await unpackZipEntries(zipBlob, {
        filterEntry: (path) => path.endsWith('.png'),
      })
      expect(galleryResult.ok).toBe(true)
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)

      const chainResult = await unpackZipEntries(zipBlob, {
        maxEntries: 20,
        filterEntry: (path) => path.endsWith('.png') || path.endsWith('.pdf'),
      })
      expect(chainResult.ok).toBe(true)
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)
      if (!chainResult.ok) return
      expect(chainResult.entries.map((entry) => entry.name)).toEqual(['page_1.png', 'page_2.png'])
      expect(chainResult.skippedCount).toBe(1)
    })

    it('re-unpacks when a later caller needs entries the cached filter skipped', async () => {
      const zipBlob = makeZipBlob({
        'page_1.png': new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
        'document.pdf': new Uint8Array([37, 80, 68, 70, 9, 9]),
      })

      const galleryResult = await unpackZipEntries(zipBlob, {
        filterEntry: (path) => path.endsWith('.png'),
      })
      expect(galleryResult.ok).toBe(true)
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)

      const chainResult = await unpackZipEntries(zipBlob, {
        filterEntry: (path) => path.endsWith('.pdf'),
      })
      expect(chainResult.ok).toBe(true)
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(2)
      if (!chainResult.ok) return
      expect(chainResult.entries.map((entry) => entry.name)).toEqual(['document.pdf'])
    })

    it('enforces maxEntries, uncompressed maxBytes, and too-many-entries precedence on cached projections without re-unzipping', async () => {
      const zipBlob = makeZipBlob({
        'a.pdf': new Uint8Array(1024),
        'b.pdf': new Uint8Array(1024),
        'c.pdf': new Uint8Array(1024),
      })
      expect(zipBlob.size).toBeLessThan(1024)

      const initial = await unpackZipEntries(zipBlob)
      expect(initial.ok).toBe(true)
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)

      const tooManyRes = await unpackZipEntries(zipBlob, { maxEntries: 2 })
      expect(tooManyRes.ok).toBe(false)
      if (!tooManyRes.ok) {
        expect(tooManyRes.reason).toBe('too-many-entries')
        expect(tooManyRes.message).toBe(
          'ZIP archive contains more than 2 files that can be opened in another tool.',
        )
      }
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)

      const tooLargeRes = await unpackZipEntries(zipBlob, { maxBytes: 1024 })
      expect(tooLargeRes.ok).toBe(false)
      if (!tooLargeRes.ok) {
        expect(tooLargeRes.reason).toBe('uncompressed-too-large')
        expect(tooLargeRes.message).toBe(
          'ZIP archive expands beyond the 0 MB in-browser unpacking limit.',
        )
      }
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)

      const precedenceRes = await unpackZipEntries(zipBlob, { maxEntries: 2, maxBytes: 1024 })
      expect(precedenceRes.ok).toBe(false)
      if (!precedenceRes.ok) {
        expect(precedenceRes.reason).toBe('too-many-entries')
        expect(precedenceRes.message).toBe(
          'ZIP archive contains more than 2 files that can be opened in another tool.',
        )
      }
      expect(fflateCounts.unzip + fflateCounts.unzipSync).toBe(1)
    })

    it('treats archives with encrypted entries as corrupt in the manifest', async () => {
      const zipBlob = makeZipBlob({
        'page_1.png': new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
      })
      const bytes = new Uint8Array(await zipBlob.arrayBuffer())
      // Central directory entries start with PK\x01\x02; flags are at offset +8, bit 0 = encrypted.
      let cdPos = -1
      for (let i = 0; i + 4 <= bytes.byteLength; i += 1) {
        if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) {
          cdPos = i
          break
        }
      }
      expect(cdPos).toBeGreaterThanOrEqual(0)
      bytes[cdPos + 8] |= 0x0001
      const encryptedBlob = new Blob([bytes], { type: 'application/zip' })

      const manifest = await inspectZipManifest(encryptedBlob)
      expect(manifest.ok).toBe(false)
      if (manifest.ok) return
      expect(manifest.reason).toBe('corrupt')
    })
  })
})
