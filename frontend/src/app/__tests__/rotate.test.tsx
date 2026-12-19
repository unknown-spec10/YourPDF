import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/rotate',
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  usePdfDocument: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

const mockPdfDoc = {
  getPage: vi.fn(async () => ({
    getViewport: () => ({ width: 600, height: 800 }),
  })),
}

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => mocks.usePdfDocument(source),
  usePdfEncryptedFiles: () => new Set<File>(),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page }: { page: number }) => <div data-testid={`pdf-page-${page}`}>Page {page}</div>,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => null,
}))

import RotatePage from '../rotate/page'

function dropPdf(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  expect(input).toBeTruthy()
  fireEvent.change(input!, { target: { files: [file] } })
}

describe('Rotate PDF recovery controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 0,
      error: null,
      isEncrypted: false,
      loading: false,
    })
    URL.createObjectURL = vi.fn(() => 'blob:rotate-test')
    URL.revokeObjectURL = vi.fn()
  })

  it('shows inline unlock card with Open Unlock PDF handoff for password-protected PDFs', async () => {
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'This PDF is password-protected. Unlock it first before continuing.',
        isEncrypted: true,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    dropPdf(file)

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByText(/This PDF is password-protected/i)).toBeInTheDocument()
    expect(screen.queryByText('No document loaded')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Open Unlock PDF/i }))

    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', file)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Frotate')
    })
  })

  it('shows fallback link to /unlock when IndexedDB handoff fails', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('IndexedDB unavailable'))
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'This PDF is password-protected.',
        isEncrypted: true,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    dropPdf(file)

    fireEvent.click(await screen.findByRole('button', { name: /Open Unlock PDF/i }))

    const fallbackLink = await screen.findByRole('link', { name: /Open Unlock PDF directly/i })
    expect(fallbackLink).toHaveAttribute('href', '/unlock?returnTo=%2Frotate')
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('shows AlertBanner with parse error and Choose another file for malformed PDFs', async () => {
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'Invalid PDF structure.',
        isEncrypted: false,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['not-a-pdf'], 'broken.pdf', { type: 'application/pdf' })
    dropPdf(file)

    const alertText = await screen.findByText('Invalid PDF structure.')
    expect(alertText.closest('[role="alert"]')).toBeTruthy()
    expect(screen.queryByText('No document loaded')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Unlock this PDF/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Choose another file' }))

    await waitFor(() => {
      expect(screen.queryByText('Invalid PDF structure.')).not.toBeInTheDocument()
    })
  })
})

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function getAddMoreInput(): HTMLInputElement {
  const addMoreBtn = screen.getByRole('button', { name: 'Add more files' })
  const input = addMoreBtn.nextElementSibling as HTMLInputElement | null
  if (!input || input.tagName !== 'INPUT') {
    throw new Error('Expected sibling file input after Add more files button')
  }
  return input
}

describe('RotatePage single-file batch escalation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/rotate'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? mockPdfDoc : null,
      pageCount: url ? 2 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))
    URL.createObjectURL = vi.fn(() => 'blob:rotate-doc')
    URL.revokeObjectURL = vi.fn()
  })

  it('switches to batch controls and carries non-zero single-file rotation and custom angle', async () => {
    render(<RotatePage />)

    const first = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })

    dropFiles([first])
    expect(await screen.findByText('first.pdf')).toBeInTheDocument()
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    expect(screen.getByText('Apply to')).toBeInTheDocument()

    // Rotate 180° + 15° custom angle in single-file mode
    fireEvent.click(screen.getByRole('button', { name: '180°' }))
    fireEvent.change(screen.getByLabelText('Custom rotation angle in degrees (clockwise)'), {
      target: { value: '15' },
    })

    // Escalate via Add more files
    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(screen.getByText('first.pdf')).toBeInTheDocument()
    expect(screen.getByText('second.pdf')).toBeInTheDocument()

    // Single-file "Apply to" switches to batch rotation readout showing 195°
    await waitFor(() => {
      expect(screen.queryByText('Apply to')).toBeNull()
      expect(screen.getByText('Batch rotation')).toBeInTheDocument()
      expect(screen.getByText('195°')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Process 2 files' })).not.toBeDisabled()
  })

  it('falls back to 90° batch default when escalating with no single-file rotation set', async () => {
    render(<RotatePage />)

    const first = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })

    dropFiles([first])
    expect(await screen.findByText('first.pdf')).toBeInTheDocument()

    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })

    await waitFor(() => {
      expect(screen.getByTestId('batch-queue').children).toHaveLength(2)
      expect(screen.getByText('Batch rotation')).toBeInTheDocument()
      expect(screen.getByText('90°')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Process 2 files' })).not.toBeDisabled()
  })
})

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type MockPdfPage = {
  getViewport: () => { width: number; height: number }
  cleanup: ReturnType<typeof vi.fn>
}

describe('RotatePage deferred parallel orientation scan', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/rotate'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:rotate-scan')
    URL.revokeObjectURL = vi.fn()
  })

  it('makes zero doc.getPage calls when loading a PDF in default all mode', async () => {
    const getPage = vi.fn(async () => ({
      getViewport: () => ({ width: 600, height: 800 }),
      cleanup: vi.fn(),
    }))
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 10 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' }))

    expect(await screen.findByText('sample.pdf')).toBeInTheDocument()
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    await Promise.resolve()

    expect(getPage).not.toHaveBeenCalled()

    // Rotating in default 'all' mode should also avoid orientation scans
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (90°)' })).toBeInTheDocument()
    expect(getPage).not.toHaveBeenCalled()
  })

  it('scans once on Portrait/Landscape selection, calls cleanup() per page, and caches across switches', async () => {
    const cleanupSpies: Array<ReturnType<typeof vi.fn>> = []
    const getPage = vi.fn(async (pageNum: number) => {
      const cleanup = vi.fn()
      cleanupSpies.push(cleanup)
      return {
        // Pages 1, 3 are portrait; pages 2, 4 are landscape
        getViewport: () =>
          pageNum % 2 === 0 ? { width: 800, height: 600 } : { width: 600, height: 800 },
        cleanup,
      }
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 4 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'mixed.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    expect(getPage).not.toHaveBeenCalled()

    // Select Landscape -> triggers a single scan across all 4 pages
    fireEvent.click(screen.getByRole('button', { name: 'Landscape' }))

    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(4)
      expect(cleanupSpies).toHaveLength(4)
      for (const spy of cleanupSpies) {
        expect(spy).toHaveBeenCalledTimes(1)
      }
    })

    // Rotate Right in Landscape mode should only rotate pages 2 and 4
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
      expect(screen.getByRole('button', { name: 'Zoom Page 2 preview (90°)' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (0°)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom Page 3 preview (0°)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom Page 4 preview (90°)' })).toBeInTheDocument()

    // Switching All -> Portrait -> Landscape should reuse cached orientations without rescanning
    fireEvent.click(screen.getByRole('button', { name: 'All (4)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Portrait (2)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Left' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (270°)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom Page 2 preview (90°)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom Page 3 preview (270°)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom Page 4 preview (90°)' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Landscape (2)' }))
    await Promise.resolve()
    expect(getPage).toHaveBeenCalledTimes(4)
  })

  it('bounds concurrency to 6 and finishes without restarting when switching Portrait to Landscape mid-scan', async () => {
    const deferredByPage = new Map<number, Deferred<MockPdfPage>>()
    let active = 0
    let maxActive = 0
    const cleanups: Array<ReturnType<typeof vi.fn>> = []

    const getPage = vi.fn((pageNum: number) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const deferred = createDeferred<MockPdfPage>()
      deferredByPage.set(pageNum, deferred)
      return deferred.promise
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 12 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'twelve.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))

    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(6)
    })
    expect(maxActive).toBe(6)

    // Switching directly from Portrait to Landscape keeps needsOrientations true without restarting
    fireEvent.click(screen.getByRole('button', { name: 'Landscape' }))
    await Promise.resolve()
    expect(getPage).toHaveBeenCalledTimes(6)

    // Resolve first wave (pages 1..6) -> launches pages 7..12
    for (let p = 1; p <= 6; p++) {
      const cleanup = vi.fn()
      cleanups.push(cleanup)
      active -= 1
      deferredByPage.get(p)!.resolve({
        getViewport: () => ({ width: 800, height: 600 }),
        cleanup,
      })
    }

    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(12)
    })
    expect(maxActive).toBe(6)

    // Resolve second wave (pages 7..12)
    for (let p = 7; p <= 12; p++) {
      const cleanup = vi.fn()
      cleanups.push(cleanup)
      active -= 1
      deferredByPage.get(p)!.resolve({
        getViewport: () => ({ width: 800, height: 600 }),
        cleanup,
      })
    }

    await waitFor(() => {
      expect(cleanups).toHaveLength(12)
      for (const cleanup of cleanups) {
        expect(cleanup).toHaveBeenCalledTimes(1)
      }
    })
    expect(getPage).toHaveBeenCalledTimes(12)
    expect(maxActive).toBe(6)
  })

  it('cancels in-flight orientation scans on unmount and cleans up already-fetched pages', async () => {
    const deferredByPage = new Map<number, Deferred<MockPdfPage>>()
    const getPage = vi.fn((pageNum: number) => {
      const deferred = createDeferred<MockPdfPage>()
      deferredByPage.set(pageNum, deferred)
      return deferred.promise
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 12 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    const { unmount } = render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'cancel-unmount.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(6)
    })

    unmount()

    const cleanups: Array<ReturnType<typeof vi.fn>> = []
    for (let p = 1; p <= 6; p++) {
      const cleanup = vi.fn()
      cleanups.push(cleanup)
      deferredByPage.get(p)!.resolve({
        getViewport: () => ({ width: 600, height: 800 }),
        cleanup,
      })
    }

    await waitFor(() => {
      for (const cleanup of cleanups) {
        expect(cleanup).toHaveBeenCalledTimes(1)
      }
    })
    expect(getPage).toHaveBeenCalledTimes(6)
  })

  it('cancels in-flight scans when replacing the file or returning to all mode', async () => {
    const deferredByPage = new Map<number, Deferred<MockPdfPage>>()
    const getPage1 = vi.fn((pageNum: number) => {
      const deferred = createDeferred<MockPdfPage>()
      deferredByPage.set(pageNum, deferred)
      return deferred.promise
    })
    const getPage2 = vi.fn(async () => ({
      getViewport: () => ({ width: 800, height: 600 }),
      cleanup: vi.fn(),
    }))
    const doc1 = { getPage: getPage1 }
    const doc2 = { getPage: getPage2 }

    let urlSeq = 0
    URL.createObjectURL = vi.fn(() => `blob:rotate-file-${++urlSeq}`)

    mocks.usePdfDocument.mockImplementation((url: unknown) => {
      if (url === 'blob:rotate-file-1') {
        return { doc: doc1, pageCount: 12, error: null, isEncrypted: false, loading: false }
      }
      if (url === 'blob:rotate-file-2') {
        return { doc: doc2, pageCount: 3, error: null, isEncrypted: false, loading: false }
      }
      return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
    })

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf' }))
    expect(await screen.findByText('first.pdf')).toBeInTheDocument()

    // Start scan in Portrait, then return to All mid-scan
    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))
    await waitFor(() => {
      expect(getPage1).toHaveBeenCalledTimes(6)
    })

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    for (let p = 1; p <= 6; p++) {
      deferredByPage.get(p)!.resolve({
        getViewport: () => ({ width: 600, height: 800 }),
        cleanup: vi.fn(),
      })
    }
    await Promise.resolve()
    expect(getPage1).toHaveBeenCalledTimes(6)

    // Restart scan in Portrait, then replace the file mid-scan
    deferredByPage.clear()
    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))
    await waitFor(() => {
      expect(getPage1).toHaveBeenCalledTimes(12)
    })

    // Remove current file and drop a replacement PDF
    fireEvent.click(screen.getByRole('button', { name: /Remove/i }))
    dropPdf(new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf' }))
    expect(await screen.findByText('second.pdf')).toBeInTheDocument()

    for (let p = 1; p <= 6; p++) {
      deferredByPage.get(p)?.resolve({
        getViewport: () => ({ width: 600, height: 800 }),
        cleanup: vi.fn(),
      })
    }
    await Promise.resolve()

    // Old doc did not fetch pages 7..12 after replacement, and new doc has 0 calls in 'all' mode
    expect(getPage1).toHaveBeenCalledTimes(12)
    expect(getPage2).not.toHaveBeenCalled()

    // Selecting Landscape scans the replacement document once
    fireEvent.click(screen.getByRole('button', { name: 'Landscape' }))
    await waitFor(() => {
      expect(getPage2).toHaveBeenCalledTimes(3)
    })
  })

  it('surfaces orientation scan failure, blocks targeted actions, and recovers on retry', async () => {
    let shouldFail = true
    const getPage = vi.fn(async (pageNum: number) => {
      if (shouldFail && pageNum === 2) {
        throw new Error('PDF worker failure')
      }
      return {
        getViewport: () => ({ width: 800, height: 600 }),
        cleanup: vi.fn(),
      }
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 4 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'flaky.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Landscape' }))
    // The failure is surfaced; targeted presets stay disabled (never guess targets).
    expect(await screen.findByText(/targeting is paused/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Right' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (0°)' })).toBeInTheDocument()

    // Retry with the worker healthy again: scan completes and Landscape targets work.
    shouldFail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry detection' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Rotate Right' })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (90°)' })).toBeInTheDocument()
  })

  it('blocks batch presets while the deferred orientation scan is in flight', async () => {
    const deferredByPage = new Map<number, Deferred<MockPdfPage>>()
    const getPage = vi.fn((pageNum: number) => {
      const deferred = createDeferred<MockPdfPage>()
      deferredByPage.set(pageNum, deferred)
      return deferred.promise
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 3 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'deferred.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledTimes(3)
    })
    expect(screen.getByText(/Detecting page orientations/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Right' })).toBeDisabled()

    // Even a dispatched click must not bake rotations for unscanned pages.
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (0°)' })).toBeInTheDocument()

    for (let p = 1; p <= 3; p++) {
      deferredByPage.get(p)!.resolve({
        getViewport: () => ({ width: 600, height: 800 }),
        cleanup: vi.fn(),
      })
    }
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Rotate Right' })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))
    expect(screen.getByRole('button', { name: 'Zoom Page 1 preview (90°)' })).toBeInTheDocument()
  })

  it('benchmark: 300-page PDF makes 0 initial getPage calls and scans in bounded parallel time', async () => {
    const PAGE_COUNT = 300
    const WORKER_LATENCY_MS = 2
    let active = 0
    let maxActive = 0
    let cleanupCalls = 0

    const getPage = vi.fn(async (pageNum: number) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, WORKER_LATENCY_MS))
      active -= 1
      return {
        getViewport: () =>
          pageNum % 2 === 0 ? { width: 800, height: 600 } : { width: 600, height: 800 },
        cleanup: () => {
          cleanupCalls += 1
        },
      }
    })
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? PAGE_COUNT : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'large-300.pdf', { type: 'application/pdf' }))
    expect(await screen.findByText('large-300.pdf')).toBeInTheDocument()
    await Promise.resolve()

    // Initial load in 'all' mode: 0 getPage calls (vs 300 previously)
    expect(getPage).toHaveBeenCalledTimes(0)

    // Lazy parallel scan when selecting Portrait
    const scanStart = performance.now()
    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))

    await waitFor(
      () => {
        expect(cleanupCalls).toBe(PAGE_COUNT)
      },
      { timeout: 5000 },
    )
    const scanWallMs = performance.now() - scanStart

    expect(getPage).toHaveBeenCalledTimes(PAGE_COUNT)
    expect(maxActive).toBeLessThanOrEqual(6)
    expect(maxActive).toBeGreaterThan(1)
    // Sequential 300 * 2ms = 600ms+ floor; 6-way parallel completes in ~100-200ms
    // on an idle machine. The wall-clock bound is deliberately loose — timer
    // granularity on a loaded box dominates (parallelism itself is proven by
    // maxActive above); this only guards against a sequential-scan regression
    // on any reasonably responsive machine.
    expect(scanWallMs).toBeLessThan(3000)
  })
})

function makeRotatedPdfResponse(filename = 'rotated_quarterly-report.pdf') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4-rotated'], { type: 'application/pdf' }),
  }
}

describe('RotatePage dirty guard and empty orientation targets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/rotate'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:rotate-dirty')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('guards Remove, Replace, and beforeunload on rotations or custom angle, and clears on Reset all or completion', async () => {
    const fetchMock = vi.fn(async () => makeRotatedPdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    const doc = {
      getPage: vi.fn(async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        cleanup: vi.fn(),
      })),
    }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 2 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'quarterly-report.pdf', { type: 'application/pdf' }))
    expect(await screen.findByText('quarterly-report.pdf')).toBeInTheDocument()

    // Clean state: beforeunload not prevented and Remove file proceeds immediately
    const cleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload)
    expect(cleanUnload.defaultPrevented).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Re-load and rotate a page -> dirty guard activates
    dropPdf(new File(['%PDF-1.4'], 'quarterly-report.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Rotate Right' }))

    const dirtyUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyUnload)
    expect(dirtyUnload.defaultPrevented).toBe(true)

    // Remove opens confirmation dialog
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByText('quarterly-report.pdf')).toBeInTheDocument()

    // Replace opens confirmation dialog naming current and incoming files
    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(
      -1,
    ) as HTMLInputElement
    const replacement = new File(['%PDF-1.4'], 'next-report.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Replacing quarterly-report\.pdf with next-report\.pdf will discard your unsaved changes in Rotate PDF\./,
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    // Reset all clears the dirty guard
    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    const afterResetUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterResetUnload)
    expect(afterResetUnload.defaultPrevented).toBe(false)

    // Non-zero custom angle also activates dirty guard
    fireEvent.change(screen.getByLabelText('Custom rotation angle in degrees (clockwise)'), {
      target: { value: '12' },
    })
    const customAngleUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(customAngleUnload)
    expect(customAngleUnload.defaultPrevented).toBe(true)

    // Clearing the custom angle field back to empty is not an unsaved edit.
    fireEvent.change(screen.getByLabelText('Custom rotation angle in degrees (clockwise)'), {
      target: { value: '' },
    })
    const clearedAngleUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clearedAngleUnload)
    expect(clearedAngleUnload.defaultPrevented).toBe(false)
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeDisabled()

    // Re-enter a custom angle so completion clears a dirty state.
    fireEvent.change(screen.getByLabelText('Custom rotation angle in degrees (clockwise)'), {
      target: { value: '12' },
    })

    // Completing the job clears the dirty guard so Remove proceeds without prompting
    fireEvent.click(screen.getByRole('button', { name: 'Rotate PDF' }))
    expect(await screen.findByText('PDF Rotated!')).toBeInTheDocument()

    const doneUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(doneUnload)
    expect(doneUnload.defaultPrevented).toBe(false)
  })

  it('shows scanned orientation counts, disables controls on empty Landscape target, guards customAngle, and recovers via Switch to All', async () => {
    const getPage = vi.fn(async () => ({
      getViewport: () => ({ width: 600, height: 800 }),
      cleanup: vi.fn(),
    }))
    const doc = { getPage }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 6 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'all-portrait.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    // Before scan: labels have no counts and lazy scan has not started
    expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Portrait' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Landscape' })).toBeInTheDocument()
    expect(getPage).not.toHaveBeenCalled()

    // Click Landscape -> triggers scan -> 0 landscape pages
    fireEvent.click(screen.getByRole('button', { name: 'Landscape' }))

    expect(await screen.findByRole('button', { name: 'All (6)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Portrait (6)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Landscape (0)' })).toBeInTheDocument()

    // Inline warning banner appears with Switch to All button
    const warningText = screen.getByText(/No landscape pages in this document\./i)
    expect(warningText.closest('[role="alert"]')).toBeTruthy()
    const switchBtn = screen.getByRole('button', { name: 'Switch to All' })

    // All three Quick presets and both Custom angle controls are disabled
    expect(screen.getByRole('button', { name: 'Rotate Left' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Rotate Right' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '180°' })).toBeDisabled()

    const angleInput = screen.getByLabelText(
      'Custom rotation angle in degrees (clockwise)',
    ) as HTMLInputElement
    const angleSlider = screen.getByLabelText('Custom rotation angle slider') as HTMLInputElement
    expect(angleInput).toBeDisabled()
    expect(angleSlider).toBeDisabled()

    // Dispatched change events must not mutate customAngle when targetPages is empty
    fireEvent.change(angleInput, { target: { value: '15' } })
    fireEvent.change(angleSlider, { target: { value: '15' } })
    expect(angleInput.value).toBe('0')
    expect(angleSlider.value).toBe('0')

    // Clicking Switch to All restores All target, hides warning, and re-enables controls
    fireEvent.click(switchBtn)
    expect(screen.getByRole('button', { name: 'All (6)' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText(/No landscape pages in this document\./i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Rotate Left' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Rotate Right' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '180°' })).not.toBeDisabled()
    expect(angleInput).not.toBeDisabled()
    expect(angleSlider).not.toBeDisabled()
  })

  it('shows empty portrait warning when all pages are landscape', async () => {
    const doc = {
      getPage: vi.fn(async () => ({
        getViewport: () => ({ width: 800, height: 600 }),
        cleanup: vi.fn(),
      })),
    }
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? doc : null,
      pageCount: url ? 3 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))

    render(<RotatePage />)
    dropPdf(new File(['%PDF-1.4'], 'all-landscape.pdf', { type: 'application/pdf' }))
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Portrait' }))

    expect(await screen.findByRole('button', { name: 'Portrait (0)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Landscape (3)' })).toBeInTheDocument()
    expect(screen.getByText(/No portrait pages in this document\./i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate Right' })).toBeDisabled()
  })

  it('uses canvas-first layout with mobileQuickBar and MobileSettingsSheet on mobile viewports', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    try {
      render(<RotatePage />)
      dropPdf(new File(['%PDF-1.4'], 'slides.pdf', { type: 'application/pdf' }))

      const quickBar = await screen.findByTestId('rotate-mobile-quick-bar')
      expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
      expect(screen.queryByText('01 — Rotation controls')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Rotation settings' })
      expect(settingsBtn).toBeInTheDocument()

      const resetAllBtn = within(quickBar).getByRole('button', { name: 'Reset all' })
      expect(resetAllBtn).toBeDisabled()
      expect(within(quickBar).getByTestId('rotate-mobile-count')).toHaveTextContent(
        '0 pages rotated',
      )

      fireEvent.click(within(quickBar).getByRole('button', { name: '+90°' }))
      expect(within(quickBar).getByTestId('rotate-mobile-count')).toHaveTextContent(
        '3 pages rotated',
      )
      expect(resetAllBtn).toBeEnabled()
      expect(within(bottomBar).getByRole('button', { name: 'Rotate PDF' })).toBeEnabled()

      // Open MobileSettingsSheet and verify Escape dismissal
      fireEvent.click(settingsBtn)
      const dialog = screen.getByRole('dialog', { name: 'Rotation settings' })
      expect(within(dialog).getByText('01 — Rotation controls')).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Rotate PDF' })).toBeEnabled()

      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'Rotation settings' })).not.toBeInTheDocument()

      // Reset all clears rotations
      fireEvent.click(resetAllBtn)
      expect(within(quickBar).getByTestId('rotate-mobile-count')).toHaveTextContent(
        '0 pages rotated',
      )
      expect(resetAllBtn).toBeDisabled()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })
})

