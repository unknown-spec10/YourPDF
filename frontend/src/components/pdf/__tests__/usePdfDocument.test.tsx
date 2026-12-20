import { StrictMode } from 'react'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const pdf = vi.hoisted(() => {
  const getDocument = vi.fn()
  return { getDocument }
})

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: pdf.getDocument,
}))

import { getCachedPdfMetadata } from '@/lib/pdfMetadataCache'
import PdfPagePreview from '../PdfPagePreview'
import {
  usePdfDocument,
  usePdfDocumentCache,
  usePdfEncryptedFiles,
  usePdfPageCount,
  usePdfPageCountsWithStatus,
  type PdfPageCountEntry,
  type PdfSource,
} from '../usePdfDocument'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFakeDoc(numPages = 16): PDFDocumentProxy {
  return {
    numPages,
    getPage: vi.fn(),
  } as unknown as PDFDocumentProxy
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('usePdfDocument cache', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
        }
        disconnect() {}
      },
    )
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await flushMicrotasks()
  })

  it('deduplicates 12 PdfPagePreview tiles and 1 ZoomDialog for the same object URL', async () => {
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const url = 'blob:organize-12-tiles-plus-zoom'
    const { unmount } = render(
      <div>
        {Array.from({ length: 12 }, (_, idx) => (
          <PdfPagePreview key={`tile-${idx}`} source={url} page={idx + 1} />
        ))}
        <div role="dialog" aria-label="ZoomDialog">
          <PdfPagePreview source={url} page={1} />
        </div>
      </div>,
    )

    await waitFor(() => {
      expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    })
    expect(pdf.getDocument).toHaveBeenCalledWith({ url })

    const fakeDoc = makeFakeDoc(16)
    await act(async () => {
      deferred.resolve(fakeDoc)
      await deferred.promise
    })

    // Still only 1 getDocument call after all 13 subscribers settle
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()

    unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('does not throw when loadingTask.destroy() throws synchronously on dispose', async () => {
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn(() => {
      throw new Error('destroy boom')
    })
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const hook = renderHook(() => usePdfDocument('blob:throwy-destroy', vi.fn()))
    const fakeDoc = makeFakeDoc(3)
    await act(async () => {
      deferred.resolve(fakeDoc)
      await deferred.promise
    })
    await waitFor(() => {
      expect(hook.result.current.doc).toBe(fakeDoc)
    })

    // Pre-fix this unmount threw synchronously out of disposeEntry.
    expect(() => hook.unmount()).not.toThrow()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)

    // The entry was still evicted despite the throwing destroy: a fresh mount
    // loads again instead of attaching to the disposed entry.
    const destroy2 = vi.fn()
    pdf.getDocument.mockReturnValueOnce({
      promise: Promise.resolve(makeFakeDoc(3)),
      destroy: destroy2,
    })
    const hook2 = renderHook(() => usePdfDocument('blob:throwy-destroy', vi.fn()))
    await waitFor(() => {
      expect(hook2.result.current.doc).not.toBeNull()
    })
    hook2.unmount()
    await flushMicrotasks()
    expect(destroy2).toHaveBeenCalledTimes(1)
  })

  it('deduplicates arrayBuffer() and getDocument({ data }) for shared File/Blob sources', async () => {
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const file = new File([new Uint8Array([37, 80, 68, 70])], 'sample.pdf', {
      type: 'application/pdf',
    })
    const arrayBufferSpy = vi
      .spyOn(file, 'arrayBuffer')
      .mockResolvedValue(new Uint8Array([37, 80, 68, 70]).buffer)

    const onLoadedA = vi.fn()
    const onLoadedB = vi.fn()

    const hookA = renderHook(() => usePdfDocument(file, onLoadedA))
    const hookB = renderHook(() => usePdfDocument(file, onLoadedB))

    await waitFor(() => {
      expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    })
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1)
    expect(pdf.getDocument).toHaveBeenCalledWith({ data: expect.any(Uint8Array) })

    const fakeDoc = makeFakeDoc(7)
    await act(async () => {
      deferred.resolve(fakeDoc)
      await deferred.promise
    })

    await waitFor(() => {
      expect(hookA.result.current.doc).toBe(fakeDoc)
      expect(hookB.result.current.doc).toBe(fakeDoc)
    })
    expect(onLoadedA).toHaveBeenCalledWith(7)
    expect(onLoadedB).toHaveBeenCalledWith(7)

    hookA.unmount()
    await flushMicrotasks()
    expect(destroy).not.toHaveBeenCalled()

    hookB.unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('keeps the shared document alive until the final subscriber unmounts', async () => {
    const fakeDoc = makeFakeDoc(12)
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({
      promise: Promise.resolve(fakeDoc),
      destroy,
    })

    const url = 'blob:refcount-12-tiles'
    const hooks = Array.from({ length: 12 }, () => renderHook(() => usePdfDocument(url)))

    await waitFor(() => {
      for (const h of hooks) {
        expect(h.result.current.doc).toBe(fakeDoc)
        expect(h.result.current.pageCount).toBe(12)
      }
    })
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)

    // Unmount 11 of 12 subscribers
    for (let i = 0; i < 11; i += 1) {
      hooks[i].unmount()
    }
    await flushMicrotasks()
    expect(destroy).not.toHaveBeenCalled()
    expect(hooks[11].result.current.doc).toBe(fakeDoc)

    // Unmount the final subscriber
    hooks[11].unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('delivers onDocumentLoaded to late subscribers without calling getDocument again', async () => {
    const fakeDoc = makeFakeDoc(9)
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({
      promise: Promise.resolve(fakeDoc),
      destroy,
    })

    const url = 'blob:late-subscriber'
    const firstCallback = vi.fn()
    const first = renderHook(() => usePdfDocument(url, firstCallback))

    await waitFor(() => {
      expect(first.result.current.doc).toBe(fakeDoc)
    })
    expect(firstCallback).toHaveBeenCalledWith(9)
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)

    // Late subscriber (e.g. ZoomDialog opened after PdfFirstPage resolved)
    const lateCallback = vi.fn()
    const late = renderHook(() => usePdfDocument(url, lateCallback))

    await waitFor(() => {
      expect(late.result.current.doc).toBe(fakeDoc)
      expect(late.result.current.pageCount).toBe(9)
      expect(late.result.current.loading).toBe(false)
    })
    expect(lateCallback).toHaveBeenCalledWith(9)
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)

    first.unmount()
    late.unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('reports errors to all subscribers and evicts failed entries so retries call getDocument again', async () => {
    const firstAttempt = createDeferred<PDFDocumentProxy>()
    const destroyFirst = vi.fn()
    pdf.getDocument.mockReturnValueOnce({
      promise: firstAttempt.promise,
      destroy: destroyFirst,
    })

    const url = 'blob:corrupt-retry'
    const subA = renderHook(() => usePdfDocument(url))
    const subB = renderHook(() => usePdfDocument(url))

    await waitFor(() => {
      expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    })

    await act(async () => {
      firstAttempt.reject(new Error('Invalid PDF structure'))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(subA.result.current.error).toBe('Invalid PDF structure')
      expect(subB.result.current.error).toBe('Invalid PDF structure')
      expect(subA.result.current.loading).toBe(false)
      expect(subB.result.current.loading).toBe(false)
    })

    subA.unmount()
    subB.unmount()
    await flushMicrotasks()

    // Subsequent mount retries cleanly with a fresh getDocument call
    const recoveredDoc = makeFakeDoc(4)
    const destroySecond = vi.fn()
    pdf.getDocument.mockReturnValueOnce({
      promise: Promise.resolve(recoveredDoc),
      destroy: destroySecond,
    })

    const retry = renderHook(() => usePdfDocument(url))
    await waitFor(() => {
      expect(retry.result.current.doc).toBe(recoveredDoc)
      expect(retry.result.current.error).toBeNull()
    })
    expect(pdf.getDocument).toHaveBeenCalledTimes(2)

    retry.unmount()
    await flushMicrotasks()
    expect(destroySecond).toHaveBeenCalledTimes(1)
  })

  it('retries local parsing when reloadKey increments after a failed load', async () => {
    const firstAttempt = createDeferred<PDFDocumentProxy>()
    const destroyFirst = vi.fn()
    const recoveredDoc = makeFakeDoc(6)
    const destroySecond = vi.fn()
    pdf.getDocument
      .mockReturnValueOnce({ promise: firstAttempt.promise, destroy: destroyFirst })
      .mockReturnValueOnce({ promise: Promise.resolve(recoveredDoc), destroy: destroySecond })

    const { result, rerender, unmount } = renderHook(
      ({ reloadKey }: { reloadKey: number }) => usePdfDocument('blob:reload-key', undefined, reloadKey),
      { initialProps: { reloadKey: 0 } },
    )

    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(1))
    await act(async () => {
      firstAttempt.reject(new Error('Invalid PDF structure'))
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.error).toBe('Invalid PDF structure'))

    rerender({ reloadKey: 1 })
    await waitFor(() => {
      expect(result.current.doc).toBe(recoveredDoc)
      expect(result.current.pageCount).toBe(6)
      expect(result.current.error).toBeNull()
    })
    expect(pdf.getDocument).toHaveBeenCalledTimes(2)

    unmount()
    await flushMicrotasks()
    expect(destroySecond).toHaveBeenCalledTimes(1)
  })

  it('handles React StrictMode double-invocation without premature destroy or duplicate loads', async () => {
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const url = 'blob:strict-mode'
    const { unmount } = render(
      <StrictMode>
        <PdfPagePreview source={url} page={1} />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    })
    expect(destroy).not.toHaveBeenCalled()

    const fakeDoc = makeFakeDoc(5)
    await act(async () => {
      deferred.resolve(fakeDoc)
      await deferred.promise
    })

    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()
    expect(screen.queryByText('Preview unavailable.')).not.toBeInTheDocument()

    unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('releases the old document and loads the new document when source changes', async () => {
    const docA = makeFakeDoc(3)
    const docB = makeFakeDoc(8)
    const destroyA = vi.fn()
    const destroyB = vi.fn()

    pdf.getDocument
      .mockReturnValueOnce({ promise: Promise.resolve(docA), destroy: destroyA })
      .mockReturnValueOnce({ promise: Promise.resolve(docB), destroy: destroyB })

    const { result, rerender, unmount } = renderHook(
      ({ src }: { src: PdfSource }) => usePdfDocument(src),
      { initialProps: { src: 'blob:source-a' as PdfSource } },
    )

    await waitFor(() => {
      expect(result.current.doc).toBe(docA)
      expect(result.current.pageCount).toBe(3)
    })

    rerender({ src: 'blob:source-b' })
    await waitFor(() => {
      expect(result.current.doc).toBe(docB)
      expect(result.current.pageCount).toBe(8)
    })
    expect(destroyA).toHaveBeenCalledTimes(1)
    expect(destroyB).not.toHaveBeenCalled()

    unmount()
    await flushMicrotasks()
    expect(destroyB).toHaveBeenCalledTimes(1)
  })

  it('sets isEncrypted true when getDocument rejects with PasswordException', async () => {
    const passwordErr = new Error('No password given')
    passwordErr.name = 'PasswordException'
    pdf.getDocument.mockReturnValueOnce({
      promise: Promise.reject(passwordErr),
      destroy: vi.fn(),
    })

    const { result } = renderHook(() => usePdfDocument('blob:encrypted-pdf'))

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.isEncrypted).toBe(true)
    })
    expect(result.current.doc).toBeNull()
    expect(result.current.error).toMatch(/password-protected/i)
  })

  it('keeps isEncrypted false on non-password parse errors', async () => {
    pdf.getDocument.mockReturnValueOnce({
      promise: Promise.reject(new Error('Invalid PDF structure')),
      destroy: vi.fn(),
    })

    const { result } = renderHook(() => usePdfDocument('blob:malformed-pdf'))

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('Invalid PDF structure')
    })
    expect(result.current.isEncrypted).toBe(false)
  })
})

describe('usePdfPageCount and usePdfPageCountsWithStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
        }
        disconnect() {}
      },
    )
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await flushMicrotasks()
  })

  it('invokes getDocument only once across usePdfPageCount and PdfPagePreview for the same URL', async () => {
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const url = 'blob:shared-page-count-and-preview'
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })

    function CombinedConsumer() {
      const { pageCount, loading } = usePdfPageCount(url, file)
      return (
        <div>
          <span data-testid="count">{loading ? 'loading' : String(pageCount)}</span>
          <PdfPagePreview source={url} page={1} />
          <PdfPagePreview source={url} page={2} />
        </div>
      )
    }

    const { unmount } = render(<CombinedConsumer />)

    await waitFor(() => {
      expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    })
    expect(pdf.getDocument).toHaveBeenCalledWith({ url })

    const fakeDoc = makeFakeDoc(14)
    await act(async () => {
      deferred.resolve(fakeDoc)
      await deferred.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId('count')).toHaveTextContent('14')
    })
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()

    unmount()
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('falls back once to /api/v1/pdf-info when local pdfjs-dist fails in usePdfPageCount', async () => {
    pdf.getDocument.mockReturnValue({
      promise: Promise.reject(new Error('Password required')),
      destroy: vi.fn(),
    })

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      void _url
      void _init
      return {
        ok: true,
        json: async () => ({ num_pages: 9 }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const file = new File(['encrypted'], 'locked.pdf', { type: 'application/pdf' })
    const { result, unmount } = renderHook(() => usePdfPageCount('blob:locked-single', file))

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.pageCount).toBe(9)
    })
    expect(result.current.error).toBeNull()
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/pdf-info')

    unmount()
    await flushMicrotasks()
  })

  it('aborts in-flight /api/v1/pdf-info fallback in usePdfPageCount on unmount and on file replacement', async () => {
    const signals: AbortSignal[] = []
    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.reject(new Error('Malformed PDF')),
      destroy: vi.fn(),
    }))
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined
      if (signal) signals.push(signal)
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const fileA = new File(['bad-a'], 'a.pdf', { type: 'application/pdf' })
    const fileB = new File(['bad-b'], 'b.pdf', { type: 'application/pdf' })

    const { rerender, unmount } = renderHook(
      ({ url, file }: { url: PdfSource; file: File }) => usePdfPageCount(url, file),
      { initialProps: { url: 'blob:corrupt-a' as PdfSource, file: fileA } },
    )

    await waitFor(() => expect(signals).toHaveLength(1))
    expect(signals[0].aborted).toBe(false)

    // Replacing the file aborts the first fallback request and starts a new one
    rerender({ url: 'blob:corrupt-b', file: fileB })
    expect(signals[0].aborted).toBe(true)
    await waitFor(() => expect(signals).toHaveLength(2))
    expect(signals[1].aborted).toBe(false)

    // Unmounting aborts the second fallback request
    unmount()
    expect(signals[1].aborted).toBe(true)
    await flushMicrotasks()
  })

  it('deduplicates getDocument across N files shared with PdfPagePreview and preserves entries on reorder', async () => {
    const destroys: Array<ReturnType<typeof vi.fn>> = []
    pdf.getDocument.mockImplementation(({ url }: { url: string }) => {
      const destroy = vi.fn()
      destroys.push(destroy)
      const pages = url.endsWith('a') ? 3 : url.endsWith('b') ? 5 : 7
      return { promise: Promise.resolve(makeFakeDoc(pages)), destroy }
    })

    const entryA: PdfPageCountEntry = {
      key: 'k1',
      url: 'blob:multi-a',
      file: new File(['a'], 'a.pdf', { type: 'application/pdf' }),
    }
    const entryB: PdfPageCountEntry = {
      key: 'k2',
      url: 'blob:multi-b',
      file: new File(['b'], 'b.pdf', { type: 'application/pdf' }),
    }
    const entryC: PdfPageCountEntry = {
      key: 'k3',
      url: 'blob:multi-c',
      file: new File(['c'], 'c.pdf', { type: 'application/pdf' }),
    }

    function MultiConsumer({ entries }: { entries: PdfPageCountEntry[] }) {
      const { counts } = usePdfPageCountsWithStatus(entries)
      return (
        <div>
          <span data-testid="counts">{JSON.stringify(counts)}</span>
          {entries.map((entry) => (
            <PdfPagePreview key={entry.key} source={entry.url ?? null} page={1} />
          ))}
        </div>
      )
    }

    const { rerender, unmount } = render(<MultiConsumer entries={[entryA, entryB, entryC]} />)

    await waitFor(() => {
      expect(screen.getByTestId('counts')).toHaveTextContent(
        JSON.stringify({ k1: 3, k2: 5, k3: 7 }),
      )
    })
    // N = 3 files -> exactly 3 getDocument calls across usePdfPageCountsWithStatus + PdfPagePreview
    expect(pdf.getDocument).toHaveBeenCalledTimes(3)

    // Reorder entries -> zero extra getDocument or destroy calls
    rerender(<MultiConsumer entries={[entryC, entryA, entryB]} />)
    await flushMicrotasks()
    expect(pdf.getDocument).toHaveBeenCalledTimes(3)
    for (const d of destroys) {
      expect(d).not.toHaveBeenCalled()
    }

    // Remove entryB -> only entryB's loadingTask is destroyed
    rerender(<MultiConsumer entries={[entryC, entryA]} />)
    await waitFor(() => {
      expect(screen.getByTestId('counts')).toHaveTextContent(JSON.stringify({ k1: 3, k3: 7 }))
    })
    await flushMicrotasks()
    expect(destroys[1]).toHaveBeenCalledTimes(1)
    expect(destroys[0]).not.toHaveBeenCalled()
    expect(destroys[2]).not.toHaveBeenCalled()

    unmount()
    await flushMicrotasks()
    expect(destroys[0]).toHaveBeenCalledTimes(1)
    expect(destroys[2]).toHaveBeenCalledTimes(1)
  })

  it('falls back once to /api/v1/pdf-info in usePdfPageCountsWithStatus and aborts on entry removal or unmount', async () => {
    const signals: AbortSignal[] = []
    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.reject(new Error('Encrypted PDF')),
      destroy: vi.fn(),
    }))
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined
      if (signal) signals.push(signal)
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const entryA: PdfPageCountEntry = {
      key: 'k1',
      url: 'blob:multi-corrupt-a',
      file: new File(['a'], 'a.pdf', { type: 'application/pdf' }),
    }
    const entryB: PdfPageCountEntry = {
      key: 'k2',
      url: 'blob:multi-corrupt-b',
      file: new File(['b'], 'b.pdf', { type: 'application/pdf' }),
    }

    const { rerender, unmount } = renderHook(
      ({ entries }: { entries: PdfPageCountEntry[] }) => usePdfPageCountsWithStatus(entries).counts,
      { initialProps: { entries: [entryA, entryB] } },
    )

    await waitFor(() => expect(signals).toHaveLength(2))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(signals[0].aborted).toBe(false)
    expect(signals[1].aborted).toBe(false)

    // Remove entryB -> aborts only entryB's fallback request
    rerender({ entries: [entryA] })
    expect(signals[1].aborted).toBe(true)
    expect(signals[0].aborted).toBe(false)

    // Unmount -> aborts entryA's fallback request
    unmount()
    expect(signals[0].aborted).toBe(true)
    await flushMicrotasks()
  })

  it('exposes isEncrypted and skips /api/v1/pdf-info fallback when usePdfPageCount hits PasswordException', async () => {
    const passwordErr = Object.assign(new Error('No password given'), { name: 'PasswordException' })
    pdf.getDocument.mockReturnValue({
      promise: Promise.reject(passwordErr),
      destroy: vi.fn(),
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const { result, unmount } = renderHook(() =>
      usePdfPageCount('blob:locked-page-count', lockedFile),
    )

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.isEncrypted).toBe(true)
    })
    expect(result.current.pageCount).toBeNull()
    expect(result.current.error).toMatch(/password-protected/i)
    expect(fetchMock).not.toHaveBeenCalled()

    unmount()
    await flushMicrotasks()
  })

  it('detects encrypted PDFs in usePdfEncryptedFiles, ignores non-PDF files, and clears after in-place unlock replacement', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    pdf.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      if (data[0] === 2) {
        return { promise: Promise.reject(passwordErr), destroy: vi.fn() }
      }
      return { promise: Promise.resolve(makeFakeDoc(4)), destroy: vi.fn() }
    })

    const cleanFile = new File([new Uint8Array([1])], 'clean.pdf', { type: 'application/pdf' })
    const lockedFile = new File([new Uint8Array([2])], 'locked.pdf', { type: 'application/pdf' })
    const imageFile = new File([new Uint8Array([3])], 'photo.png', { type: 'image/png' })
    vi.spyOn(cleanFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([1]).buffer)
    vi.spyOn(lockedFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([2]).buffer)
    vi.spyOn(imageFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([3]).buffer)

    const { result, rerender, unmount } = renderHook(
      ({ files }: { files: File[] }) => usePdfEncryptedFiles(files),
      { initialProps: { files: [cleanFile, lockedFile, imageFile] } },
    )

    await waitFor(() => expect(result.current.has(lockedFile)).toBe(true))
    expect(result.current.has(cleanFile)).toBe(false)
    expect(result.current.has(imageFile)).toBe(false)
    expect(pdf.getDocument).toHaveBeenCalledTimes(2)

    const unlockedFile = new File([new Uint8Array([4])], 'locked.pdf', {
      type: 'application/pdf',
    })
    vi.spyOn(unlockedFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([4]).buffer)
    rerender({ files: [cleanFile, unlockedFile, imageFile] })

    await waitFor(() => expect(result.current.size).toBe(0))
    expect(result.current.has(unlockedFile)).toBe(false)
    expect(pdf.getDocument).toHaveBeenCalledTimes(3)
    expect(pdf.getDocument.mock.calls.some(([arg]) => (arg as { data?: Uint8Array }).data?.[0] === 3)).toBe(false)

    unmount()
    await flushMicrotasks()
  })

  it('reports encryptedKeys in usePdfPageCountsWithStatus and clears them when a key is replaced', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    pdf.getDocument.mockImplementation(({ url }: { url: string }) => {
      if (url === 'blob:locked-count') {
        return { promise: Promise.reject(passwordErr), destroy: vi.fn() }
      }
      return { promise: Promise.resolve(makeFakeDoc(6)), destroy: vi.fn() }
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const openEntry: PdfPageCountEntry = {
      key: 'k1',
      url: 'blob:open-count',
      file: new File(['open'], 'open.pdf', { type: 'application/pdf' }),
    }
    const lockedEntry: PdfPageCountEntry = {
      key: 'k2',
      url: 'blob:locked-count',
      file: new File(['locked'], 'locked.pdf', { type: 'application/pdf' }),
    }
    const { result, rerender, unmount } = renderHook(
      ({ entries }: { entries: PdfPageCountEntry[] }) => usePdfPageCountsWithStatus(entries),
      { initialProps: { entries: [openEntry, lockedEntry] } },
    )

    await waitFor(() => {
      expect(result.current.counts).toEqual({ k1: 6 })
      expect(result.current.encryptedKeys).toEqual({ k2: true })
    })
    expect(fetchMock).not.toHaveBeenCalled()

    rerender({
      entries: [
        openEntry,
        {
          key: 'k2',
          url: 'blob:unlocked-count',
          file: new File(['unlocked'], 'locked.pdf', { type: 'application/pdf' }),
        },
      ],
    })
    await waitFor(() => {
      expect(result.current.counts).toEqual({ k1: 6, k2: 6 })
      expect(result.current.encryptedKeys).toEqual({})
    })

    unmount()
    await flushMicrotasks()
  })

  it('re-parses a source in usePdfDocumentCache when its File instance is replaced under the same id', async () => {
    const lockedFile = new File(['locked-bytes'], 'secret.pdf', { type: 'application/pdf' })
    const unlockedFile = new File(['unlocked-bytes'], 'secret.pdf', { type: 'application/pdf' })

    const passwordErr = new Error('Password required')
    passwordErr.name = 'PasswordException'
    const destroyLocked = vi.fn()
    const destroyUnlocked = vi.fn()

    pdf.getDocument
      .mockReturnValueOnce({ promise: Promise.reject(passwordErr), destroy: destroyLocked })
      .mockReturnValueOnce({ promise: Promise.resolve(makeFakeDoc(5)), destroy: destroyUnlocked })

    const { result, rerender, unmount } = renderHook(
      ({ entries }: { entries: Array<{ id: string; file: File }> }) =>
        usePdfDocumentCache(entries),
      { initialProps: { entries: [{ id: 'pdf-1', file: lockedFile }] } },
    )

    await waitFor(() => {
      expect(result.current['pdf-1']?.isEncrypted).toBe(true)
    })

    rerender({ entries: [{ id: 'pdf-1', file: unlockedFile }] })

    await waitFor(() => {
      expect(result.current['pdf-1']?.isEncrypted).toBe(false)
      expect(result.current['pdf-1']?.pageCount).toBe(5)
    })
    expect(destroyLocked).toHaveBeenCalledTimes(1)
    expect(pdf.getDocument).toHaveBeenCalledTimes(2)

    unmount()
    expect(destroyUnlocked).toHaveBeenCalledTimes(1)
  })

  it('clears stale doc/error/isEncrypted immediately on the render when source changes', async () => {
    const firstDoc = makeFakeDoc(3)
    const secondDeferred = createDeferred<PDFDocumentProxy>()
    pdf.getDocument
      .mockReturnValueOnce({ promise: Promise.resolve(firstDoc), destroy: vi.fn() })
      .mockReturnValueOnce({ promise: secondDeferred.promise, destroy: vi.fn() })

    const fileA = new File(['%PDF-1.4 A'], 'a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4 B'], 'b.pdf', { type: 'application/pdf' })
    vi.spyOn(fileA, 'arrayBuffer').mockResolvedValue(new Uint8Array([37, 80, 68, 70]).buffer)
    vi.spyOn(fileB, 'arrayBuffer').mockResolvedValue(new Uint8Array([37, 80, 68, 70]).buffer)

    const observedDuringSwitch: Array<{
      source: File | null
      doc: PDFDocumentProxy | null
      loading: boolean
    }> = []

    const { result, rerender, unmount } = renderHook(
      ({ source }: { source: File | null }) => {
        const state = usePdfDocument(source)
        observedDuringSwitch.push({ source, doc: state.doc, loading: state.loading })
        return state
      },
      { initialProps: { source: fileA as File | null } },
    )

    await waitFor(() => {
      expect(result.current.doc).toBe(firstDoc)
      expect(result.current.loading).toBe(false)
    })

    observedDuringSwitch.length = 0
    rerender({ source: fileB })

    // On the very first render with fileB (before effects flush), firstDoc must not leak.
    expect(observedDuringSwitch[0]).toEqual({ source: fileB, doc: null, loading: true })

    const secondDoc = makeFakeDoc(5)
    await act(async () => {
      secondDeferred.resolve(secondDoc)
      await secondDeferred.promise
    })

    await waitFor(() => {
      expect(result.current.doc).toBe(secondDoc)
      expect(result.current.loading).toBe(false)
    })

    unmount()
    await flushMicrotasks()
  })

  it('pre-scans 20 x 30 MB unencrypted PDFs via bounded byte slices (<= 2.5 MiB total) without calling getDocument', async () => {
    const thirtyMb = 30 * 1024 * 1024
    const headBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n')
    const tailBytes = new TextEncoder().encode(
      '\nxref\n0 2\ntrailer << /Size 2 /Root 1 0 R >>\nstartxref\n123456\n%%EOF\n',
    )
    let totalBytesRead = 0
    const sliceCounts: number[] = []
    const fullReadCounts: number[] = []

    const files = Array.from({ length: 20 }, (_, idx) => {
      const file = new File([], `batch-${idx + 1}.pdf`, { type: 'application/pdf' })
      Object.defineProperty(file, 'size', { value: thirtyMb, configurable: true })
      let slices = 0
      let fullReads = 0
      Object.defineProperty(file, 'arrayBuffer', {
        configurable: true,
        value: async () => {
          fullReads += 1
          return new ArrayBuffer(0)
        },
      })
      Object.defineProperty(file, 'slice', {
        configurable: true,
        value: (start = 0, end = thirtyMb) => {
          slices += 1
          const clampedStart = Math.max(0, Math.min(thirtyMb, start))
          const clampedEnd = Math.max(clampedStart, Math.min(thirtyMb, end))
          const length = clampedEnd - clampedStart
          const chunk = new Uint8Array(length)
          chunk.fill(0x20)
          if (clampedStart < headBytes.length) {
            const copyLen = Math.min(headBytes.length - clampedStart, length)
            chunk.set(headBytes.subarray(clampedStart, clampedStart + copyLen), 0)
          }
          const tailOffset = thirtyMb - tailBytes.length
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
              totalBytesRead += length
              return chunk.buffer
            },
          } as unknown as Blob
        },
      })
      sliceCounts.push(0)
      fullReadCounts.push(0)
      Object.defineProperty(file, '__stats', {
        value: () => ({ slices, fullReads }),
      })
      return file
    })

    const { result, unmount } = renderHook(() => usePdfEncryptedFiles(files, true))

    await waitFor(() => {
      expect(totalBytesRead).toBe(20 * 128 * 1024)
    })
    await flushMicrotasks()

    expect(result.current.size).toBe(0)
    expect(totalBytesRead).toBeLessThanOrEqual(2.5 * 1024 * 1024)
    expect(pdf.getDocument).not.toHaveBeenCalled()
    for (const file of files) {
      const stats = (file as File & { __stats: () => { slices: number; fullReads: number } }).__stats()
      expect(stats.slices).toBe(2)
      expect(stats.fullReads).toBe(0)
    }

    unmount()
    await flushMicrotasks()
  })

  it('keeps in-flight probes alive across 40 array-reference updates with 0 aborts and 1 probe per unique File', async () => {
    const deferreds = Array.from({ length: 4 }, () => createDeferred<PDFDocumentProxy>())
    const destroys: Array<() => void> = []
    let callIndex = 0
    pdf.getDocument.mockImplementation(() => {
      const destroy = vi.fn()
      destroys.push(destroy)
      const deferred = deferreds[callIndex++]
      return { promise: deferred.promise, destroy }
    })

    const makeFallbackPdf = (name: string) => {
      const content = `%PDF-1.7\ntrailer << /Encrypt 3 0 R >>\nstartxref\n10\n%%EOF`
      const file = new File([content], name, { type: 'application/pdf' })
      return file
    }

    const files = [
      makeFallbackPdf('a.pdf'),
      makeFallbackPdf('b.pdf'),
      makeFallbackPdf('c.pdf'),
      makeFallbackPdf('d.pdf'),
    ]
    const sliceSpies = files.map((file) => vi.spyOn(file, 'slice'))

    const { result, rerender, unmount } = renderHook(
      ({ list }: { list: File[] }) => usePdfEncryptedFiles(list, true),
      { initialProps: { list: [...files] } },
    )

    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(2))

    // Simulate 40 status-transition commits producing new array references with identical File instances.
    for (let i = 0; i < 40; i += 1) {
      rerender({ list: [...files] })
    }
    await flushMicrotasks()

    expect(pdf.getDocument).toHaveBeenCalledTimes(2)
    expect(destroys[0]).not.toHaveBeenCalled()
    expect(destroys[1]).not.toHaveBeenCalled()

    await act(async () => {
      deferreds[0].resolve(makeFakeDoc(1))
      deferreds[1].resolve(makeFakeDoc(1))
      await Promise.resolve()
    })
    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(4))

    await act(async () => {
      deferreds[2].resolve(makeFakeDoc(1))
      deferreds[3].resolve(makeFakeDoc(1))
      await Promise.resolve()
    })
    await flushMicrotasks()

    expect(result.current.size).toBe(0)
    expect(pdf.getDocument).toHaveBeenCalledTimes(4)
    for (const spy of sliceSpies) {
      expect(spy).toHaveBeenCalledTimes(1)
    }

    unmount()
    await flushMicrotasks()
  })

  it('detects standard-trailer, xref-stream, and linearized user-password PDFs, ignores owner-password-only PDFs, and clears after unlock replacement', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    const decoder = new TextDecoder('latin1')
    pdf.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      const text = decoder.decode(data)
      if (text.includes('OWNER_ONLY')) {
        return { promise: Promise.resolve(makeFakeDoc(2)), destroy: vi.fn() }
      }
      if (text.includes('/Encrypt')) {
        return { promise: Promise.reject(passwordErr), destroy: vi.fn() }
      }
      return { promise: Promise.resolve(makeFakeDoc(2)), destroy: vi.fn() }
    })

    const standardLocked = new File(
      ['%PDF-1.7\ntrailer << /Size 3 /Root 1 0 R /Encrypt 2 0 R >>\nstartxref\n10\n%%EOF'],
      'standard-locked.pdf',
      { type: 'application/pdf' },
    )
    const xrefLocked = new File(
      ['%PDF-1.7\n3 0 obj << /Type /XRef /Encrypt 2 0 R /Root 1 0 R >> stream\n00\nendstream endobj\nstartxref\n10\n%%EOF'],
      'xref-locked.pdf',
      { type: 'application/pdf' },
    )
    const linearizedLocked = new File(
      ['%PDF-1.7\n1 0 obj << /Linearized 1 >> endobj\ntrailer << /Encrypt 5 0 R >>\nstartxref\n10\n%%EOF'],
      'linearized-locked.pdf',
      { type: 'application/pdf' },
    )
    const ownerOnly = new File(
      ['%PDF-1.7\n% OWNER_ONLY\ntrailer << /Size 3 /Root 1 0 R /Encrypt 2 0 R >>\nstartxref\n10\n%%EOF'],
      'owner-only.pdf',
      { type: 'application/pdf' },
    )

    const { result, rerender, unmount } = renderHook(
      ({ files }: { files: File[] }) => usePdfEncryptedFiles(files, true),
      { initialProps: { files: [standardLocked, xrefLocked, linearizedLocked, ownerOnly] } },
    )

    await waitFor(() => {
      expect(result.current.has(standardLocked)).toBe(true)
      expect(result.current.has(xrefLocked)).toBe(true)
      expect(result.current.has(linearizedLocked)).toBe(true)
    })
    expect(result.current.has(ownerOnly)).toBe(false)
    expect(pdf.getDocument).toHaveBeenCalledTimes(4)

    // Replace locked files with valid unencrypted PDFs: cleared without invoking getDocument again.
    const unlockedPdf = new File(
      ['%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Size 2 /Root 1 0 R >>\nstartxref\n10\n%%EOF'],
      'standard-locked.pdf',
      { type: 'application/pdf' },
    )
    rerender({ files: [unlockedPdf, ownerOnly] })

    await waitFor(() => expect(result.current.size).toBe(0))
    await flushMicrotasks()
    expect(pdf.getDocument).toHaveBeenCalledTimes(4)

    unmount()
    await flushMicrotasks()
  })

  it('cancels a removed in-flight probe without aborting a surviving probe', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    const deferredA = createDeferred<PDFDocumentProxy>()
    const deferredB = createDeferred<PDFDocumentProxy>()
    const destroys: Record<string, ReturnType<typeof vi.fn>> = {}

    pdf.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      const text = new TextDecoder().decode(data)
      const id = text.includes('probeA') ? 'A' : 'B'
      const destroy = vi.fn()
      destroys[id] = destroy
      return { promise: (id === 'A' ? deferredA : deferredB).promise, destroy }
    })

    const fileA = new File(
      ['%PDF-1.7\n% probeA\ntrailer << /Encrypt 3 0 R >>\nstartxref\n10\n%%EOF'],
      'probe-a.pdf',
      { type: 'application/pdf' },
    )
    const fileB = new File(
      ['%PDF-1.7\n% probeB\ntrailer << /Encrypt 3 0 R >>\nstartxref\n10\n%%EOF'],
      'probe-b.pdf',
      { type: 'application/pdf' },
    )

    const { result, rerender, unmount } = renderHook(
      ({ files }: { files: File[] }) => usePdfEncryptedFiles(files, true),
      { initialProps: { files: [fileA, fileB] } },
    )

    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(2))
    rerender({ files: [fileB] })
    await flushMicrotasks()

    expect(destroys.A).toHaveBeenCalledTimes(1)
    expect(destroys.B).not.toHaveBeenCalled()

    await act(async () => {
      deferredA.resolve(makeFakeDoc(1))
      deferredB.reject(passwordErr)
      await deferredB.promise.catch(() => undefined)
    })
    await waitFor(() => expect(result.current.has(fileB)).toBe(true))
    expect(result.current.has(fileA)).toBe(false)
    expect(pdf.getDocument).toHaveBeenCalledTimes(2)

    unmount()
    await flushMicrotasks()
  })

  it('keeps a shared in-flight probe alive when one of two subscribers unmounts', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument.mockReturnValue({ promise: deferred.promise, destroy })

    const shared = new File(
      ['%PDF-1.7\ntrailer << /Encrypt 4 0 R >>\nstartxref\n10\n%%EOF'],
      'shared-inflight.pdf',
      { type: 'application/pdf' },
    )

    const callerA = renderHook(() => usePdfEncryptedFiles([shared], true))
    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(1))
    const callerB = renderHook(() => usePdfEncryptedFiles([shared], true))
    await flushMicrotasks()
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)

    callerA.unmount()
    await flushMicrotasks()
    expect(destroy).not.toHaveBeenCalled()

    await act(async () => {
      deferred.reject(passwordErr)
      await deferred.promise.catch(() => undefined)
    })
    await waitFor(() => expect(callerB.result.current.has(shared)).toBe(true))
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)

    callerB.unmount()
    await flushMicrotasks()
  })

  it('shares the module-level WeakMap cache across callers, skips non-PDFs without reading bytes, and cancels removed/disabled probes', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    const deferred = createDeferred<PDFDocumentProxy>()
    const destroy = vi.fn()
    pdf.getDocument
      .mockReturnValueOnce({ promise: Promise.reject(passwordErr), destroy: vi.fn() })
      .mockReturnValueOnce({ promise: deferred.promise, destroy })

    const sharedLocked = new File(
      ['%PDF-1.7\ntrailer << /Encrypt 2 0 R >>\nstartxref\n10\n%%EOF'],
      'shared-locked.pdf',
      { type: 'application/pdf' },
    )
    const sharedSliceSpy = vi.spyOn(sharedLocked, 'slice')
    const nonPdf = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    const nonPdfSliceSpy = vi.spyOn(nonPdf, 'slice')
    const nonPdfBufSpy = vi.spyOn(nonPdf, 'arrayBuffer')

    const callerA = renderHook(() => usePdfEncryptedFiles([sharedLocked, nonPdf], true))
    await waitFor(() => expect(callerA.result.current.has(sharedLocked)).toBe(true))
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(sharedSliceSpy).toHaveBeenCalledTimes(1)
    expect(nonPdfSliceSpy).not.toHaveBeenCalled()
    expect(nonPdfBufSpy).not.toHaveBeenCalled()

    // Second caller (e.g. BatchQueuePanel alongside /workflows) reuses WeakMap cache with 0 extra reads.
    const callerB = renderHook(() => usePdfEncryptedFiles([sharedLocked], true))
    await waitFor(() => expect(callerB.result.current.has(sharedLocked)).toBe(true))
    expect(pdf.getDocument).toHaveBeenCalledTimes(1)
    expect(sharedSliceSpy).toHaveBeenCalledTimes(1)

    // Cancelling when enabled turns false destroys the in-flight fallback document.
    const cancellable = new File(
      ['%PDF-1.7\ntrailer << /Encrypt 3 0 R >>\nstartxref\n10\n%%EOF'],
      'cancellable.pdf',
      { type: 'application/pdf' },
    )
    const callerC = renderHook(
      ({ enabled }: { enabled: boolean }) => usePdfEncryptedFiles([cancellable], enabled),
      { initialProps: { enabled: true } },
    )
    await waitFor(() => expect(pdf.getDocument).toHaveBeenCalledTimes(2))
    callerC.rerender({ enabled: false })
    await flushMicrotasks()
    expect(destroy).toHaveBeenCalledTimes(1)

    callerA.unmount()
    callerB.unmount()
    callerC.unmount()
    await flushMicrotasks()
  })

  it('caches lightweight metadata on acquireDocument resolve and PasswordException while still destroying loadingTask on release', async () => {
    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    const destroyByByte = new Map<number, ReturnType<typeof vi.fn>>()
    pdf.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      const destroy = vi.fn()
      destroyByByte.set(data[0], destroy)
      if (data[0] === 2) {
        return { promise: Promise.reject(passwordErr), destroy }
      }
      return { promise: Promise.resolve(makeFakeDoc(data[0] === 1 ? 7 : 11)), destroy }
    })

    const cleanFile = new File([new Uint8Array([1])], 'clean.pdf', { type: 'application/pdf' })
    const lockedFile = new File([new Uint8Array([2])], 'locked.pdf', { type: 'application/pdf' })
    vi.spyOn(cleanFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([1]).buffer)
    vi.spyOn(lockedFile, 'arrayBuffer').mockResolvedValue(new Uint8Array([2]).buffer)

    const { result, rerender, unmount } = renderHook(
      ({ files }: { files: File[] }) => usePdfEncryptedFiles(files),
      { initialProps: { files: [cleanFile, lockedFile] } },
    )

    await waitFor(() => expect(result.current.has(lockedFile)).toBe(true))
    await waitFor(() => expect(getCachedPdfMetadata(cleanFile)).toEqual({ pageCount: 7, isEncrypted: false }))
    expect(getCachedPdfMetadata(lockedFile)).toEqual({ pageCount: null, isEncrypted: true })
    // releaseDocument still destroys the loadingTask so PDFDocumentProxy/ArrayBuffer are not retained.
    expect(destroyByByte.get(1)).toHaveBeenCalledTimes(1)
    expect(destroyByByte.get(2)).toHaveBeenCalledTimes(1)

    // Inline-unlocked replacement File is a distinct Blob identity and misses until probed.
    const unlockedReplacement = new File([new Uint8Array([3])], 'locked.pdf', {
      type: 'application/pdf',
    })
    vi.spyOn(unlockedReplacement, 'arrayBuffer').mockResolvedValue(new Uint8Array([3]).buffer)
    expect(getCachedPdfMetadata(unlockedReplacement)).toBeUndefined()

    rerender({ files: [cleanFile, unlockedReplacement] })
    await waitFor(() =>
      expect(getCachedPdfMetadata(unlockedReplacement)).toEqual({
        pageCount: 11,
        isEncrypted: false,
      }),
    )
    expect(destroyByByte.get(3)).toHaveBeenCalledTimes(1)

    unmount()
    await flushMicrotasks()
  })
})
