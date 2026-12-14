import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'

const mocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/split',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div data-testid="pdf-modal" />,
}))

import AddPageNumbersPage from '../add-page-numbers/page'
import MergePage from '../merge/page'
import PdfToImagesPage from '../pdf-to-images/page'
import SplitPage from '../split/page'
import WatermarkPage from '../watermark/page'

function makeFakeDoc(numPages = 4): PDFDocumentProxy {
  const fakePage = {
    getViewport: () => ({ width: 200, height: 280 }),
    render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
  }
  return {
    numPages,
    getPage: vi.fn().mockResolvedValue(fakePage),
  } as unknown as PDFDocumentProxy
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('Single-parse PDF page counting across migrated tool pages', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve(makeFakeDoc(4)),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => `blob:dedup-test-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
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
        unobserve() {}
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('calls getDocument once on /split across usePdfPageCount and PdfPagePreview tiles', async () => {
    const { unmount } = render(<SplitPage />)
    dropFiles([new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })])

    expect((await screen.findAllByText(/4 pages/i)).length).toBeGreaterThan(0)
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-1' })
    unmount()
  })

  it('calls getDocument once on /pdf-to-images across usePdfPageCount and PdfFirstPage', async () => {
    const { unmount } = render(<PdfToImagesPage />)
    dropFiles([new File(['%PDF-1.4'], 'slides.pdf', { type: 'application/pdf' })])

    expect((await screen.findAllByText(/4 pages/i)).length).toBeGreaterThan(0)
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-1' })
    unmount()
  })

  it('calls getDocument once on /watermark across usePdfPageCount and PdfFirstPage', async () => {
    const { unmount } = render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'draft.pdf', { type: 'application/pdf' })])

    expect((await screen.findAllByText(/4 pages/i)).length).toBeGreaterThan(0)
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-1' })
    unmount()
  })

  it('calls getDocument once on /add-page-numbers across usePdfPageCount and PdfFirstPage', async () => {
    const { unmount } = render(<AddPageNumbersPage />)
    dropFiles([new File(['%PDF-1.4'], 'manual.pdf', { type: 'application/pdf' })])

    expect((await screen.findAllByText('Page 1 of 4')).length).toBeGreaterThan(0)
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-1' })
    unmount()
  })

  it('calls getDocument N times (not 2N) for N uploaded files on /merge across usePdfPageCounts and PdfPagePreview', async () => {
    const { unmount } = render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'one.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'two.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'three.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move one.pdf down' })
    await waitFor(() => {
      expect(screen.getAllByText(/4 pages/i).length).toBeGreaterThanOrEqual(3)
    })
    expect(mocks.getDocument).toHaveBeenCalledTimes(3)
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-1' })
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-2' })
    expect(mocks.getDocument).toHaveBeenCalledWith({ url: 'blob:dedup-test-3' })
    unmount()
  })
})
