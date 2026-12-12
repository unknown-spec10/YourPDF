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

import PdfPagePreview from '../PdfPagePreview'
import { usePdfDocument, type PdfSource } from '../usePdfDocument'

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
})
