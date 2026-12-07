import { describe, expect, it, vi } from 'vitest'

import {
  API_PREFIX,
  parseFilenameFromDisposition,
  pdfPageCount,
  resolveApiPath,
  submitJob,
} from '@/lib/api'

describe('resolveApiPath', () => {
  it('rewrites the legacy prefix, leaves the canonical one and relative paths alone', () => {
    expect(resolveApiPath('/api/merge')).toBe(`${API_PREFIX}/merge`)
    expect(resolveApiPath(`${API_PREFIX}/merge`)).toBe(`${API_PREFIX}/merge`)
    expect(resolveApiPath('/relative')).toBe('/relative')
  })
})

describe('pdfPageCount', () => {
  it('returns null for an unreadable response or a non-positive count', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    fetchMock.mockResolvedValueOnce({ ok: false })
    expect(await pdfPageCount(new Blob(['x']))).toBeNull()

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ num_pages: 'nope' }) })
    expect(await pdfPageCount(new Blob(['x']))).toBeNull()

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ num_pages: 3 }) })
    expect(await pdfPageCount(new Blob(['x']))).toBe(3)
    vi.unstubAllGlobals()
  })
})

describe('submitJob', () => {
  it('aborts the fetch when the caller’s signal aborts', async () => {
    let seen: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, init: RequestInit) => {
        seen = init.signal as AbortSignal | undefined
        return new Promise((_, reject) => {
          seen?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        })
      }),
    )
    const controller = new AbortController()
    const pending = submitJob('/api/compress', new FormData(), controller.signal)
    controller.abort()
    expect(seen?.aborted).toBe(true)
    await pending.catch(() => {})
    vi.unstubAllGlobals()
  })
})

describe('parseFilenameFromDisposition', () => {
  it('parses the plain ASCII form', () => {
    expect(parseFilenameFromDisposition('attachment; filename="merged_doc.pdf"')).toBe('merged_doc.pdf')
  })

  it('prefers filename* over the ASCII fallback in either order', () => {
    const header =
      "attachment; filename*=UTF-8''sp%C3%A9cial%20%26%20final.pdf; filename=\"sp_cial_&_final.pdf\""
    expect(parseFilenameFromDisposition(header)).toBe('spécial & final.pdf')

    const reversed =
      'attachment; filename="sp_cial_&_final.pdf"; ' +
      "filename*=UTF-8''sp%C3%A9cial%20%26%20final.pdf"
    expect(parseFilenameFromDisposition(reversed)).toBe('spécial & final.pdf')
  })

  it('ignores unrelated parameters and handles a missing header', () => {
    expect(parseFilenameFromDisposition('attachment; x-filename="wrong.pdf"')).toBeNull()
    expect(parseFilenameFromDisposition(null)).toBeNull()
  })
})
