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
  getCachedPdfMetadata,
  setCachedPdfMetadata,
} from '@/components/pdf/usePdfDocument'
import {
  cancelActiveJob,
  fetchServerPdfPageCount,
  parseFilenameFromDisposition,
  pdfPageCount,
  submitJob,
} from '@/lib/api'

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

    const activeJob = submitJob('/api/v1/compress', new FormData())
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

  it('reuses cached pageCount metadata without calling arrayBuffer, pdfjs-dist, or fetch', async () => {
    const file = new File(['%PDF-1.4'], 'cached.pdf', { type: 'application/pdf' })
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer')
    setCachedPdfMetadata(file, { pageCount: 9, isEncrypted: false })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await pdfPageCount(file)).toBe(9)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(pdfjsMock.getDocument).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns null immediately for cached encrypted metadata without reading bytes or calling /api/v1/pdf-info', async () => {
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer')
    setCachedPdfMetadata(file, { pageCount: null, isEncrypted: true })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await pdfPageCount(file)).toBeNull()
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(pdfjsMock.getDocument).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('records encrypted metadata and skips /api/v1/pdf-info when readLocalPdfPageCount throws PasswordException', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    pdfjsMock.getDocument.mockReturnValueOnce({
      promise: Promise.reject(passwordErr),
      destroy: vi.fn().mockResolvedValue(undefined),
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const file = new File(['%PDF-1.4'], 'secret.pdf', { type: 'application/pdf' })
    expect(await pdfPageCount(file)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getCachedPdfMetadata(file)).toEqual({ pageCount: null, isEncrypted: true })

    // Second lookup hits metadata cache without calling pdfjs-dist or fetch again.
    pdfjsMock.getDocument.mockClear()
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer')
    expect(await pdfPageCount(file)).toBeNull()
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(pdfjsMock.getDocument).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('fetchServerPdfPageCount', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts to /api/v1/pdf-info without invoking pdfjs-dist and validates positive counts', async () => {
    pdfjsMock.getDocument.mockClear()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ num_pages: 12 }) })
    expect(await fetchServerPdfPageCount(new File(['%PDF'], 'doc.pdf'))).toBe(12)
    expect(pdfjsMock.getDocument).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/pdf-info')

    fetchMock.mockResolvedValueOnce({ ok: false })
    expect(await fetchServerPdfPageCount(new Blob(['x']))).toBeNull()

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ num_pages: 0 }) })
    expect(await fetchServerPdfPageCount(new Blob(['x']))).toBeNull()
  })

  it('forwards AbortSignal and skips fetch when already aborted', async () => {
    let seenSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      seenSignal = init?.signal as AbortSignal | undefined
      return new Promise<Response>((_, reject) => {
        seenSignal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    const pending = fetchServerPdfPageCount(new Blob(['corrupt']), controller.signal)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(seenSignal?.aborted).toBe(true)
    expect(await pending).toBeNull()

    fetchMock.mockClear()
    expect(await fetchServerPdfPageCount(new Blob(['corrupt']), controller.signal)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

function fakeResponse(status: number, retryAfter?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null,
    },
  } as unknown as Response
}

describe('submitJob', () => {
  it('retries a 503 gate rejection with a rebuilt body and then succeeds', async () => {
    const bodies: FormData[] = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      bodies.push(init?.body as FormData)
      return Promise.resolve(bodies.length === 1 ? fakeResponse(503, '0') : fakeResponse(200))
    })
    vi.stubGlobal('fetch', fetchMock)
    const formData = new FormData()
    formData.append('file', new Blob(['pdf']), 'doc.pdf')

    const response = await submitJob('/api/v1/compress', formData)

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Each attempt sends its own FormData clone carrying the same entries.
    expect(bodies[0]).not.toBe(bodies[1])
    expect(bodies[1].get('file')).toBeInstanceOf(File)
    vi.unstubAllGlobals()
  })

  it('gives up after three attempts when the gate keeps answering 503', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(fakeResponse(503, '0')))
    vi.stubGlobal('fetch', fetchMock)

    const response = await submitJob('/api/v1/compress', new FormData())

    expect(response.status).toBe(503)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    vi.unstubAllGlobals()
  })

  it('falls back to the 1s delay when a 503 carries no retry-after header', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(() =>
        Promise.resolve(fetchMock.mock.calls.length === 1 ? fakeResponse(503) : fakeResponse(200)),
      )
      vi.stubGlobal('fetch', fetchMock)

      const pending = submitJob('/api/v1/compress', new FormData())
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      // Number(null) is 0, which used to retry instantly; the fallback is 1s (+ up to 250ms jitter).
      await vi.advanceTimersByTimeAsync(999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(251)
      const response = await pending
      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('does not retry non-503 responses', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(fakeResponse(400)))
    vi.stubGlobal('fetch', fetchMock)

    const response = await submitJob('/api/v1/compress', new FormData())

    expect(response.status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('aborts the retry wait instead of re-fetching when cancelled', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(fakeResponse(503, '5')))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()

    const pending = submitJob('/api/v1/compress', new FormData(), controller.signal)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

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
    const pending = submitJob('/api/v1/compress', new FormData(), controller.signal)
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
