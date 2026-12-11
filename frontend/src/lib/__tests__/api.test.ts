import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pdfjsMock = vi.hoisted(() => {
  const getDocument = vi.fn()
  return { getDocument }
})

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: pdfjsMock.getDocument,
}))

import {
  API_PREFIX,
  cancelActiveJob,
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
  beforeEach(() => {
    pdfjsMock.getDocument.mockReset()
    pdfjsMock.getDocument.mockImplementation(() => ({
      promise: Promise.reject(new Error('Invalid PDF structure')),
      destroy: vi.fn().mockResolvedValue(undefined),
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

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

  it('reads page counts locally with pdfjs-dist without calling fetch and destroys loadingTask', async () => {
    const destroy = vi.fn().mockResolvedValue(undefined)
    pdfjsMock.getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 5 }),
      destroy,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const count = await pdfPageCount(new Blob(['%PDF-1.4']))

    expect(count).toBe(5)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys the loading task exactly once when aborted mid-load', async () => {
    let rejectTask: ((reason?: unknown) => void) | null = null
    const destroy = vi.fn(() => {
      rejectTask?.(new Error('destroyed'))
    })
    pdfjsMock.getDocument.mockReturnValueOnce({
      promise: new Promise((_resolve, reject) => {
        rejectTask = reject
      }),
      destroy,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ num_pages: 7 }) }) as Response),
    )

    const controller = new AbortController()
    const pending = pdfPageCount(new Blob(['%PDF-1.4']), controller.signal)
    await vi.waitFor(() => expect(pdfjsMock.getDocument).toHaveBeenCalledTimes(1))
    controller.abort()

    expect(await pending).toBeNull()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('does not let a synchronous destroy() throw escape the local count', async () => {
    const destroy = vi.fn(() => {
      throw new Error('destroy boom')
    })
    pdfjsMock.getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 5 }),
      destroy,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await pdfPageCount(new Blob(['%PDF-1.4']))).toBe(5)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('isolates fallback requests from activeController so cancelActiveJob still aborts an active job', async () => {
    let jobSignal: AbortSignal | undefined
    let fallbackSignal: AbortSignal | undefined

    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes('/compress')) {
        jobSignal = init?.signal as AbortSignal | undefined
        return new Promise<Response>((_, reject) => {
          jobSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          )
        })
      }
      fallbackSignal = init?.signal as AbortSignal | undefined
      return Promise.resolve({
        ok: true,
        json: async () => ({ num_pages: 7 }),
      } as Response)
    })
    vi.stubGlobal('fetch', fetchMock)

    const activeJob = submitJob('/api/compress', new FormData())
    const count = await pdfPageCount(new Blob(['encrypted-or-corrupt']))

    expect(count).toBe(7)
    expect(fallbackSignal).toBeDefined()
    expect(fallbackSignal).not.toBe(jobSignal)

    await cancelActiveJob()
    expect(jobSignal?.aborted).toBe(true)
    await activeJob.catch(() => {})
  })

  it('forwards caller AbortSignal to fallback fetch and skips work when already aborted', async () => {
    let fallbackSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      fallbackSignal = init?.signal as AbortSignal | undefined
      return new Promise<Response>((_, reject) => {
        fallbackSignal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    const pending = pdfPageCount(new Blob(['corrupt']), controller.signal)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(fallbackSignal?.aborted).toBe(true)
    expect(await pending).toBeNull()

    fetchMock.mockClear()
    pdfjsMock.getDocument.mockClear()
    expect(await pdfPageCount(new Blob(['%PDF-1.4']), controller.signal)).toBeNull()
    expect(pdfjsMock.getDocument).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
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
