import { describe, expect, it, vi } from 'vitest'

import {
  PDF_ENCRYPTION_PROBE_SLICE_BYTES,
  probePdfEncryptionSlice,
} from '../pdfEncryptionProbe'

function encodeAscii(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function makeSyntheticLargePdfFile(
  name: string,
  size: number,
  headText: string,
  tailText: string,
): { file: File; bytesRead: () => number; sliceSpy: ReturnType<typeof vi.fn>; arrayBufferSpy: ReturnType<typeof vi.fn> } {
  const headBytes = encodeAscii(headText)
  const tailBytes = encodeAscii(tailText)
  let totalRead = 0

  const file = new File([], name, { type: 'application/pdf' })
  Object.defineProperty(file, 'size', { value: size, configurable: true })

  const arrayBufferSpy = vi.fn(async () => {
    throw new Error('Full file.arrayBuffer() must not be called by slice probe')
  })
  Object.defineProperty(file, 'arrayBuffer', { value: arrayBufferSpy, configurable: true })

  const sliceSpy = vi.fn((start = 0, end = size) => {
    const clampedStart = Math.max(0, Math.min(size, start))
    const clampedEnd = Math.max(clampedStart, Math.min(size, end))
    const length = clampedEnd - clampedStart
    const chunk = new Uint8Array(length)
    chunk.fill(0x20)

    if (clampedStart < headBytes.length) {
      const copyLen = Math.min(headBytes.length - clampedStart, length)
      chunk.set(headBytes.subarray(clampedStart, clampedStart + copyLen), 0)
    }

    const tailOffset = size - tailBytes.length
    if (clampedEnd > tailOffset) {
      const srcStart = Math.max(0, clampedStart - tailOffset)
      const dstStart = Math.max(0, tailOffset - clampedStart)
      const copyLen = Math.min(tailBytes.length - srcStart, length - dstStart)
      if (copyLen > 0) {
        chunk.set(tailBytes.subarray(srcStart, srcStart + copyLen), dstStart)
      }
    }

    return {
      size: length,
      arrayBuffer: async () => {
        totalRead += length
        return chunk.buffer
      },
    } as unknown as Blob
  })
  Object.defineProperty(file, 'slice', { value: sliceSpy, configurable: true })

  return { file, bytesRead: () => totalRead, sliceSpy, arrayBufferSpy }
}

describe('probePdfEncryptionSlice', () => {
  it('classifies a small unencrypted standard-trailer PDF without reading more than its size', async () => {
    const content = [
      '%PDF-1.7',
      '1 0 obj << /Type /Catalog >> endobj',
      'xref',
      '0 2',
      'trailer << /Size 2 /Root 1 0 R >>',
      'startxref',
      '42',
      '%%EOF',
    ].join('\n')
    const file = new File([content], 'plain.pdf', { type: 'application/pdf' })
    const sliceSpy = vi.spyOn(file, 'slice')

    const outcome = await probePdfEncryptionSlice(file)
    expect(outcome).toBe('unencrypted')
    expect(sliceSpy).toHaveBeenCalledTimes(1)
  })

  it('classifies an unencrypted cross-reference stream PDF as unencrypted', async () => {
    const content = [
      '%PDF-1.7',
      '1 0 obj << /Type /Catalog >> endobj',
      '2 0 obj << /Type /XRef /Size 3 /W [1 2 1] /Root 1 0 R >> stream',
      '0000',
      'endstream endobj',
      'startxref',
      '42',
      '%%EOF',
    ].join('\n')
    const file = new File([content], 'xref-stream.pdf', { type: 'application/pdf' })

    expect(await probePdfEncryptionSlice(file)).toBe('unencrypted')
  })

  it('reads at most 128 KiB from a 30 MB unencrypted PDF and never calls full arrayBuffer()', async () => {
    const thirtyMb = 30 * 1024 * 1024
    const { file, bytesRead, sliceSpy, arrayBufferSpy } = makeSyntheticLargePdfFile(
      'large.pdf',
      thirtyMb,
      '%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n',
      '\nxref\n0 2\ntrailer << /Size 2 /Root 1 0 R >>\nstartxref\n123456\n%%EOF\n',
    )

    const outcome = await probePdfEncryptionSlice(file)
    expect(outcome).toBe('unencrypted')
    expect(bytesRead()).toBe(PDF_ENCRYPTION_PROBE_SLICE_BYTES * 2)
    expect(sliceSpy).toHaveBeenCalledTimes(2)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
  })

  it('returns needs-fallback for standard-trailer PDFs containing /Encrypt', async () => {
    const { file } = makeSyntheticLargePdfFile(
      'encrypted-trailer.pdf',
      5 * 1024 * 1024,
      '%PDF-1.7\n',
      '\ntrailer << /Size 4 /Root 1 0 R /Encrypt 3 0 R >>\nstartxref\n1000\n%%EOF\n',
    )

    expect(await probePdfEncryptionSlice(file)).toBe('needs-fallback')
  })

  it('returns needs-fallback for cross-reference stream PDFs containing /Encrypt', async () => {
    const { file } = makeSyntheticLargePdfFile(
      'encrypted-xref.pdf',
      5 * 1024 * 1024,
      '%PDF-1.7\n',
      '\n5 0 obj << /Type /XRef /Encrypt 4 0 R /Root 1 0 R >> stream\n00\nendstream endobj\nstartxref\n1000\n%%EOF\n',
    )

    expect(await probePdfEncryptionSlice(file)).toBe('needs-fallback')
  })

  it('returns needs-fallback immediately when a linearized PDF has /Encrypt in the head slice', async () => {
    const { file, sliceSpy, bytesRead } = makeSyntheticLargePdfFile(
      'linearized-encrypted.pdf',
      10 * 1024 * 1024,
      '%PDF-1.7\n1 0 obj << /Linearized 1 /L 10485760 >> endobj\ntrailer << /Encrypt 8 0 R >>\n',
      '\ntrailer << /Size 10 /Root 1 0 R >>\nstartxref\n9999\n%%EOF\n',
    )

    expect(await probePdfEncryptionSlice(file)).toBe('needs-fallback')
    expect(sliceSpy).toHaveBeenCalledTimes(1)
    expect(bytesRead()).toBe(PDF_ENCRYPTION_PROBE_SLICE_BYTES)
  })

  it('detects /Encrypt token ending exactly at the head slice boundary', async () => {
    const prefix = '%PDF-1.7\n'
    const padding = ' '.repeat(
      PDF_ENCRYPTION_PROBE_SLICE_BYTES - prefix.length - '/Encrypt'.length,
    )
    const headText = `${prefix}${padding}/Encrypt`
    expect(headText.length).toBe(PDF_ENCRYPTION_PROBE_SLICE_BYTES)
    const { file } = makeSyntheticLargePdfFile(
      'head-boundary.pdf',
      5 * 1024 * 1024,
      headText,
      '\ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n1000\n%%EOF\n',
    )

    expect(await probePdfEncryptionSlice(file)).toBe('needs-fallback')
  })

  it('returns needs-fallback for malformed, truncated, or empty files', async () => {
    const empty = new File([], 'empty.pdf', { type: 'application/pdf' })
    const noHeader = new File(['not a pdf trailer startxref %%EOF'], 'bad.pdf', {
      type: 'application/pdf',
    })
    const noTrailer = new File(['%PDF-1.7\n1 0 obj << >> endobj\n'], 'truncated.pdf', {
      type: 'application/pdf',
    })
    const startxrefOnly = new File(['%PDF-1.7\nstartxref\n100\n%%EOF'], 'huge-xref-tail.pdf', {
      type: 'application/pdf',
    })

    expect(await probePdfEncryptionSlice(empty)).toBe('needs-fallback')
    expect(await probePdfEncryptionSlice(noHeader)).toBe('needs-fallback')
    expect(await probePdfEncryptionSlice(noTrailer)).toBe('needs-fallback')
    expect(await probePdfEncryptionSlice(startxrefOnly)).toBe('needs-fallback')
  })

  it('returns needs-fallback safely without throwing when slice() or arrayBuffer() fails', async () => {
    const brokenSlice = new File(['%PDF-1.7'], 'broken-slice.pdf', { type: 'application/pdf' })
    vi.spyOn(brokenSlice, 'slice').mockImplementation(() => {
      throw new Error('slice failed')
    })

    const brokenRead = new File(['%PDF-1.7'], 'broken-read.pdf', { type: 'application/pdf' })
    vi.spyOn(brokenRead, 'slice').mockReturnValue({
      arrayBuffer: async () => {
        throw new Error('read failed')
      },
    } as unknown as Blob)

    await expect(probePdfEncryptionSlice(brokenSlice)).resolves.toBe('needs-fallback')
    await expect(probePdfEncryptionSlice(brokenRead)).resolves.toBe('needs-fallback')
  })
})
