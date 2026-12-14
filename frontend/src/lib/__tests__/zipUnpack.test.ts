import { zipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'

import { MAX_CLIENT_UNZIP_BYTES } from '@/lib/limits'
import { inferZipEntryMime, isZipBlob, unpackZipEntries } from '../zipUnpack'

function makeZipBlob(files: Record<string, Uint8Array>): Blob {
  const archived = zipSync(files)
  const copy = new Uint8Array(archived.byteLength)
  copy.set(archived)
  return new Blob([copy], { type: 'application/zip' })
}

describe('zipUnpack', () => {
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
  })
})
