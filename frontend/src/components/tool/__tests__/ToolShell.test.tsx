import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { zipSync } from 'fflate'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/compress',
  takeFiles: vi.fn(),
  stashFile: vi.fn(),
  stashFiles: vi.fn(),
  clearHandoff: vi.fn(),
  failZip: false,
  failUnzip: false,
  unzipCalls: 0,
  unzipSyncCalls: 0,
  pdfDocState: {
    doc: null as unknown,
    pageCount: 0,
    loading: false,
    error: null as string | null,
    isEncrypted: false,
  },
  encryptedFileNames: new Set<string>(),
  submitJob: vi.fn(),
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) =>
    source
      ? mocks.pdfDocState
      : { doc: null, pageCount: 0, loading: false, error: null, isEncrypted: false },
  usePdfEncryptedFiles: (files: ReadonlyArray<File>, enabled = true) =>
    enabled
      ? new Set(files.filter((file) => mocks.encryptedFileNames.has(file.name)))
      : new Set<File>(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: mocks.stashFiles,
  takeFiles: mocks.takeFiles,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({
    isOpen,
    onClose,
    pdfUrl,
    fileName,
  }: {
    isOpen: boolean
    onClose: () => void
    pdfUrl: string
    fileName?: string
  }) => (
    <div
      data-testid="pdf-preview-modal"
      data-open={String(isOpen)}
      data-url={pdfUrl}
      data-filename={fileName}
    >
      <button type="button" onClick={onClose}>
        Close preview modal
      </button>
    </div>
  ),
}))

vi.mock('@/components/compare/ResultCompare', () => ({
  default: ({
    beforeFile,
    afterBlob,
    beforeLabel,
    afterLabel,
  }: {
    beforeFile: File
    afterBlob: Blob
    beforeLabel?: string
    afterLabel?: string
  }) => (
    <div
      data-testid="result-compare"
      data-before-name={beforeFile.name}
      data-after-size={String(afterBlob.size)}
      data-before-label={beforeLabel}
      data-after-label={afterLabel}
    >
      Compare before / after
    </div>
  ),
}))

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    zip: (...args: Parameters<typeof actual.zip>) => {
      if (mocks.failZip) {
        const cb = args[1] as (err: Error | null, data: Uint8Array) => void
        cb(new Error('fflate async zip failure'), new Uint8Array())
        return () => {}
      }
      return actual.zip(...args)
    },
    zipSync: (...args: Parameters<typeof actual.zipSync>) => {
      if (mocks.failZip) {
        throw new Error('fflate sync zip failure')
      }
      return actual.zipSync(...args)
    },
    unzip: (...args: Parameters<typeof actual.unzip>) => {
      mocks.unzipCalls += 1
      if (mocks.failUnzip) {
        const cb = args[args.length - 1] as (
          err: Error | null,
          data: Record<string, Uint8Array>,
        ) => void
        cb(new Error('fflate async unzip failure'), {})
        return () => {}
      }
      return actual.unzip(...args)
    },
    unzipSync: (...args: Parameters<typeof actual.unzipSync>) => {
      mocks.unzipSyncCalls += 1
      if (mocks.failUnzip) {
        throw new Error('fflate sync unzip failure')
      }
      return actual.unzipSync(...args)
    },
  }
})

import ImageResultGallery from '../ImageResultGallery'
import ToolShell, { ToolShellResetButton } from '../ToolShell'

// Shared defaults for describes that don't set their own: takeFiles must
// resolve (mount effect chains .then on it) and stash/clear must not throw.
beforeEach(() => {
  mocks.pathname = '/compress'
  mocks.takeFiles.mockResolvedValue([])
  mocks.stashFile.mockResolvedValue(undefined)
  mocks.stashFiles.mockResolvedValue(undefined)
  mocks.clearHandoff.mockResolvedValue(undefined)
  mocks.failZip = false
  mocks.failUnzip = false
  mocks.unzipCalls = 0
  mocks.unzipSyncCalls = 0
})

function pdfResponse(name = 'compressed_doc.pdf') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (header: string) => {
        const lower = header.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${name}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

const baseJob = {
  isSubmitting: false,
  isDone: false,
  isError: false,
  submitError: null,
  downloadUrl: null,
  resultBlob: null,
  notice: null,
  fileName: null,
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeFiles(count: number): File[] {
  return Array.from(
    { length: count },
    (_, index) => new File(['%PDF-1.4'], `doc-${index + 1}.pdf`, { type: 'application/pdf' }),
  )
}

const defaultBatchConfig = {
  endpoint: '/api/v1/compress',
  buildFormData: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return form
  },
  concurrency: 2,
  operation: 'compressed',
}

function renderShell(overrides: Partial<Parameters<typeof ToolShell>[0]> = {}) {
  const {
    supportsBatch = true,
    batch = defaultBatchConfig,
    onBatchEscalate = vi.fn(),
    ...rest
  } = overrides
  const batchProps = supportsBatch
    ? { supportsBatch: true as const, batch, onBatchEscalate }
    : { supportsBatch: false as const, batch }
  return render(
    <ToolShell
      icon={<span />}
      title="Compress PDF"
      subtitle="Reduce size"
      file={null}
      onFileAccepted={vi.fn()}
      onReset={vi.fn()}
      job={baseJob}
      onSubmit={vi.fn()}
      submitLabel="Compress PDF"
      busyMessage="Compressing..."
      doneTitle="Done"
      doneBody="Ready"
      downloadLabel="Download PDF"
      errorTitle="Failed"
      {...rest}
      {...batchProps}
    />,
  )
}

describe('ToolShell batch mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  it('keeps the single-file path for a one-file drop', async () => {
    const onFileAccepted = vi.fn()
    renderShell({ onFileAccepted })

    dropFiles(makeFiles(1))

    await waitFor(() => expect(onFileAccepted).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('batch-queue')).toBeNull()
  })

  it('renders a queue for multiple files, runs it, and offers a ZIP', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse()))
    renderShell()

    dropFiles(makeFiles(2))

    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()
    expect(screen.getByText('doc-2.pdf')).toBeTruthy()
    expect(screen.getByTestId('batch-queue').children).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('compressed_doc-1')
    expect(screen.getByRole('button', { name: 'Download All (.zip)' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Download All (.zip)' }))
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled())
  })

  it('caps the queue at 20 files and explains the rejection', async () => {
    renderShell()

    dropFiles(makeFiles(21))

    expect(await screen.findByText(/Only 20 files fit in one batch/)).toBeTruthy()
    expect(screen.getByTestId('batch-queue').children).toHaveLength(20)
  })

  it('disables the Add more files button while a batch is running', async () => {
    let resolveFirst!: (value: unknown) => void
    let callCount = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        callCount += 1
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve(pdfResponse())
      }),
    )
    renderShell()

    dropFiles(makeFiles(2))

    const addMoreBtn = await screen.findByRole('button', { name: 'Add more files' })
    expect(addMoreBtn).toHaveAttribute('type', 'button')
    expect(addMoreBtn).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(addMoreBtn).toBeDisabled())

    resolveFirst(pdfResponse())
    await waitFor(() => expect(addMoreBtn).not.toBeDisabled())
  })

  it('enables Resume after cancelling a batch and completes the queue', async () => {
    let cancelFirstRun = true
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (cancelFirstRun) {
          return new Promise((_resolve, reject) => {
            const signal = init?.signal as AbortSignal
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            })
          })
        }
        return Promise.resolve(pdfResponse())
      }),
    )
    renderShell()

    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' })
    fireEvent.click(cancelBtn)

    expect(await screen.findByText('2 cancelled')).toBeTruthy()
    const matchingStatus = screen
      .getAllByRole('status')
      .filter((el) => el.textContent?.includes('0 of 2 files complete, 2 cancelled.'))
    expect(matchingStatus).toHaveLength(1)
    const resumeBtn = screen.getByRole('button', { name: 'Resume 2 files' })
    expect(resumeBtn).not.toBeDisabled()

    cancelFirstRun = false
    fireEvent.click(resumeBtn)

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Download All (.zip)' })).toBeTruthy()
  })
})

describe('ToolShell result screen', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('renders the optional before/after panel above the actions', async () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_doc.pdf',
      },
      doneCompare: <div data-testid="compare-panel">Before / after</div>,
    })

    expect(await screen.findByTestId('compare-panel')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Download PDF/ })).toBeInTheDocument()
  })

  it('renders Adjust settings when onRetry is provided and invokes it without resetting', () => {
    const onRetry = vi.fn()
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onRetry,
      onReset,
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_doc.pdf',
        resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      },
    })

    const adjustBtn = screen.getByRole('button', { name: 'Adjust settings' })
    fireEvent.click(adjustBtn)

    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onReset).not.toHaveBeenCalled()
  })

  it('edits and sanitizes output filename for Download, Ctrl+S, and ChainBar handoff', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createdLinks: HTMLAnchorElement[] = []
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options)
      if (tagName.toLowerCase() === 'a') createdLinks.push(el as HTMLAnchorElement)
      return el
    })

    renderShell({
      file: new File(['%PDF-1.4'], 'draft.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_draft.pdf',
        resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      },
    })

    const input = screen.getByRole('textbox', { name: 'Output filename' }) as HTMLInputElement
    expect(input.value).toBe('compressed_draft')
    expect(screen.getByText('.pdf')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '...q4/board\\deck-final' } })

    const downloadLink = screen.getByRole('link', { name: /Download PDF/ })
    expect(downloadLink).toHaveAttribute('download', 'q4_board_deck-final.pdf')

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    expect(clickSpy).toHaveBeenCalled()
    expect(createdLinks.at(-1)?.download).toBe('q4_board_deck-final.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    const [targetRoute, stashedFile] = mocks.stashFile.mock.calls[0] as [string, File]
    expect(targetRoute).toBe('/sign')
    expect(stashedFile.name).toBe('q4_board_deck-final.pdf')
    expect(mocks.push).toHaveBeenCalledWith('/sign')

    vi.restoreAllMocks()
  })

  it('shows catalog-wide PDF tools in More tools with search and category groups, excluding current route', () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_doc.pdf',
        resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      },
    })

    // Recommended quick-chain buttons (Compress excluded as current route):
    // Redact, Protect, Page Numbers, Sign — Watermark is in More tools now.
    // (Keeper #59 ChainBar shows the short labels, not full tool names.)
    expect(screen.getByRole('button', { name: 'Sign' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Redact' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Watermark PDF' })).toBeNull()

    // Open More tools popover
    fireEvent.click(screen.getByRole('button', { name: /More tools/ }))
    expect(screen.getByText('Organize')).toBeInTheDocument()
    expect(screen.getByText('Convert')).toBeInTheDocument()
    expect(screen.getByText('Security')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Split PDF' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Organize PDF' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rotate PDF' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OCR PDF' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'PDF to Word' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'PDF to Images' })).toBeInTheDocument()
    // Active route /compress is excluded
    expect(screen.queryByRole('button', { name: 'Compress PDF' })).toBeNull()

    // Search filters tools
    const searchInput = screen.getByRole('searchbox', { name: 'Search PDF tools' })
    fireEvent.change(searchInput, { target: { value: 'OCR' } })
    expect(screen.getByRole('button', { name: 'OCR PDF' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Split PDF' })).toBeNull()
  })

  it('shows compatible image tools and Images to PDF for PNG results and chains the image', async () => {
    renderShell({
      file: new File(['png-bytes'], 'photo.png', { type: 'image/png' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:img-result',
        fileName: 'compressed_photo.png',
        resultBlob: new Blob(['png-bytes'], { type: 'image/png' }),
      },
    })

    expect(screen.getByText('.png')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resize Image' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Images to PDF' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Images to PDF' }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    const [targetRoute, stashedFile] = mocks.stashFile.mock.calls[0] as [string, File]
    expect(targetRoute).toBe('/images-to-pdf')
    expect(stashedFile.name).toBe('compressed_photo.png')
    expect(stashedFile.type).toBe('image/png')
  })

  it('infers .xlsx extension from spreadsheet MIME type when fileName has no extension', () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:xlsx-result',
        fileName: null,
        resultBlob: new Blob(['xlsx-bytes'], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
      },
    })

    expect(screen.getByText('.xlsx')).toBeInTheDocument()
    const downloadLink = screen.getByRole('link', { name: /Download/i })
    expect(downloadLink).toHaveAttribute('download', 'yourpdf-result.xlsx')
  })

  it('does not trigger Escape-to-clear when typing in filename input or More tools search', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_doc.pdf',
        resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      },
    })

    const filenameInput = screen.getByRole('textbox', { name: 'Output filename' })
    fireEvent.keyDown(filenameInput, { key: 'Escape' })
    expect(onReset).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /More tools/ }))
    const searchInput = screen.getByRole('searchbox', { name: 'Search PDF tools' })
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(onReset).not.toHaveBeenCalled()
    expect(screen.queryByRole('searchbox', { name: 'Search PDF tools' })).toBeNull()
  })
})

describe('ToolShell batch post-run actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
  })

  it('supports editing ZIP filename, Re-run all, and per-row Continue chaining', async () => {
    const fetchMock = vi.fn(async () => pdfResponse('compressed_doc.pdf'))
    vi.stubGlobal('fetch', fetchMock)
    const createdLinks: HTMLAnchorElement[] = []
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options)
      if (tagName.toLowerCase() === 'a') createdLinks.push(el as HTMLAnchorElement)
      return el
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    // Edit ZIP filename and download
    const zipInput = screen.getByRole('textbox', { name: 'ZIP filename' })
    fireEvent.change(zipInput, { target: { value: 'q4-bundle' } })
    fireEvent.click(screen.getByRole('button', { name: 'Download All (.zip)' }))
    await waitFor(() => expect(createdLinks.some((a) => a.download === 'q4-bundle.zip')).toBe(true))

    // Per-row Continue menu -> Protect PDF
    const continueButtons = screen.getAllByRole('button', { name: /Continue .* with another tool/ })
    fireEvent.click(continueButtons[0])
    fireEvent.click(screen.getByRole('button', { name: 'Protect PDF' }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    expect(mocks.stashFile.mock.calls[0][0]).toBe('/protect')
    expect(mocks.push).toHaveBeenCalledWith('/protect')

    // Re-run all
    fireEvent.click(screen.getByRole('button', { name: 'Re-run all' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))

    vi.restoreAllMocks()
  })

  it('shows an inline AlertBanner when fflate fails during downloadAllZip', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse('compressed_doc.pdf')))
    mocks.failZip = true

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    fireEvent.click(screen.getByRole('button', { name: 'Download All (.zip)' }))

    const banner = await screen.findByText(
      /Could not create the ZIP archive in your browser\. Download each finished file below instead\./i,
    )
    expect(banner.closest('[role="alert"]')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    expect(screen.queryByText(/Could not create the ZIP archive/i)).toBeNull()
  })

  it('shows an inline AlertBanner when IndexedDB stash fails during chainBatchItem', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse('compressed_doc.pdf')))
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    const continueButtons = screen.getAllByRole('button', { name: /Continue .* with another tool/ })
    fireEvent.click(continueButtons[0])
    fireEvent.click(screen.getByRole('button', { name: 'Protect PDF' }))
    // Other finished file is undownloaded -> confirm via inline strip
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))

    const banner = await screen.findByText(
      /Could not prepare this file for the next tool — download it below and open the target tool manually\./i,
    )
    expect(banner.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('chains all completed batch files via Continue all with without downloading ZIP first', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse('compressed_doc.pdf')))

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))

    await waitFor(() => expect(mocks.stashFiles).toHaveBeenCalledTimes(1))
    const [targetRoute, stashedFiles] = mocks.stashFiles.mock.calls[0] as [string, File[]]
    expect(targetRoute).toBe('/add-page-numbers')
    expect(stashedFiles).toHaveLength(2)
    expect(mocks.push).toHaveBeenCalledWith('/add-page-numbers')
  })

  it('guards chaining a downloaded row when another finished row remains undownloaded and navigates once both are downloaded', async () => {
    let callIndex = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callIndex += 1
        return pdfResponse(`compressed_doc-${callIndex}.pdf`)
      }),
    )
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    // Download file A individually; file B remains undownloaded
    fireEvent.click(screen.getByRole('link', { name: /Download compressed_doc-1\.pdf/i }))

    // Chaining file A must still warn about 1 other undownloaded finished file
    fireEvent.click(
      screen.getByRole('button', { name: /Continue compressed_doc-1\.pdf with another tool/i }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        /1 other finished file has not been downloaded yet\. Leave this queue to open Sign PDF\?/i,
      ),
    ).toBeInTheDocument()

    // Download file B too -> strip dismisses and chaining file A navigates immediately
    fireEvent.click(screen.getByRole('link', { name: /Download compressed_doc-2\.pdf/i }))
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: /Continue compressed_doc-1\.pdf with another tool/i }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    expect(mocks.stashFile.mock.calls[0][0]).toBe('/sign')
    expect(mocks.push).toHaveBeenCalledWith('/sign')

    vi.restoreAllMocks()
  })

  it('guards Continue all with on a partial batch and only chains finished files after confirmation', async () => {
    let callIndex = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callIndex += 1
        if (callIndex === 3) {
          return {
            ok: false,
            status: 422,
            headers: { get: () => 'application/json' },
            json: async () => ({ detail: 'Could not compress this file.' }),
            text: async () => JSON.stringify({ detail: 'Could not compress this file.' }),
          }
        }
        return pdfResponse(`compressed_doc-${callIndex}.pdf`)
      }),
    )

    renderShell()
    dropFiles(makeFiles(3))
    expect(await screen.findByText('doc-1.pdf')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByText('Error')).toBeInTheDocument()

    // Selecting Add Page Numbers from Continue all with opens inline confirmation strip
    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))

    expect(mocks.stashFiles).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        /Only 2 finished files will continue to Add Page Numbers\. 1 failed file will be left behind\. Continue anyway\?/i,
      ),
    ).toBeInTheDocument()

    // Clicking Stay keeps queue and object URLs intact
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('button', { name: 'Continue with 2 finished' })).toBeNull()
    expect(screen.getByTestId('batch-queue').children).toHaveLength(3)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()

    // Confirming chains the 2 finished files
    fireEvent.click(screen.getByRole('button', { name: /Continue all with/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue with 2 finished' }))

    await waitFor(() => expect(mocks.stashFiles).toHaveBeenCalledTimes(1))
    const [targetRoute, stashedFiles] = mocks.stashFiles.mock.calls[0] as [string, File[]]
    expect(targetRoute).toBe('/add-page-numbers')
    expect(stashedFiles).toHaveLength(2)
    expect(mocks.push).toHaveBeenCalledWith('/add-page-numbers')
  })

  it('unpacks Split PDF ZIP results in ChainBar lazily on click and hands off all extracted PDFs', async () => {
    mocks.pathname = '/split'
    const archived = zipSync({
      'part-1.pdf': new Uint8Array([37, 80, 68, 70, 45, 49]),
      'part-2.pdf': new Uint8Array([37, 80, 68, 70, 45, 50]),
      'part-3.pdf': new Uint8Array([37, 80, 68, 70, 45, 51]),
    })
    const copy = new Uint8Array(archived.byteLength)
    copy.set(archived)
    const zipBlob = new Blob([copy], { type: 'application/zip' })

    renderShell({
      supportsBatch: false,
      file: new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:split-zip',
        fileName: 'split_report.zip',
        resultBlob: zipBlob,
      },
    })

    expect(await screen.findByText('Continue with all 3 files')).toBeInTheDocument()
    // Header-only inspection must not trigger full ZIP decompression while the user only views/downloads.
    expect(mocks.unzipCalls).toBe(0)
    expect(mocks.unzipSyncCalls).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'Compress' }))

    await waitFor(() => expect(mocks.stashFiles).toHaveBeenCalledTimes(1))
    expect(mocks.unzipCalls + mocks.unzipSyncCalls).toBe(1)
    const [targetRoute, stashedFiles] = mocks.stashFiles.mock.calls[0] as [string, File[]]
    expect(targetRoute).toBe('/compress')
    expect(stashedFiles.map((f) => f.name)).toEqual(['part-1.pdf', 'part-2.pdf', 'part-3.pdf'])
    expect(mocks.push).toHaveBeenCalledWith('/compress')
  })

  it('shares a single fflate.unzip pass across ImageResultGallery preview and ChainBar handoff', async () => {
    mocks.pathname = '/pdf-to-images'
    const archived = zipSync({
      'page_1.png': new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]),
      'page_2.png': new Uint8Array([137, 80, 78, 71, 5, 6, 7, 8]),
      'page_3.png': new Uint8Array([137, 80, 78, 71, 9, 10, 11, 12]),
    })
    const copy = new Uint8Array(archived.byteLength)
    copy.set(archived)
    const zipBlob = new Blob([copy], { type: 'application/zip' })

    renderShell({
      supportsBatch: false,
      file: new File(['%PDF-1.4'], 'slides.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:images-zip',
        fileName: 'images_slides.zip',
        resultBlob: zipBlob,
      },
      doneMedia: (
        <ImageResultGallery
          blob={zipBlob}
          fileName="images_slides.zip"
          downloadUrl="blob:images-zip"
          mode="pages"
        />
      ),
    })

    expect(await screen.findByTestId('image-result-gallery')).toBeInTheDocument()
    expect(await screen.findByText('Continue with all 3 files')).toBeInTheDocument()
    expect(mocks.unzipCalls + mocks.unzipSyncCalls).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: 'Images to PDF' }))

    await waitFor(() => expect(mocks.stashFiles).toHaveBeenCalledTimes(1))
    // Chaining must reuse cached unpacked entries from ImageResultGallery without a second unzip.
    expect(mocks.unzipCalls + mocks.unzipSyncCalls).toBe(1)
    const [targetRoute, stashedFiles] = mocks.stashFiles.mock.calls[0] as [string, File[]]
    expect(targetRoute).toBe('/images-to-pdf')
    expect(stashedFiles.map((f) => f.name)).toEqual(['page_1.png', 'page_2.png', 'page_3.png'])
    expect(mocks.push).toHaveBeenCalledWith('/images-to-pdf')
  })

  it('surfaces an inline status message if on-demand ZIP unpacking fails during chainTo', async () => {
    mocks.pathname = '/split'
    const archived = zipSync({
      'part-1.pdf': new Uint8Array([37, 80, 68, 70, 45, 49]),
      'part-2.pdf': new Uint8Array([37, 80, 68, 70, 45, 50]),
    })
    const copy = new Uint8Array(archived.byteLength)
    copy.set(archived)
    const zipBlob = new Blob([copy], { type: 'application/zip' })

    renderShell({
      supportsBatch: false,
      file: new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:split-zip',
        fileName: 'split_report.zip',
        resultBlob: zipBlob,
      },
    })

    expect(await screen.findByText('Continue with all 2 files')).toBeInTheDocument()

    mocks.failUnzip = true
    fireEvent.click(screen.getByRole('button', { name: 'Compress' }))

    expect(
      await screen.findByText(
        /Could not prepare these files for the next tool — download the ZIP and open them manually\./i,
      ),
    ).toBeInTheDocument()
    expect(mocks.stashFiles).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('routes multi-file mount handoff into batch mode on batch-enabled tools and onFilesAccepted on multi-file tools', async () => {
    const handed = makeFiles(3)
    mocks.takeFiles.mockResolvedValueOnce(handed)

    renderShell()
    expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('doc-2.pdf')).toBeInTheDocument()
    expect(screen.getByText('doc-3.pdf')).toBeInTheDocument()

    const onFilesAccepted = vi.fn()
    mocks.takeFiles.mockResolvedValueOnce(makeFiles(2))
    renderShell({
      supportsBatch: false,
      batch: undefined,
      file: undefined,
      files: [],
      onFilesAccepted,
    })

    await waitFor(() => expect(onFilesAccepted).toHaveBeenCalledTimes(1))
    expect(onFilesAccepted.mock.calls[0][0]).toHaveLength(2)
  })
})

describe('ToolShell file picker', () => {
  it('rejects unsupported files added through the Replace input', async () => {
    const onFilesAccepted = vi.fn()
    renderShell({
      files: [new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })],
      onFilesAccepted,
      supportsBatch: false,
      batch: undefined,
    })

    const input = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    })

    await waitFor(() =>
      expect(screen.getByText(/only \.PDF files are supported/i)).toBeInTheDocument(),
    )
    expect(onFilesAccepted).not.toHaveBeenCalled()
  })

  it('exposes accessible native Replace and Add files buttons with hidden inputs', () => {
    const { unmount } = renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      supportsBatch: false,
      batch: undefined,
    })

    const replaceBtn = screen.getByRole('button', { name: 'Replace' })
    expect(replaceBtn).toHaveAttribute('type', 'button')
    expect(replaceBtn).toHaveAttribute('aria-label', 'Replace')
    unmount()

    renderShell({
      files: [new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })],
      onFilesAccepted: vi.fn(),
      supportsBatch: false,
      batch: undefined,
    })

    const addFilesBtn = screen.getByRole('button', { name: 'Add files' })
    expect(addFilesBtn).toHaveAttribute('type', 'button')
    expect(addFilesBtn).toHaveAttribute('aria-label', 'Add files')
  })

  it('reports a 30 MB size-limit message (not invalid-type) for a mixed drop with an oversized PDF', async () => {
    const validPdf = new File(['%PDF-1.4'], 'valid.pdf', { type: 'application/pdf' })
    const oversizedPdf = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedPdf, 'size', { value: 31 * 1024 * 1024 })

    const onFileAccepted = vi.fn()
    const { rerender } = renderShell({ onFileAccepted })

    dropFiles([validPdf, oversizedPdf])

    await waitFor(() => expect(onFileAccepted).toHaveBeenCalledWith(validPdf))
    rerender(
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={validPdf}
        onFileAccepted={onFileAccepted}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        supportsBatch
        onBatchEscalate={vi.fn()}
        batch={{
          endpoint: '/api/v1/compress',
          buildFormData: (file) => {
            const form = new FormData()
            form.append('file', file)
            return form
          },
          concurrency: 2,
          operation: 'compressed',
        }}
      />,
    )

    const banner = await screen.findByText(/1 file not added \(huge\.pdf\) — it exceeds the 30 MB limit\./i)
    expect(banner.closest('[role="alert"]')).toBeInTheDocument()
    expect(screen.queryByText(/only \.PDF files are supported/i)).toBeNull()
  })

  it('rejects invalid-type and oversized files selected via Replace and keeps the workspace intact', async () => {
    const existingFile = new File(['%PDF-1.4'], 'existing.pdf', { type: 'application/pdf' })
    const onFileAccepted = vi.fn()
    renderShell({
      file: existingFile,
      onFileAccepted,
      supportsBatch: false,
      batch: undefined,
    })

    const input = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement

    // 1. Invalid file type
    fireEvent.change(input, {
      target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    })
    expect(await screen.findByText(/only \.PDF files are supported/i)).toBeInTheDocument()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('existing.pdf')).toBeInTheDocument()

    // 2. Oversized PDF (> 30 MB)
    const oversizedPdf = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedPdf, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.change(input, {
      target: { files: [oversizedPdf] },
    })
    expect(await screen.findByText(/30 MB limit/i)).toBeInTheDocument()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('existing.pdf')).toBeInTheDocument()
  })

  it('opens the batch queue when pasting two valid PDFs on a batch-enabled tool', async () => {
    const onFileAccepted = vi.fn()
    renderShell({ onFileAccepted })

    const pastedFiles = makeFiles(2)
    fireEvent.paste(window, {
      clipboardData: { files: pastedFiles },
    })

    expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('doc-2.pdf')).toBeInTheDocument()
    expect(screen.getByTestId('batch-queue').children).toHaveLength(2)
    expect(onFileAccepted).not.toHaveBeenCalled()
  })
})

describe('ToolShell keyboard shortcuts', () => {
  it('leaves the job alone when Escape dismisses a native dialog', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
    })

    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onReset).not.toHaveBeenCalled()
    dialog.remove()
  })

  it('does not clear the workspace on Escape by default', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
    })

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onReset).not.toHaveBeenCalled()
  })

  it('clears the files with Escape when escapeClears is explicitly enabled and workspace is clean', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
      escapeClears: true,
    })

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('delegates Escape to onEscapeOverlay and keeps the workspace intact when handled', () => {
    const onReset = vi.fn()
    const onEscapeOverlay = vi.fn(() => true)
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
      escapeClears: true,
      onEscapeOverlay,
    })

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onEscapeOverlay).toHaveBeenCalledTimes(1)
    expect(onReset).not.toHaveBeenCalled()
  })

  it('ignores Escape overlay handling while typing in an editable field', async () => {
    const onEscapeOverlay = vi.fn(() => true)
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:result',
        fileName: 'compressed_doc.pdf',
        resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      },
      onEscapeOverlay,
    })

    const filenameInput = await screen.findByRole('textbox', { name: 'Output filename' })
    filenameInput.focus()
    fireEvent.keyDown(filenameInput, { key: 'Escape' })
    expect(onEscapeOverlay).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onEscapeOverlay).toHaveBeenCalledTimes(1)
  })

  it('skips Escape reset while a batch job is running even when escapeClears is true', async () => {
    const onReset = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    try {
      renderShell({
        onReset,
        escapeClears: true,
      })

      dropFiles(makeFiles(2))
      expect(await screen.findByText('doc-1.pdf')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      await screen.findByRole('button', { name: 'Cancel' })

      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onReset).not.toHaveBeenCalled()
      expect(screen.getByText('doc-1.pdf')).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resets immediately on Remove file when hasUnsavedChanges is false', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
      hasUnsavedChanges: false,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull()
  })

  it('opens ConfirmDialog on Remove file when hasUnsavedChanges is true and respects Keep editing vs Discard', () => {
    const onReset = vi.fn()
    renderShell({
      title: 'Sign PDF',
      file: new File(['%PDF-1.4'], 'sample_3page.pdf', { type: 'application/pdf' }),
      onReset,
      hasUnsavedChanges: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))

    expect(onReset).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(/Removing sample_3page\.pdf will discard your unsaved changes in Sign PDF\./),
    ).toBeInTheDocument()

    const keepEditingBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepEditingBtn)

    fireEvent.click(keepEditingBtn)
    expect(onReset).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('guards tab close/reload via beforeunload only while hasUnsavedChanges is true', () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      hasUnsavedChanges: true,
    })

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
  })

  it('does not guard tab close/reload when hasUnsavedChanges is false', () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      hasUnsavedChanges: false,
    })

    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)
  })

  it('does not guard tab close/reload when job.isDone is true even if hasUnsavedChanges is true', () => {
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      hasUnsavedChanges: true,
      job: {
        ...baseJob,
        isDone: true,
        downloadUrl: 'blob:done',
        fileName: 'compressed_doc.pdf',
      },
    })

    const doneEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(doneEvent)
    expect(doneEvent.defaultPrevented).toBe(false)
  })

  it('gates single-file Replace with ConfirmDialog when dirty and replaces immediately when clean', () => {
    const existing = new File(['%PDF-1.4'], 'hero-banner.pdf', { type: 'application/pdf' })
    const incoming = new File(['%PDF-1.4'], 'product-shot.pdf', { type: 'application/pdf' })
    const onFileAccepted = vi.fn()

    const { rerender } = renderShell({
      title: 'Redact PDF',
      file: existing,
      onFileAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })

    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [incoming] } })

    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Replacing hero-banner\.pdf with product-shot\.pdf will discard your unsaved changes in Redact PDF\./,
      ),
    ).toBeInTheDocument()

    const keepEditingBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepEditingBtn)

    fireEvent.click(keepEditingBtn)
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()

    fireEvent.change(replaceInput, { target: { files: [incoming] } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onFileAccepted).toHaveBeenCalledWith(incoming)

    // Clean state executes immediately without opening ConfirmDialog
    onFileAccepted.mockClear()
    rerender(
      <ToolShell
        icon={<span />}
        title="Redact PDF"
        subtitle="Redact"
        file={existing}
        onFileAccepted={onFileAccepted}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Redact"
        busyMessage="Working..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        hasUnsavedChanges={false}
      />,
    )
    const cleanInput = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    fireEvent.change(cleanInput, { target: { files: [incoming] } })
    expect(onFileAccepted).toHaveBeenCalledWith(incoming)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('never opens ConfirmDialog for invalid or oversized files on Replace or paste when dirty', async () => {
    const existing = new File(['%PDF-1.4'], 'existing.pdf', { type: 'application/pdf' })
    const invalid = new File(['notes'], 'notes.txt', { type: 'text/plain' })
    const oversized = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversized, 'size', { value: 31 * 1024 * 1024 })
    const onFileAccepted = vi.fn()

    renderShell({
      file: existing,
      onFileAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })

    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [invalid] } })
    expect(await screen.findByText(/only \.PDF files are supported/i)).toBeInTheDocument()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(onFileAccepted).not.toHaveBeenCalled()

    fireEvent.change(replaceInput, { target: { files: [oversized] } })
    expect(await screen.findByText(/30 MB limit/i)).toBeInTheDocument()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()

    fireEvent.paste(window, { clipboardData: { files: [invalid] } })
    expect(await screen.findByText(/only \.PDF files are supported/i)).toBeInTheDocument()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(onFileAccepted).not.toHaveBeenCalled()
  })

  it('gates single-file paste when dirty, executes immediately when clean, and never prompts on multi-file paste', () => {
    const existing = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' })
    const onFileAccepted = vi.fn()

    const { unmount } = renderShell({
      title: 'Sign PDF',
      file: existing,
      onFileAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })

    fireEvent.paste(window, { clipboardData: { files: [pasted] } })
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(/Replacing current\.pdf with pasted\.pdf will discard your unsaved changes in Sign PDF\./),
    ).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(onFileAccepted).not.toHaveBeenCalled()

    fireEvent.paste(window, { clipboardData: { files: [pasted] } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onFileAccepted).toHaveBeenCalledWith(pasted)
    unmount()

    // Clean single-file paste executes immediately
    const onCleanAccepted = vi.fn()
    const cleanRender = renderShell({
      title: 'Sign PDF',
      file: existing,
      onFileAccepted: onCleanAccepted,
      hasUnsavedChanges: false,
      supportsBatch: false,
      batch: undefined,
    })
    fireEvent.paste(window, { clipboardData: { files: [pasted] } })
    expect(onCleanAccepted).toHaveBeenCalledWith(pasted)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    cleanRender.unmount()

    // Multi-file paste appends without prompting even when hasUnsavedChanges is true
    const onFilesAccepted = vi.fn()
    renderShell({
      title: 'Merge PDF',
      file: undefined,
      files: [existing],
      onFilesAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })
    fireEvent.paste(window, { clipboardData: { files: [pasted] } })
    expect(onFilesAccepted).toHaveBeenCalledWith([pasted])
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('routes ToolShellResetButton through the shared ConfirmDialog and restores focus on cancel', () => {
    const onReset = vi.fn()
    renderShell({
      title: 'Organize PDF',
      file: undefined,
      files: [new File(['%PDF-1.4'], 'deck.pdf', { type: 'application/pdf' })],
      onFilesAccepted: vi.fn(),
      onReset,
      hasUnsavedChanges: true,
      hideFileBar: true,
      supportsBatch: false,
      batch: undefined,
      workspace: (
        <ToolShellResetButton aria-label="Custom clear">
          Clear all
        </ToolShellResetButton>
      ),
    })

    const clearBtn = screen.getByRole('button', { name: 'Custom clear' })
    clearBtn.focus()
    fireEvent.click(clearBtn)

    expect(onReset).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    const keepEditingBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepEditingBtn)

    fireEvent.click(keepEditingBtn)
    expect(onReset).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(clearBtn)

    fireEvent.click(clearBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove all' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('ToolShellResetButton always renders type=button and falls back to onClick outside a shell', () => {
    const onClick = vi.fn()
    render(
      <ToolShellResetButton type="submit" onClick={onClick} aria-label="Plain clear">
        Clear
      </ToolShellResetButton>,
    )

    const btn = screen.getByRole('button', { name: 'Plain clear' })
    expect(btn).toHaveAttribute('type', 'button')
    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('does not intercept Enter on links', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
    })

    const backLink = screen.getByRole('link', { name: 'Back to tools' })
    const allowed = fireEvent.keyDown(backLink, { key: 'Enter' })

    expect(allowed).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not intercept Enter on nested icons inside links', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
    })

    const backLink = screen.getByRole('link', { name: 'Back to tools' })
    const icon = backLink.querySelector('svg')
    expect(icon).not.toBeNull()

    const allowed = fireEvent.keyDown(icon!, { key: 'Enter' })

    expect(allowed).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not intercept Enter on ARIA role="button" controls', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      settings: (
        <div role="button" tabIndex={0}>
          <span>Custom action</span>
        </div>
      ),
    })

    const roleButton = screen.getByRole('button', { name: 'Custom action' })
    expect(fireEvent.keyDown(roleButton, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(screen.getByText('Custom action'), { key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not intercept Enter on focusable role="group" canvas overlays', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      settings: (
        <div role="group" tabIndex={0} aria-label="Rectangle on page 1">
          <span>Canvas overlay</span>
        </div>
      ),
    })

    const overlay = screen.getByRole('group', { name: 'Rectangle on page 1' })
    expect(fireEvent.keyDown(overlay, { key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not intercept Enter on ARIA slider, spinbutton, or combobox widgets', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      settings: (
        <div>
          <div role="slider" aria-label="Comparison position" aria-valuenow={50} tabIndex={0} />
          <div role="spinbutton" aria-label="Page number" aria-valuenow={1} tabIndex={0} />
          <div role="combobox" aria-label="Preset" aria-expanded={false} tabIndex={0} />
        </div>
      ),
    })

    expect(fireEvent.keyDown(screen.getByRole('slider', { name: 'Comparison position' }), { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Page number' }), { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(screen.getByRole('combobox', { name: 'Preset' }), { key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not submit on modified or composing Enter', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      settings: <div data-testid="workspace-region" tabIndex={0}>Settings</div>,
    })

    const region = screen.getByTestId('workspace-region')
    fireEvent.keyDown(region, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(region, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(region, { key: 'Enter', altKey: true })
    fireEvent.keyDown(region, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(region, { key: 'Enter', isComposing: true })

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('still submits on Enter when focus is on non-interactive workspace content', () => {
    const onSubmit = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      settings: <div data-testid="workspace-region" tabIndex={0}>Settings</div>,
    })

    const region = screen.getByTestId('workspace-region')
    const allowed = fireEvent.keyDown(region, { key: 'Enter' })

    expect(allowed).toBe(false)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})

describe('ToolShell editor mode', () => {
  it('opens the workspace without a File and hides the selected-file bar and DropZone', () => {
    const onReset = vi.fn()
    renderShell({
      editorMode: true,
      escapeClears: false,
      file: null,
      supportsBatch: false,
      batch: undefined,
      onReset,
      settings: <div>Editor settings</div>,
      preview: { title: 'Editor preview', children: <div>Editor canvas</div> },
    })

    expect(screen.getByText('Editor settings')).toBeInTheDocument()
    expect(screen.getByText('Editor canvas')).toBeInTheDocument()
    expect(document.querySelector('[role="presentation"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove file' })).toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReset).not.toHaveBeenCalled()
  })

  it('does not trigger Enter-to-submit when submitDisabled is true in editorMode', () => {
    const onSubmit = vi.fn()
    renderShell({
      editorMode: true,
      escapeClears: false,
      file: null,
      supportsBatch: false,
      batch: undefined,
      onSubmit,
      submitDisabled: true,
      settings: <div>Editor settings</div>,
      preview: { title: 'Editor preview', children: <div>Editor canvas</div> },
    })

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('triggers Enter-to-submit in editorMode when submitDisabled is false and focus is outside fields', () => {
    const onSubmit = vi.fn()
    renderShell({
      editorMode: true,
      escapeClears: false,
      file: null,
      supportsBatch: false,
      batch: undefined,
      onSubmit,
      submitDisabled: false,
      settings: <div>Editor settings</div>,
      preview: { title: 'Editor preview', children: <div>Editor canvas</div> },
    })

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})

describe('ToolShell preview error boundaries', () => {
  it('isolates a preview crash while keeping settings and submit controls functional, and resets on Retry preview', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onSubmit = vi.fn()
    let shouldCrash = true

    function CrashingPreview() {
      if (shouldCrash) {
        throw new Error('pdfjs-dist malformed xref crash')
      }
      return <div data-testid="recovered-pdf-canvas">Page 1 rendered</div>
    }

    try {
      renderShell({
        file: new File(['%PDF-1.4'], 'broken.pdf', { type: 'application/pdf' }),
        onSubmit,
        settings: <div data-testid="compression-settings">Compression settings</div>,
        preview: {
          title: '02 — First page preview',
          aside: 'Page 1',
          children: <CrashingPreview />,
        },
      })

      expect(screen.getByText('broken.pdf')).toBeInTheDocument()
      expect(screen.getByTestId('compression-settings')).toBeInTheDocument()

      const previewErrorHeading = screen.getByText('Preview could not render')
      const alert = previewErrorHeading.closest('[role="alert"]')
      expect(alert).toBeInTheDocument()
      expect(
        screen.getByText(
          'This file could not be previewed in your browser, but your file is still ready to process.',
        ),
      ).toBeInTheDocument()
      expect(
        screen.getByText(/Select Compress PDF to continue without preview/i),
      ).toBeInTheDocument()
      expect(alert).not.toHaveTextContent('This PDF')
      expect(alert).not.toHaveTextContent('on the left')
      expect(alert).not.toHaveTextContent('malformed xref')

      const submitBtn = screen.getByRole('button', { name: 'Compress PDF' })
      expect(submitBtn).toBeEnabled()
      fireEvent.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(1)

      shouldCrash = false
      fireEvent.click(screen.getByRole('button', { name: /retry preview/i }))
      expect(screen.getByTestId('recovered-pdf-canvas')).toBeInTheDocument()
      expect(screen.queryByText('Preview could not render')).toBeNull()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('automatically resets the preview boundary when the selected file is replaced', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    function PreviewByName({ name }: { name: string }) {
      if (name === 'malformed.pdf') {
        throw new Error('broken stream')
      }
      return <div data-testid="healthy-pdf-preview">Preview for {name}</div>
    }

    const firstFile = new File(['%PDF-1.4'], 'malformed.pdf', { type: 'application/pdf' })
    const secondFile = new File(['%PDF-1.4'], 'valid.pdf', { type: 'application/pdf' })

    try {
      const { rerender } = renderShell({
        file: firstFile,
        preview: {
          title: '02 — First page preview',
          children: <PreviewByName name={firstFile.name} />,
        },
      })

      expect(screen.getByText('Preview could not render')).toBeInTheDocument()

      rerender(
        <ToolShell
          icon={<span />}
          title="Compress PDF"
          subtitle="Reduce size"
          file={secondFile}
          onFileAccepted={vi.fn()}
          onReset={vi.fn()}
          job={baseJob}
          onSubmit={vi.fn()}
          submitLabel="Compress PDF"
          busyMessage="Compressing..."
          doneTitle="Done"
          doneBody="Ready"
          downloadLabel="Download PDF"
          errorTitle="Failed"
          preview={{
            title: '02 — First page preview',
            children: <PreviewByName name={secondFile.name} />,
          }}
        />,
      )

      expect(screen.queryByText('Preview could not render')).toBeNull()
      expect(screen.getByTestId('healthy-pdf-preview')).toHaveTextContent('Preview for valid.pdf')
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('isolates doneCompare crashes without losing the Download PDF action', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    function CrashingCompare(): never {
      throw new Error('comparison canvas boom')
    }

    try {
      renderShell({
        file: new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
        job: {
          ...baseJob,
          isDone: true,
          downloadUrl: 'blob:compressed-report',
          fileName: 'compressed_report.pdf',
          resultBlob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
        },
        doneCompare: <CrashingCompare />,
      })

      expect(screen.getByText('Comparison preview could not render')).toBeInTheDocument()
      const downloadLink = screen.getByRole('link', { name: /download pdf/i })
      expect(downloadLink).toHaveAttribute('href', 'blob:compressed-report')
      expect(screen.getByRole('button', { name: /start over/i })).toBeInTheDocument()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})

describe('ToolShell initial SSR markup', () => {
  it('renders the initial upload region at opacity 1 with zero inline opacity:0 styles', () => {
    const html = renderToStaticMarkup(
      <ToolShell
        icon={<span />}
        title="Merge PDF"
        subtitle="Combine multiple PDF files into one document."
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Merge PDFs"
        busyMessage="Merging..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    expect(html).toContain('aria-label="Merge PDF upload"')
    expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
  })
})

describe('ToolShell encrypted PDF unlock handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/compress'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    mocks.submitJob.mockReset()
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
  })

  it('shows InlinePdfUnlockCard on single-file ENCRYPTED_PDF errors, unlocks in place, and supports Open Unlock PDF fallback', async () => {
    const lockedFile = new File(['%PDF-1.4'], 'Q4-Financial-Report.pdf', {
      type: 'application/pdf',
    })
    const onFileUnlocked = vi.fn()
    const onRetry = vi.fn()
    renderShell({
      file: lockedFile,
      onFileUnlocked,
      onRetry,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Unlock this PDF before compressing it.',
        errorCode: 'ENCRYPTED_PDF',
      },
    })

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByText(/Q4-Financial-Report\.pdf/)).toBeInTheDocument()
    expect(screen.getByText(/continue compressing in place/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Open Unlock PDF/i }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile))
    expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompress')
  })

  it('does not show inline unlock card or handoff when already on /unlock', () => {
    mocks.pathname = '/unlock'
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    renderShell({
      title: 'Unlock PDF',
      file: lockedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Incorrect password.',
        errorCode: 'ENCRYPTED_PDF',
      },
    })

    expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()
    expect(screen.queryByRole('button', { name: /Open Unlock PDF/i })).toBeNull()
  })

  it('surfaces a fallback link when IndexedDB stash fails from Open Unlock PDF', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    renderShell({
      file: lockedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Unlock this PDF before compressing it.',
        errorCode: 'ENCRYPTED_PDF',
      },
    })

    fireEvent.click(await screen.findByRole('button', { name: /Open Unlock PDF/i }))

    expect(await screen.findByText(/Could not send this file to Unlock PDF/i)).toBeInTheDocument()
    const fallbackLink = screen.getByRole('link', { name: /Open Unlock PDF directly/i })
    expect(fallbackLink).toHaveAttribute('href', '/unlock?returnTo=%2Fcompress')
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('proactively detects encrypted PDFs, disables submit, unlocks in place via /api/v1/unlock, and retries wrong passwords', async () => {
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    }
    mocks.submitJob
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        headers: { get: () => 'application/json' },
        json: async () => ({ detail: 'Incorrect password.' }),
        blob: async () => new Blob(),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/pdf' },
        json: async () => ({}),
        blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
      })

    const lockedFile = new File(['%PDF-1.4 locked'], 'secret.pdf', { type: 'application/pdf' })
    const onFileUnlocked = vi.fn()
    renderShell({
      file: lockedFile,
      onFileUnlocked,
    })

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByText(/· Password-protected/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Compress PDF' })).toBeNull()

    const passwordInput = screen.getByLabelText(/PDF password/i)
    fireEvent.change(passwordInput, { target: { value: 'wrong-pass' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    expect(await screen.findByText(/Incorrect password/i)).toBeInTheDocument()
    expect(onFileUnlocked).not.toHaveBeenCalled()

    fireEvent.change(passwordInput, { target: { value: 'right-pass' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() => expect(onFileUnlocked).toHaveBeenCalledTimes(1))
    const unlockedFile = onFileUnlocked.mock.calls[0][0] as File
    expect(unlockedFile).toBeInstanceOf(File)
    expect(unlockedFile.name).toBe('secret.pdf')
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('skips proactive encryption gating on /unlock and on non-PDF tools', () => {
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    }

    mocks.pathname = '/unlock'
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const { unmount } = renderShell({
      title: 'Unlock PDF',
      submitLabel: 'Unlock PDF',
      file: lockedFile,
    })
    expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()
    expect(screen.getByRole('button', { name: 'Unlock PDF' })).toBeInTheDocument()
    unmount()

    mocks.pathname = '/compress-image'
    const imageFile = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    renderShell({
      title: 'Compress Image',
      submitLabel: 'Compress Image',
      file: imageFile,
      accept: { 'image/*': ['.png', '.jpg'] },
    })
    expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()
    expect(screen.getByRole('button', { name: 'Compress Image' })).toBeInTheDocument()
  })

  it('shows Repair PDF on single-file CORRUPT_PDF errors, stashes the file, and navigates with returnTo', async () => {
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'quarterly-report-damaged.pdf', {
      type: 'application/pdf',
    })
    renderShell({
      file: damagedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF. It may be corrupt or truncated.',
        errorCode: 'CORRUPT_PDF',
      },
    })

    expect(screen.getByText('quarterly-report-damaged.pdf')).toBeInTheDocument()
    expect(screen.getByText(/Damaged or unreadable PDF/i)).toBeInTheDocument()
    expect(
      screen.getByText(/opens in Repair PDF and returns to Compress PDF once repaired/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/repair', damagedFile))
    expect(mocks.push).toHaveBeenCalledWith('/repair?returnTo=%2Fcompress')
  })

  it('does not show Repair PDF handoff when already on /repair', () => {
    mocks.pathname = '/repair'
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    renderShell({
      title: 'Repair PDF',
      file: damagedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This PDF is too damaged to repair.',
        errorCode: 'CORRUPT_PDF',
      },
    })

    expect(screen.queryByRole('button', { name: /Repair PDF/i })).toBeNull()
  })

  it('surfaces a fallback message when IndexedDB stash fails for Repair PDF handoff', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    renderShell({
      file: damagedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF. It may be corrupt or truncated.',
        errorCode: 'CORRUPT_PDF',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))

    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('clears repairError when Try again (retry) is clicked after a failed Repair PDF handoff', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const onRetry = vi.fn()
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    renderShell({
      file: damagedFile,
      onRetry,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF. It may be corrupt or truncated.',
        errorCode: 'CORRUPT_PDF',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()
  })

  it('hands off failed CORRUPT_PDF batch rows to /repair?returnTo=<route>', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'damaged.pdf') {
          return {
            ok: false,
            status: 422,
            headers: { get: () => 'application/json' },
            json: async () => ({
              detail: 'This file could not be read as a PDF. It may be corrupt or truncated.',
              code: 'CORRUPT_PDF',
            }),
            blob: async () => new Blob(),
          }
        }
        return pdfResponse(`compressed_${file.name}`)
      }),
    )

    try {
      const okFile = new File(['%PDF-1.4'], 'clean.pdf', { type: 'application/pdf' })
      const damagedFile = new File(['%PDF-1.4\nbroken'], 'damaged.pdf', { type: 'application/pdf' })
      renderShell()

      dropFiles([okFile, damagedFile])
      expect(await screen.findByText('damaged.pdf')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      expect(await screen.findByRole('button', { name: /Repair PDF/i })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
      expect(
        screen.getByText(/1 finished file has not been downloaded yet\. Leave this queue to repair\?/i),
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Open Repair PDF' }))

      await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/repair', damagedFile))
      expect(mocks.push).toHaveBeenCalledWith('/repair?returnTo=%2Fcompress')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('completes normal files and exposes an Unlock PDF handoff on failed encrypted batch rows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'locked.pdf') {
          return {
            ok: false,
            status: 422,
            headers: { get: () => 'application/json' },
            json: async () => ({
              detail: 'Unlock this PDF before compressing it.',
              code: 'ENCRYPTED_PDF',
            }),
            blob: async () => new Blob(),
          }
        }
        return pdfResponse(`compressed_${file.name}`)
      }),
    )

    renderShell()
    const normalFile = new File(['%PDF-1.4'], 'normal.pdf', { type: 'application/pdf' })
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    dropFiles([normalFile, lockedFile])

    expect(await screen.findByText('locked.pdf')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument())
    // Inline unlock card opens automatically below the ENCRYPTED_PDF error banner.
    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()

    // With undownloaded finished items, Open Unlock PDF fallback asks for inline confirmation.
    const fallbackButton = screen.getByRole('button', { name: 'Open Unlock PDF' })
    expect(fallbackButton).not.toBeDisabled()
    fireEvent.click(fallbackButton)
    expect(
      screen.getByText(/1 finished file has not been downloaded yet\. Leave this queue to unlock\?/i),
    ).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()

    // Dismissing confirmation keeps the user in the queue.
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(
      screen.queryByText(/1 finished file has not been downloaded yet\. Leave this queue to unlock\?/i),
    ).toBeNull()

    // Downloading the finished item marks it downloaded without removing the row,
    // so Open Unlock PDF proceeds directly on click.
    fireEvent.click(screen.getByRole('link', { name: /Download compressed_normal\.pdf/i }))
    expect(screen.getByText('normal.pdf')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile))
    expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompress')
  })

  it('detects encrypted PDFs upfront in batch mode, unlocks in place, and auto-retries post-error ENCRYPTED_PDF rows', async () => {
    mocks.encryptedFileNames = new Set(['locked.pdf'])
    mocks.submitJob.mockReset()
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['%PDF-1.4 unlocked-bytes'], { type: 'application/pdf' }),
      json: async () => ({}),
    })

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      if (file.name === 'locked.pdf' && file.size < 12) {
        return {
          ok: false,
          status: 422,
          headers: { get: () => 'application/json' },
          json: async () => ({
            detail: 'Unlock this PDF before compressing it.',
            code: 'ENCRYPTED_PDF',
          }),
          blob: async () => new Blob(),
        }
      }
      return pdfResponse(`compressed_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      renderShell()
      const normalFile = new File(['%PDF-1.4 ok'], 'normal.pdf', { type: 'application/pdf' })
      const lockedFile = new File(['%PDF-enc'], 'locked.pdf', { type: 'application/pdf' })
      dropFiles([normalFile, lockedFile])

      // Upfront encryption detection marks only locked.pdf as Password-protected before Process.
      expect(await screen.findByText('Password-protected')).toBeInTheDocument()
      expect(screen.getByText('Queued')).toBeInTheDocument()
      expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()

      // Running without unlocking first completes normal.pdf and opens inline unlock on locked.pdf.
      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument())
      expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()

      // Unlocking in place replaces locked.pdf, preserves normal.pdf download, and auto-retries only locked.pdf.
      mocks.encryptedFileNames = new Set()
      fireEvent.change(screen.getByLabelText('PDF password'), {
        target: { value: 'unlock-secret' },
      })
      fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

      await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
      expect(screen.queryByTestId('inline-pdf-unlock-card')).toBeNull()
      expect(screen.getByRole('link', { name: /Download compressed_normal\.pdf/i })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Download compressed_locked\.pdf/i })).toBeInTheDocument()
      // normal.pdf was processed once; locked.pdf was processed twice (initial fail + auto-retry).
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      mocks.encryptedFileNames = new Set()
      vi.unstubAllGlobals()
    }
  })
})

describe('ToolShell single-file batch escalation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/compress'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
  })

  function getAddMoreInput(): HTMLInputElement {
    const addMoreBtn = screen.getByRole('button', { name: 'Add more files' })
    const input = addMoreBtn.nextElementSibling as HTMLInputElement | null
    if (!input || input.tagName !== 'INPUT') {
      throw new Error('Expected sibling file input after Add more files button')
    }
    return input
  }

  function getReplaceInput(): HTMLInputElement {
    const replaceBtn = screen.getByRole('button', { name: 'Replace' })
    const input = replaceBtn.nextElementSibling as HTMLInputElement | null
    if (!input || input.tagName !== 'INPUT') {
      throw new Error('Expected sibling file input after Replace button')
    }
    return input
  }

  it('shows Add more files only on single-file batch-enabled workspaces', () => {
    const loaded = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })
    const { unmount } = renderShell({ file: loaded, supportsBatch: true })
    const addMoreBtn = screen.getByRole('button', { name: 'Add more files' })
    expect(addMoreBtn).toBeInTheDocument()
    expect(getAddMoreInput()).toHaveAttribute('multiple')
    expect(screen.getByRole('button', { name: 'Replace' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove file' })).toBeInTheDocument()
    unmount()

    const { unmount: unmountNonBatch } = renderShell({
      file: loaded,
      supportsBatch: false,
      batch: undefined,
    })
    expect(screen.queryByRole('button', { name: 'Add more files' })).toBeNull()
    unmountNonBatch()

    renderShell({
      files: [loaded],
      onFilesAccepted: vi.fn(),
      supportsBatch: true,
    })
    expect(screen.queryByRole('button', { name: 'Add more files' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add files' })).toBeInTheDocument()
  })

  it('escalates from single-file mode via Add more files while preserving file and settings', async () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })
    const onReset = vi.fn()
    const onBatchEscalate = vi.fn()

    renderShell({
      file: loaded,
      onReset,
      onBatchEscalate,
      settings: <div data-testid="preserved-settings">Balanced preset</div>,
    })

    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(screen.getByText('first.pdf')).toBeInTheDocument()
    expect(screen.getByText('second.pdf')).toBeInTheDocument()
    expect(screen.getByTestId('preserved-settings')).toBeInTheDocument()
    expect(onBatchEscalate).toHaveBeenCalledTimes(1)
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(onReset).not.toHaveBeenCalled()
  })

  it('pasting a file onto an active single-file workspace replaces it instead of escalating', async () => {
    // Escalation is explicit-action-only ("Add more files"); paste keeps replace behavior.
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf', lastModified: 200 })
    const onReset = vi.fn()
    const onBatchEscalate = vi.fn()
    const onFileAccepted = vi.fn()

    renderShell({
      file: loaded,
      onFileAccepted,
      onReset,
      onBatchEscalate,
    })

    fireEvent.paste(window, { clipboardData: { files: [pasted] } })

    expect(onFileAccepted).toHaveBeenCalledWith(pasted)
    expect(onBatchEscalate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    expect(onReset).not.toHaveBeenCalled()
  })

  it('invokes onBatchEscalate when pasting multiple files onto an active single-file workspace', async () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const pastedA = new File(['%PDF-1.4'], 'pasted-a.pdf', { type: 'application/pdf', lastModified: 200 })
    const pastedB = new File(['%PDF-1.4'], 'pasted-b.pdf', { type: 'application/pdf', lastModified: 300 })
    const onReset = vi.fn()
    const onBatchEscalate = vi.fn()

    renderShell({
      file: loaded,
      onReset,
      onBatchEscalate,
      settings: <div data-testid="preserved-settings">Balanced preset</div>,
    })

    fireEvent.paste(window, { clipboardData: { files: [pastedA, pastedB] } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(screen.getByText('pasted-a.pdf')).toBeInTheDocument()
    expect(screen.getByText('pasted-b.pdf')).toBeInTheDocument()
    expect(screen.getByTestId('preserved-settings')).toBeInTheDocument()
    expect(onBatchEscalate).toHaveBeenCalledTimes(1)
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(onReset).not.toHaveBeenCalled()
  })

  it('waits for confirmation before invoking onBatchEscalate on multi-file paste with unsaved changes', async () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const pastedA = new File(['%PDF-1.4'], 'pasted-a.pdf', { type: 'application/pdf', lastModified: 200 })
    const pastedB = new File(['%PDF-1.4'], 'pasted-b.pdf', { type: 'application/pdf', lastModified: 300 })
    const onReset = vi.fn()
    const onBatchEscalate = vi.fn()

    renderShell({
      file: loaded,
      onReset,
      onBatchEscalate,
      hasUnsavedChanges: true,
    })

    fireEvent.paste(window, { clipboardData: { files: [pastedA, pastedB] } })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(onBatchEscalate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('batch-queue')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(onBatchEscalate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('batch-queue')).toBeNull()

    fireEvent.paste(window, { clipboardData: { files: [pastedA, pastedB] } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(onBatchEscalate).toHaveBeenCalledTimes(1)
    expect(onReset).not.toHaveBeenCalled()
  })

  it('does not invoke onBatchEscalate when pasting multiple files onto an empty dropzone', async () => {
    const pastedA = new File(['%PDF-1.4'], 'pasted-a.pdf', { type: 'application/pdf', lastModified: 200 })
    const pastedB = new File(['%PDF-1.4'], 'pasted-b.pdf', { type: 'application/pdf', lastModified: 300 })
    const onBatchEscalate = vi.fn()

    renderShell({
      file: null,
      onBatchEscalate,
    })

    fireEvent.paste(window, { clipboardData: { files: [pastedA, pastedB] } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(onBatchEscalate).not.toHaveBeenCalled()
  })

  it('requires onBatchEscalate at compile time whenever supportsBatch is true', () => {
    const invalidMissingEscalate = () => (
      // @ts-expect-error supportsBatch requires onBatchEscalate
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        supportsBatch
        batch={defaultBatchConfig}
      />
    )
    expect(typeof invalidMissingEscalate).toBe('function')

    const invalidMissingBatch = () => (
      // @ts-expect-error supportsBatch requires batch
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        supportsBatch
        onBatchEscalate={vi.fn()}
      />
    )
    expect(typeof invalidMissingBatch).toBe('function')
  })

  it('stays in single-file mode and shows a notice when escalated files are invalid, oversized, or duplicates', async () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const onBatchEscalate = vi.fn()

    renderShell({ file: loaded, onBatchEscalate })

    // Invalid file type
    fireEvent.change(getAddMoreInput(), {
      target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    })
    expect(await screen.findByText(/only \.PDF files are supported/i)).toBeInTheDocument()
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    expect(onBatchEscalate).not.toHaveBeenCalled()

    // Oversized file
    const oversized = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf', lastModified: 200 })
    Object.defineProperty(oversized, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.change(getAddMoreInput(), { target: { files: [oversized] } })
    expect(await screen.findByText(/30 MB limit/i)).toBeInTheDocument()
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    expect(onBatchEscalate).not.toHaveBeenCalled()

    // Duplicate of currently loaded file (same name, size, lastModified)
    const duplicate = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    fireEvent.change(getAddMoreInput(), { target: { files: [duplicate] } })
    expect(await screen.findByText(/1 duplicate file ignored/i)).toBeInTheDocument()
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    expect(onBatchEscalate).not.toHaveBeenCalled()
  })

  it('keeps the original file first and caps at 20 files when escalating over MAX_BATCH_FILES', async () => {
    const loaded = new File(['%PDF-1.4'], 'loaded.pdf', { type: 'application/pdf', lastModified: 1 })
    const extra = Array.from(
      { length: 20 },
      (_, idx) =>
        new File(['%PDF-1.4'], `extra-${idx + 1}.pdf`, {
          type: 'application/pdf',
          lastModified: idx + 2,
        }),
    )

    renderShell({ file: loaded })
    fireEvent.change(getAddMoreInput(), { target: { files: extra } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(20)
    expect(queue.children[0].textContent).toContain('loaded.pdf')
    expect(screen.getByText(/Only 20 files fit in one batch; 1 was not added\./i)).toBeInTheDocument()
  })

  it('clears parent state via onReset when removing the final item from an escalated batch queue', async () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })
    const onReset = vi.fn()

    renderShell({ file: loaded, onReset })
    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    // Removing the first of 2 items keeps batch mode without calling onReset
    fireEvent.click(screen.getByRole('button', { name: 'Remove second.pdf' }))
    expect(screen.getByTestId('batch-queue').children).toHaveLength(1)
    expect(onReset).not.toHaveBeenCalled()

    // Removing the final item calls onClear -> onReset instead of falling back to stale single-file state
    fireEvent.click(screen.getByRole('button', { name: 'Remove first.pdf' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('keeps Replace and hasUnsavedChanges confirmation behavior unchanged', () => {
    const loaded = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const replacement = new File(['%PDF-1.4'], 'replacement.pdf', {
      type: 'application/pdf',
      lastModified: 200,
    })
    const onFileAccepted = vi.fn()
    const onReset = vi.fn()
    const onBatchEscalate = vi.fn()

    renderShell({
      file: loaded,
      onFileAccepted,
      onReset,
      onBatchEscalate,
      hasUnsavedChanges: true,
    })

    // Replace prompts through the dirty guard (hasUnsavedChanges) and never escalates
    fireEvent.change(getReplaceInput(), { target: { files: [replacement] } })
    expect(onFileAccepted).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(onBatchEscalate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('batch-queue')).toBeNull()

    // Remove file still opens ConfirmDialog when hasUnsavedChanges is true
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(onReset).not.toHaveBeenCalled()
  })
})

describe('ToolShell batch resilience guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/compress'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.failZip = false
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  it('confirms Clear all and guards beforeunload when undownloaded batch results exist, preserving state on cancel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse()))
    const onReset = vi.fn()
    renderShell({ onReset })

    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    // beforeunload is guarded while undownloaded done results exist
    const dirtyUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyUnload)
    expect(dirtyUnload.defaultPrevented).toBe(true)

    // Download one file so 1 undownloaded remains
    const downloadLinks = screen.getAllByRole('link', { name: /Download /i })
    fireEvent.click(downloadLinks[0])

    // Clicking Clear all opens ConfirmDialog with undownloaded count
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(screen.getByText('Discard undownloaded batch results?')).toBeInTheDocument()
    expect(screen.getByText(/1 finished file has not been downloaded yet/i)).toBeInTheDocument()

    // Cancelling keeps queue AND downloaded state intact (still 1 undownloaded, not 2)
    fireEvent.click(screen.getByRole('button', { name: 'Keep results' }))
    expect(onReset).not.toHaveBeenCalled()
    expect(screen.getByText('doc-1.pdf')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(screen.getByText(/1 finished file has not been downloaded yet/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep results' }))

    // Downloading the remaining file clears the guard
    fireEvent.click(downloadLinks[1])
    const cleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload)
    expect(cleanUnload.defaultPrevented).toBe(false)

    // Clear all now resets immediately without confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('does not invoke onSubmit on Enter while in batch mode or on a single-file error screen', async () => {
    const onSubmit = vi.fn()
    const { unmount } = renderShell({ onSubmit })

    dropFiles(makeFiles(2))
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()

    unmount()

    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onSubmit,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Something went wrong.',
      },
    })

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('rejects unsupported file types added via Add more files and shows addMessage', async () => {
    renderShell()

    dropFiles(makeFiles(2))
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    const addMoreButton = screen.getByRole('button', { name: 'Add more files' })
    const fileInput = addMoreButton.nextElementSibling as HTMLInputElement
    const invalidFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    fireEvent.change(fileInput, { target: { files: [invalidFile] } })

    expect(await screen.findByText(/notes\.txt.*only \.PDF files are supported/i)).toBeInTheDocument()
    expect(screen.getByTestId('batch-queue').children).toHaveLength(2)
  })

  it('retries a single failed batch item inline without touching other failed items', async () => {
    let failFirst = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'doc-1.pdf' && failFirst) {
          return {
            ok: false,
            status: 500,
            headers: { get: () => 'application/json' },
            json: async () => ({ detail: 'Temporary error' }),
            blob: async () => new Blob(),
          }
        }
        if (file.name === 'doc-2.pdf') {
          return {
            ok: false,
            status: 500,
            headers: { get: () => 'application/json' },
            json: async () => ({ detail: 'Persistent error' }),
            blob: async () => new Blob(),
          }
        }
        return pdfResponse(`compressed_${file.name}`)
      }),
    )

    renderShell()
    dropFiles(makeFiles(2))
    expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    expect(await screen.findByText('Temporary error')).toBeInTheDocument()
    expect(screen.getByText('Persistent error')).toBeInTheDocument()

    const retryButtons = screen.getAllByRole('button', { name: 'Retry' })
    expect(retryButtons).toHaveLength(2)

    failFirst = false
    fireEvent.click(retryButtons[0])

    await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument())
    expect(screen.getByText('Persistent error')).toBeInTheDocument()
  })
})

describe('ToolShell built-in PDF preview and result compare', () => {
  const sampleFile = new File([new Uint8Array(2048)], 'report.pdf', { type: 'application/pdf' })
  const sampleBlob = new Blob([new Uint8Array(1024)], { type: 'application/pdf' })
  const doneJob = {
    ...baseJob,
    isDone: true,
    downloadUrl: 'blob:done-pdf',
    resultBlob: sampleBlob,
    fileName: 'processed_report.pdf',
  }

  it('opens and closes PdfPreviewModal via the built-in Preview PDF button', async () => {
    renderShell({
      file: sampleFile,
      job: doneJob,
      enablePdfPreview: true,
      previewFileName: 'numbered_report.pdf',
    })

    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    const modal = await screen.findByTestId('pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'true')
    expect(modal).toHaveAttribute('data-url', 'blob:done-pdf')
    expect(modal).toHaveAttribute('data-filename', 'numbered_report.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Close preview modal' }))
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('falls back to resolvedFileName (including edits) when previewFileName is omitted', async () => {
    renderShell({
      file: sampleFile,
      job: doneJob,
      enablePdfPreview: true,
    })

    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('pdf-preview-modal')).toHaveAttribute(
      'data-filename',
      'processed_report.pdf',
    )

    fireEvent.change(screen.getByLabelText('Output filename'), {
      target: { value: 'custom-name' },
    })
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute(
      'data-filename',
      'custom-name.pdf',
    )
  })

  it('renders custom doneActions immediately before the built-in Preview PDF button', () => {
    renderShell({
      file: sampleFile,
      job: doneJob,
      enablePdfPreview: true,
      doneActions: <button type="button">Continue in Compress PDF</button>,
    })

    const customButton = screen.getByRole('button', { name: 'Continue in Compress PDF' })
    const previewButton = screen.getByRole('button', { name: 'Preview PDF' })
    expect(
      customButton.compareDocumentPosition(previewButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('gates preview button and modal on enablePdfPreview, isDone, downloadUrl, and !doneContent', async () => {
    const { rerender } = renderShell({
      file: sampleFile,
      job: doneJob,
      enablePdfPreview: false,
    })
    expect(screen.queryByRole('button', { name: 'Preview PDF' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    const baseProps = {
      icon: <span />,
      title: 'Compress PDF',
      subtitle: 'Reduce size',
      file: sampleFile,
      onFileAccepted: vi.fn(),
      onReset: vi.fn(),
      onSubmit: vi.fn(),
      submitLabel: 'Compress PDF',
      busyMessage: 'Compressing...',
      doneTitle: 'Done',
      doneBody: 'Ready',
      downloadLabel: 'Download PDF',
      errorTitle: 'Failed',
    }

    // Open the modal, then toggle enablePdfPreview to false and back to true: must stay closed
    rerender(<ToolShell {...baseProps} job={doneJob} enablePdfPreview />)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    rerender(<ToolShell {...baseProps} job={doneJob} enablePdfPreview={false} />)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    rerender(<ToolShell {...baseProps} job={doneJob} enablePdfPreview />)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    // Missing downloadUrl hides modal
    rerender(
      <ToolShell
        {...baseProps}
        job={{ ...doneJob, downloadUrl: null }}
        enablePdfPreview
      />,
    )
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    // Custom doneContent hides modal
    rerender(
      <ToolShell
        {...baseProps}
        job={doneJob}
        doneContent={<div>Custom result</div>}
        enablePdfPreview
      />,
    )
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('closes an open preview modal on Start over and Adjust settings', async () => {
    const onReset = vi.fn()
    // onAdjustSettings was removed (#208); Adjust settings now falls back to
    // job.reset ?? onRetry, and the mock job has no reset, so onRetry fires.
    const onRetryAdjust = vi.fn()
    renderShell({
      file: sampleFile,
      job: doneJob,
      onReset,
      onRetry: onRetryAdjust,
      enablePdfPreview: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    expect(onRetryAdjust).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    expect(onReset).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('renders built-in ResultCompare when enableResultCompare is true and doneCompare is unset', async () => {
    renderShell({
      file: sampleFile,
      job: doneJob,
      enableResultCompare: true,
    })

    const compare = await screen.findByTestId('result-compare')
    expect(compare).toHaveAttribute('data-before-name', 'report.pdf')
    expect(compare).toHaveAttribute('data-after-size', '1024')
    expect(compare).toHaveAttribute('data-before-label', 'Before • 2 KB')
    expect(compare).toHaveAttribute('data-after-label', 'After • 1 KB')
  })

  it('respects explicit doneCompare over enableResultCompare and skips when file/blob missing', () => {
    const { rerender } = renderShell({
      file: sampleFile,
      job: doneJob,
      enableResultCompare: true,
      doneCompare: <div data-testid="custom-compare">Custom</div>,
    })

    expect(screen.getByTestId('custom-compare')).toBeInTheDocument()
    expect(screen.queryByTestId('result-compare')).not.toBeInTheDocument()

    rerender(
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={doneJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        enableResultCompare
      />,
    )
    expect(screen.queryByTestId('result-compare')).not.toBeInTheDocument()
  })
})

describe('ToolShell dropzone copy and inline batch limits', () => {
  it('preserves custom dropzoneText and dropzoneHint on batch-enabled tools and surfaces batch limits in the footer', () => {
    const prompt = 'Drop your image here (JPG, PNG, WEBP, HEIC, or AVIF)'
    const hint =
      'Balanced mode keeps visual quality while shrinking the file. Max compression is best for sharing.'

    renderShell({
      dropzoneText: prompt,
      dropzoneHint: hint,
    })

    expect(screen.getByRole('heading', { level: 2, name: prompt })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: prompt })).toHaveAttribute('aria-label', prompt)
    expect(screen.getByText('1 to 20 files · Maximum 30 MB per file')).toBeInTheDocument()
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.queryByText(/Drop 2-20 files here for batch mode/i)).toBeNull()
    expect(screen.queryByText(/One file keeps the single-file flow/i)).toBeNull()
  })

  it('uses the default PDF prompt while still showing dropzoneHint and batch limits when dropzoneText is omitted', () => {
    const hint =
      'Enter the current password to decrypt. If the PDF only restricts editing or printing, it opens without one.'

    renderShell({
      dropzoneText: undefined,
      dropzoneHint: hint,
    })

    expect(
      screen.getByRole('heading', { level: 2, name: 'Drop your PDF here' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Drop your PDF here' })).toHaveAttribute(
      'aria-label',
      'Drop your PDF here',
    )
    expect(screen.getByText('1 to 20 files · Maximum 30 MB per file')).toBeInTheDocument()
    expect(screen.getByText(hint)).toBeInTheDocument()
  })

  it('keeps the per-request footer label on non-batch tools', () => {
    renderShell({
      supportsBatch: false,
      batch: undefined,
      dropzoneText: 'Drop your PDFs here',
      dropzoneHint: 'Combine multiple PDFs in order.',
    })

    expect(
      screen.getByRole('heading', { level: 2, name: 'Drop your PDFs here' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Maximum 30 MB per request')).toBeInTheDocument()
    expect(screen.getByText('Combine multiple PDFs in order.')).toBeInTheDocument()
  })
})

describe('ToolShell global paste guards', () => {
  afterEach(() => {
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    mocks.submitJob.mockReset()
  })

  it('blocks global file paste while a single-file job is submitting', () => {
    const onFileAccepted = vi.fn()
    const onFilesAccepted = vi.fn()
    const existing = new File(['%PDF-1.4'], 'active.pdf', { type: 'application/pdf' })
    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' })

    renderShell({
      file: existing,
      onFileAccepted,
      onFilesAccepted,
      hasUnsavedChanges: true,
      job: { ...baseJob, isSubmitting: true },
    })

    fireEvent.paste(window, { clipboardData: { files: [pasted] } })

    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(onFilesAccepted).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('blocks global file paste while a batch job is running', async () => {
    const originalFetch = global.fetch
    const resolvers: Array<(value: Response) => void> = []
    global.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        }),
    ) as unknown as typeof fetch

    const onFileAccepted = vi.fn()
    const onFilesAccepted = vi.fn()
    try {
      renderShell({
        onFileAccepted,
        onFilesAccepted,
      })

      const initialFiles = makeFiles(2)
      fireEvent.paste(window, { clipboardData: { files: initialFiles } })
      expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()
      expect(screen.getByTestId('batch-queue').children).toHaveLength(2)

      fireEvent.click(screen.getByRole('button', { name: /Process 2 files/i }))
      expect(await screen.findByRole('button', { name: /Cancel/i })).toBeInTheDocument()

      const extra = new File(['%PDF-1.4'], 'extra.pdf', { type: 'application/pdf' })
      fireEvent.paste(window, { clipboardData: { files: [extra] } })

      expect(screen.getByTestId('batch-queue').children).toHaveLength(2)
      expect(screen.queryByText('extra.pdf')).toBeNull()
      expect(onFileAccepted).not.toHaveBeenCalled()
      expect(onFilesAccepted).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))
      for (const resolve of resolvers) {
        resolve(pdfResponse('compressed_doc-1.pdf') as unknown as Response)
      }
    } finally {
      global.fetch = originalFetch
    }
  })

  it('blocks global file paste while inline password unlock is active (isLockedWorkspace)', () => {
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    }

    const onFileAccepted = vi.fn()
    const onFilesAccepted = vi.fn()
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const pasted = new File(['%PDF-1.4'], 'replacement.pdf', { type: 'application/pdf' })

    renderShell({
      file: lockedFile,
      onFileAccepted,
      onFilesAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })

    fireEvent.paste(window, { clipboardData: { files: [pasted] } })

    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(onFilesAccepted).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('blocks global file paste when a native dialog, chain popover, or tile menu is open', () => {
    const onFileAccepted = vi.fn()
    const onFilesAccepted = vi.fn()
    const existing = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' })

    renderShell({
      file: existing,
      onFileAccepted,
      onFilesAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
    })

    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      fireEvent.paste(window, { clipboardData: { files: [pasted] } })
      expect(onFileAccepted).not.toHaveBeenCalled()
      expect(onFilesAccepted).not.toHaveBeenCalled()
      expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    } finally {
      dialog.remove()
    }

    const popover = document.createElement('div')
    popover.setAttribute('data-chain-popover', 'open')
    document.body.appendChild(popover)
    try {
      fireEvent.paste(window, { clipboardData: { files: [pasted] } })
      expect(onFileAccepted).not.toHaveBeenCalled()
      expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    } finally {
      popover.remove()
    }

    const tileMenu = document.createElement('div')
    tileMenu.setAttribute('data-tile-menu', 'open')
    document.body.appendChild(tileMenu)
    try {
      fireEvent.paste(window, { clipboardData: { files: [pasted] } })
      expect(onFileAccepted).not.toHaveBeenCalled()
      expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    } finally {
      tileMenu.remove()
    }
  })

  it('skips global file paste when the event target is an editable field or already defaultPrevented', () => {
    const onFileAccepted = vi.fn()
    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' })

    renderShell({
      onFileAccepted,
      supportsBatch: false,
      batch: undefined,
    })

    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.append(input, textarea, select, editable)

    try {
      for (const target of [input, textarea, select, editable]) {
        fireEvent.paste(target, { clipboardData: { files: [pasted] } })
      }
      expect(onFileAccepted).not.toHaveBeenCalled()

      const preventedEvent = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(preventedEvent, 'clipboardData', {
        value: { files: [pasted] },
      })
      preventedEvent.preventDefault()
      window.dispatchEvent(preventedEvent)
      expect(onFileAccepted).not.toHaveBeenCalled()

      // Idle workspace paste outside editable fields still works
      fireEvent.paste(window, { clipboardData: { files: [pasted] } })
      expect(onFileAccepted).toHaveBeenCalledTimes(1)
      expect(onFileAccepted).toHaveBeenCalledWith(pasted)
    } finally {
      input.remove()
      textarea.remove()
      select.remove()
      editable.remove()
    }
  })
})

describe('ToolShell error-state replacement recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/compress'
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('resets job, clears repairError and handoff, and accepts file when pasting a valid PDF on an error screen', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const callOrder: string[] = []
    const jobReset = vi.fn(() => callOrder.push('job.reset'))
    const onRetry = vi.fn(() => callOrder.push('onRetry'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'clean.pdf', { type: 'application/pdf' })

    renderShell({
      file: damagedFile,
      onFileAccepted,
      onRetry,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF.',
        errorCode: 'CORRUPT_PDF',
        reset: jobReset,
      },
    })

    // Trigger a failed Repair handoff so repairError is rendered
    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    fireEvent.paste(window, { clipboardData: { files: [replacement] } })

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
    expect(onFileAccepted).toHaveBeenCalledTimes(1)
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(callOrder).toEqual(['job.reset', 'onFileAccepted'])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()
  })

  it('clears recovery errors and resets the failed job when multi-file paste escalates to batch', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const callOrder: string[] = []
    const jobReset = vi.fn(() => callOrder.push('job.reset'))
    const onRetry = vi.fn(() => callOrder.push('onRetry'))
    const onBatchEscalate = vi.fn(() => callOrder.push('onBatchEscalate'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    const replacementA = new File(['%PDF-1.4'], 'clean-a.pdf', { type: 'application/pdf' })
    const replacementB = new File(['%PDF-1.4'], 'clean-b.pdf', { type: 'application/pdf' })

    renderShell({
      file: damagedFile,
      onFileAccepted,
      onRetry,
      onBatchEscalate,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF.',
        errorCode: 'CORRUPT_PDF',
        reset: jobReset,
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    fireEvent.paste(window, { clipboardData: { files: [replacementA, replacementB] } })

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(onBatchEscalate).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['job.reset', 'onBatchEscalate'])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()
  })

  it('clears unlockError and resets job when pasting a valid PDF on an ENCRYPTED_PDF handoff error screen', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const jobReset = vi.fn()
    const onFilesAccepted = vi.fn()
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'unlocked.pdf', { type: 'application/pdf' })

    // Omit onFileAccepted/onFileUnlocked so ToolShell renders the Unlock handoff button
    // (canInlineUnlockSingleFile === false), allowing us to trigger unlockError.
    renderShell({
      file: lockedFile,
      onFileAccepted: undefined,
      onFilesAccepted,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This PDF is password-protected.',
        errorCode: 'ENCRYPTED_PDF',
        reset: jobReset,
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Unlock this PDF/i }))
    expect(await screen.findByText(/Could not send this file to Unlock PDF/i)).toBeInTheDocument()

    fireEvent.paste(window, { clipboardData: { files: [replacement] } })

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(onFilesAccepted).toHaveBeenCalledWith([replacement])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(screen.queryByText(/Could not send this file to Unlock PDF/i)).toBeNull()
  })

  it('falls back to onRetry when job.reset is absent during paste on an error screen', () => {
    const callOrder: string[] = []
    const onRetry = vi.fn(() => callOrder.push('onRetry'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'clean.pdf', { type: 'application/pdf' })

    renderShell({
      file: damagedFile,
      onFileAccepted,
      onRetry,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Compression failed.',
        reset: undefined,
      },
    })

    fireEvent.paste(window, { clipboardData: { files: [replacement] } })

    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(callOrder).toEqual(['onRetry', 'onFileAccepted'])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
  })

  it('does not reset job or clear recovery errors when pasting an invalid or oversized file on an error screen', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const jobReset = vi.fn()
    const onRetry = vi.fn()
    const onFileAccepted = vi.fn()
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    const invalidFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    const oversizedFile = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedFile, 'size', { value: 31 * 1024 * 1024 })

    renderShell({
      file: damagedFile,
      onFileAccepted,
      onRetry,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF.',
        errorCode: 'CORRUPT_PDF',
        reset: jobReset,
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    fireEvent.paste(window, { clipboardData: { files: [invalidFile] } })
    fireEvent.paste(window, { clipboardData: { files: [oversizedFile] } })

    expect(jobReset).not.toHaveBeenCalled()
    expect(onRetry).not.toHaveBeenCalled()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(mocks.clearHandoff).not.toHaveBeenCalled()
    expect(screen.getByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()
  })

  it('only resets error state after confirming the dirty-state dialog on paste', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
    const callOrder: string[] = []
    const jobReset = vi.fn(() => callOrder.push('job.reset'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const damagedFile = new File(['%PDF-1.4\nbroken'], 'broken.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'clean.pdf', { type: 'application/pdf' })

    renderShell({
      file: damagedFile,
      onFileAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'This file could not be read as a PDF.',
        errorCode: 'CORRUPT_PDF',
        reset: jobReset,
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    // Paste opens the dirty confirmation dialog without resetting yet
    fireEvent.paste(window, { clipboardData: { files: [replacement] } })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(jobReset).not.toHaveBeenCalled()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    // Canceling keeps error state intact
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(jobReset).not.toHaveBeenCalled()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()

    // Confirming resets error state, clears repairError, and accepts the file
    fireEvent.paste(window, { clipboardData: { files: [replacement] } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(callOrder).toEqual(['job.reset', 'onFileAccepted'])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
    expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()
  })

  it('follows the same reset sequence through Replace when confirmed while isError is true', () => {
    const callOrder: string[] = []
    const jobReset = vi.fn(() => callOrder.push('job.reset'))
    const onRetry = vi.fn(() => callOrder.push('onRetry'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const existing = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'replacement.pdf', { type: 'application/pdf' })

    const { rerender } = renderShell({
      file: existing,
      onFileAccepted,
      onRetry,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
      job: {
        ...baseJob,
        reset: jobReset,
      },
    })

    // Select a replacement via Replace -> opens ConfirmDialog
    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [replacement] } })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()

    // Job transitions to error while confirmation dialog is open
    rerender(
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={existing}
        onFileAccepted={onFileAccepted}
        onReset={vi.fn()}
        onRetry={onRetry}
        hasUnsavedChanges
        job={{
          ...baseJob,
          isError: true,
          submitError: 'Compression failed.',
          reset: jobReset,
        }}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    // Still not reset before confirmation
    expect(jobReset).not.toHaveBeenCalled()
    expect(onFileAccepted).not.toHaveBeenCalled()

    // Confirming Replace resets the error job (without calling onRetry) and accepts the file
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(callOrder).toEqual(['job.reset', 'onFileAccepted'])
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/compress')
  })

  it('transitions cleanly for inspect-error overlays by calling job.reset instead of inspect retry on paste', () => {
    const callOrder: string[] = []
    const jobReset = vi.fn(() => callOrder.push('job.reset'))
    const inspectRetry = vi.fn(() => callOrder.push('inspect.retry'))
    const onFileAccepted = vi.fn(() => callOrder.push('onFileAccepted'))
    const failedFile = new File(['%PDF-1.4'], 'bad-meta.pdf', { type: 'application/pdf' })
    const replacement = new File(['%PDF-1.4'], 'good-meta.pdf', { type: 'application/pdf' })

    renderShell({
      title: 'Edit Metadata',
      file: failedFile,
      onFileAccepted,
      onRetry: inspectRetry,
      supportsBatch: false,
      batch: undefined,
      // Mirrors overlayInspectError(job, metadataInspect, file): isError is overlaid while job.reset stays defined
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Could not read document metadata.',
        reset: jobReset,
      },
    })

    fireEvent.paste(window, { clipboardData: { files: [replacement] } })

    expect(jobReset).toHaveBeenCalledTimes(1)
    expect(inspectRetry).not.toHaveBeenCalled()
    expect(onFileAccepted).toHaveBeenCalledWith(replacement)
    expect(callOrder).toEqual(['job.reset', 'onFileAccepted'])
  })
})

describe('ToolShell window-level file drop overlay', () => {
  function dispatchWindowDrag(
    type: 'dragenter' | 'dragover' | 'dragleave' | 'drop' | 'dragend',
    options: {
      files?: File[]
      types?: string[]
      items?: Array<{ kind: string; type?: string }>
      relatedTarget?: EventTarget | null
      clientX?: number
      clientY?: number
      prePreventDefault?: boolean
    } = {},
  ) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    const files = options.files ?? []
    const types = options.types ?? (files.length > 0 ? ['Files'] : [])
    const items =
      options.items ??
      files.map((file) => ({
        kind: 'file',
        type: file.type,
      }))
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        files,
        types,
        items,
        dropEffect: 'none',
      },
      configurable: true,
    })
    if ('relatedTarget' in options) {
      Object.defineProperty(event, 'relatedTarget', { value: options.relatedTarget })
    }
    if ('clientX' in options) {
      Object.defineProperty(event, 'clientX', { value: options.clientX })
    }
    if ('clientY' in options) {
      Object.defineProperty(event, 'clientY', { value: options.clientY })
    }
    if (options.prePreventDefault) {
      event.preventDefault()
    }
    fireEvent(window, event)
    return event
  }

  function renderWindowDropShell(
    overrides: Partial<React.ComponentProps<typeof ToolShell>> = {},
  ) {
    const batch = {
      endpoint: '/api/v1/pdf/compress',
      buildFormData: (candidate: File) => {
        const fd = new FormData()
        fd.append('file', candidate)
        return fd
      },
      operation: 'compressed',
    }
    const props = {
      icon: <span aria-hidden="true">PDF</span>,
      title: 'Compress PDF',
      subtitle: 'Reduce file size',
      file: null,
      onFileAccepted: vi.fn(),
      onReset: vi.fn(),
      job: baseJob,
      onSubmit: vi.fn(),
      submitLabel: 'Compress PDF',
      busyMessage: 'Compressing…',
      doneTitle: 'Done',
      doneBody: 'Ready',
      downloadLabel: 'Download',
      errorTitle: 'Failed',
      supportsBatch: true,
      batch,
      onBatchEscalate: vi.fn(),
      ...overrides,
    } as React.ComponentProps<typeof ToolShell>
    return render(<ToolShell {...props} />)
  }

  it('prevents navigation, shows replace overlay, and gates dirty single-file replacement via ConfirmDialog', () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf', lastModified: 100 })
    const incoming = new File(['%PDF-1.4'], 'next.pdf', { type: 'application/pdf', lastModified: 200 })
    const onFileAccepted = vi.fn()

    renderWindowDropShell({
      file: current,
      onFileAccepted,
      hasUnsavedChanges: true,
    })

    const dragOverEvent = dispatchWindowDrag('dragover', { files: [incoming] })
    expect(dragOverEvent.defaultPrevented).toBe(true)
    const overlay = screen.getByTestId('workspace-drop-overlay')
    expect(overlay).toHaveAttribute('data-drop-variant', 'replace')
    expect(overlay).toHaveTextContent('Drop to replace current file')
    expect(screen.getByRole('status')).toHaveTextContent(/Drop to replace current file/i)

    const dropEvent = dispatchWindowDrag('drop', { files: [incoming] })
    expect(dropEvent.defaultPrevented).toBe(true)
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(/Replacing current\.pdf with next\.pdf will discard your unsaved changes in Compress PDF\./),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onFileAccepted).toHaveBeenCalledWith(incoming)
  })

  it('keeps single-file replace behavior when dropping 1 file onto a batch-capable workspace and escalates on multi-file drop', async () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf', lastModified: 100 })
    const single = new File(['%PDF-1.4'], 'single.pdf', { type: 'application/pdf', lastModified: 200 })
    const [multiA, multiB] = makeFiles(2)
    const onFileAccepted = vi.fn()
    const onBatchEscalate = vi.fn()

    renderWindowDropShell({
      file: current,
      onFileAccepted,
      onBatchEscalate,
    })

    // 1 file -> replace (no auto-escalation)
    dispatchWindowDrag('dragover', { files: [single] })
    expect(screen.getByTestId('workspace-drop-overlay')).toHaveAttribute('data-drop-variant', 'replace')
    dispatchWindowDrag('drop', { files: [single] })
    expect(onFileAccepted).toHaveBeenCalledWith(single)
    expect(onBatchEscalate).not.toHaveBeenCalled()

    // 2 files -> start batch
    dispatchWindowDrag('dragover', { files: [multiA, multiB] })
    const batchOverlay = screen.getByTestId('workspace-drop-overlay')
    expect(batchOverlay).toHaveAttribute('data-drop-variant', 'batch-start')
    expect(batchOverlay).toHaveTextContent('Drop 2 files to start a batch')

    dispatchWindowDrag('drop', { files: [multiA, multiB] })
    expect(onBatchEscalate).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('doc-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('doc-2.pdf')).toBeInTheDocument()

    // Active batch queue -> add more files
    const extra = new File(['%PDF-1.4'], 'doc-3.pdf', { type: 'application/pdf', lastModified: 300 })
    dispatchWindowDrag('dragover', { files: [extra] })
    const addOverlay = screen.getByTestId('workspace-drop-overlay')
    expect(addOverlay).toHaveAttribute('data-drop-variant', 'add')
    expect(addOverlay).toHaveTextContent('Drop to add to batch queue')

    dispatchWindowDrag('drop', { files: [extra] })
    expect(await screen.findByText('doc-3.pdf')).toBeInTheDocument()
  })

  it('shows add overlay and appends files in a multi-file workspace without prompting', () => {
    const existing = new File(['%PDF-1.4'], 'one.pdf', { type: 'application/pdf' })
    const added = new File(['%PDF-1.4'], 'two.pdf', { type: 'application/pdf' })
    const onFilesAccepted = vi.fn()

    renderWindowDropShell({
      file: undefined,
      files: [existing],
      onFilesAccepted,
      supportsBatch: false,
      batch: undefined,
      onBatchEscalate: undefined,
      hasUnsavedChanges: true,
    })

    dispatchWindowDrag('dragover', { files: [added] })
    const overlay = screen.getByTestId('workspace-drop-overlay')
    expect(overlay).toHaveAttribute('data-drop-variant', 'add')
    expect(overlay).toHaveTextContent('Drop to add file')

    dispatchWindowDrag('drop', { files: [added] })
    expect(onFilesAccepted).toHaveBeenCalledWith([added])
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('guards dirty editorMode drops with ConfirmDialog before loading the dropped file', () => {
    const mdFile = new File(['# Hello'], 'notes.md', { type: 'text/markdown' })
    const onFileAccepted = vi.fn()

    renderWindowDropShell({
      title: 'Markdown to PDF',
      editorMode: true,
      accept: { 'text/markdown': ['.md', '.markdown'], 'text/plain': ['.txt'] },
      onFileAccepted,
      hasUnsavedChanges: true,
      supportsBatch: false,
      batch: undefined,
      onBatchEscalate: undefined,
    })

    dispatchWindowDrag('dragover', { files: [mdFile] })
    expect(screen.getByTestId('workspace-drop-overlay')).toHaveTextContent('Drop to load file')

    dispatchWindowDrag('drop', { files: [mdFile] })
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onFileAccepted).toHaveBeenCalledWith(mdFile)
  })

  it('reports invalid and oversized dropped files inline via fileNotice without opening ConfirmDialog', () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const invalid = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    const oversized = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversized, 'size', { value: 31 * 1024 * 1024 })
    const onFileAccepted = vi.fn()

    renderWindowDropShell({
      file: current,
      onFileAccepted,
      hasUnsavedChanges: true,
    })

    dispatchWindowDrag('drop', { files: [invalid] })
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(screen.getByText(/notes\.txt/i)).toBeInTheDocument()

    dispatchWindowDrag('drop', { files: [oversized] })
    expect(onFileAccepted).not.toHaveBeenCalled()
    expect(screen.getByText(/huge\.pdf/i)).toBeInTheDocument()
  })

  it('prevents navigation and blocks file mutations when submitting, done, locked, or viewing an open dialog', () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const incoming = new File(['%PDF-1.4'], 'incoming.pdf', { type: 'application/pdf' })
    const onFileAccepted = vi.fn()

    // 1. Submitting state
    const { rerender } = renderWindowDropShell({
      file: current,
      onFileAccepted,
      job: { ...baseJob, isSubmitting: true },
    })
    const overSubmitting = dispatchWindowDrag('dragover', { files: [incoming] })
    expect(overSubmitting.defaultPrevented).toBe(true)
    expect(screen.getByTestId('workspace-drop-overlay')).toHaveAttribute('data-drop-blocked', 'true')
    expect(screen.getByTestId('workspace-drop-overlay')).toHaveTextContent('File drop unavailable right now')
    const dropSubmitting = dispatchWindowDrag('drop', { files: [incoming] })
    expect(dropSubmitting.defaultPrevented).toBe(true)
    expect(onFileAccepted).not.toHaveBeenCalled()

    // 2. Done state
    rerender(
      <ToolShell
        icon={<span aria-hidden="true">PDF</span>}
        title="Compress PDF"
        subtitle="Reduce file size"
        file={current}
        onFileAccepted={onFileAccepted}
        onReset={vi.fn()}
        job={{ ...baseJob, isDone: true, downloadUrl: 'blob:done', fileName: 'out.pdf' }}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing…"
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download"
        errorTitle="Failed"
      />,
    )
    const dropDone = dispatchWindowDrag('drop', { files: [incoming] })
    expect(dropDone.defaultPrevented).toBe(true)
    expect(onFileAccepted).not.toHaveBeenCalled()

    // 3. Open native <dialog>
    rerender(
      <ToolShell
        icon={<span aria-hidden="true">PDF</span>}
        title="Compress PDF"
        subtitle="Reduce file size"
        file={current}
        onFileAccepted={onFileAccepted}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        busyMessage="Compressing…"
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download"
        errorTitle="Failed"
      />,
    )
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      const overDialog = dispatchWindowDrag('dragover', { files: [incoming] })
      expect(overDialog.defaultPrevented).toBe(true)
      expect(screen.getByTestId('workspace-drop-overlay')).toHaveAttribute('data-drop-blocked', 'true')
      const dropDialog = dispatchWindowDrag('drop', { files: [incoming] })
      expect(dropDialog.defaultPrevented).toBe(true)
      expect(onFileAccepted).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
  })

  it('ignores non-file internal DOM drags and yields to child drop zones that already called preventDefault', () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const incoming = new File(['%PDF-1.4'], 'incoming.pdf', { type: 'application/pdf' })
    const onFileAccepted = vi.fn()

    renderWindowDropShell({
      file: current,
      onFileAccepted,
    })

    // Internal reorder drag (text/plain only, no Files)
    const internalOver = dispatchWindowDrag('dragover', { types: ['text/plain'] })
    expect(internalOver.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()

    const internalDrop = dispatchWindowDrag('drop', { types: ['text/plain'] })
    expect(internalDrop.defaultPrevented).toBe(false)
    expect(onFileAccepted).not.toHaveBeenCalled()

    // Child drop zone already handled dragover + drop (prePreventDefault)
    dispatchWindowDrag('dragover', { files: [incoming] })
    expect(screen.getByTestId('workspace-drop-overlay')).toBeInTheDocument()

    dispatchWindowDrag('dragover', { files: [incoming], prePreventDefault: true })
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()

    dispatchWindowDrag('drop', { files: [incoming], prePreventDefault: true })
    expect(onFileAccepted).not.toHaveBeenCalled()
  })

  it('resets drag overlay cleanly on window dragleave, dragend, and Escape without triggering escapeClears', () => {
    const current = new File(['%PDF-1.4'], 'current.pdf', { type: 'application/pdf' })
    const incoming = new File(['%PDF-1.4'], 'incoming.pdf', { type: 'application/pdf' })
    const onReset = vi.fn()

    renderWindowDropShell({
      file: current,
      onReset,
      escapeClears: true,
    })

    // Leaving window clears overlay; moving between internal nodes keeps it open
    dispatchWindowDrag('dragenter', { files: [incoming] })
    expect(screen.getByTestId('workspace-drop-overlay')).toBeInTheDocument()
    dispatchWindowDrag('dragleave', {
      relatedTarget: document.body,
      clientX: 120,
      clientY: 120,
    })
    expect(screen.getByTestId('workspace-drop-overlay')).toBeInTheDocument()
    dispatchWindowDrag('dragleave', { relatedTarget: null, clientX: 0, clientY: 0 })
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()

    // dragend clears overlay
    dispatchWindowDrag('dragover', { files: [incoming] })
    expect(screen.getByTestId('workspace-drop-overlay')).toBeInTheDocument()
    dispatchWindowDrag('dragend')
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()

    // Escape clears overlay without resetting the active workspace
    dispatchWindowDrag('dragover', { files: [incoming] })
    expect(screen.getByTestId('workspace-drop-overlay')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('workspace-drop-overlay')).toBeNull()
    expect(onReset).not.toHaveBeenCalled()
  })
})

describe('ToolShell batch keyboard shortcuts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    URL.createObjectURL = vi.fn(() => 'blob:batch-zip')
    URL.revokeObjectURL = vi.fn()
  })

  it('starts queued or cancelled batch files on Enter and respects submitDisabled, running, interactive, editable, and dialog guards', async () => {
    let resolveFirst!: (value: Response) => void
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            resolveFirst = resolve
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          }),
      )
      .mockImplementation(async () => pdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = renderShell({
      submitDisabled: true,
      settings: (
        <div>
          <label htmlFor="shortcut-input">Option</label>
          <input id="shortcut-input" type="text" />
        </div>
      ),
    })

    dropFiles(makeFiles(2))
    await screen.findByTestId('batch-queue')

    // Ignored when submitDisabled is true
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()

    // Re-render with submitDisabled=false
    rerender(
      <ToolShell
        icon={<span />}
        title="Compress PDF"
        subtitle="Reduce size"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Compress PDF"
        submitDisabled={false}
        busyMessage="Compressing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
        supportsBatch
        batch={defaultBatchConfig}
        onBatchEscalate={vi.fn()}
        settings={
          <div>
            <label htmlFor="shortcut-input">Option</label>
            <input id="shortcut-input" type="text" />
          </div>
        }
      />,
    )

    // Ignored when focus is inside an editable input or button
    const optionInput = screen.getByLabelText('Option')
    fireEvent.keyDown(optionInput, { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()

    const clearBtn = screen.getByRole('button', { name: 'Clear all' })
    fireEvent.keyDown(clearBtn, { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()

    // Ignored while a modal <dialog open> is present
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(window, { key: 'Enter' })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }

    // Pressing Enter outside inputs/buttons starts the batch
    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    // Pressing Enter while running does not trigger another start
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Cancel while first is still running, then press Enter to resume cancelled files
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await screen.findByRole('button', { name: /Resume 1 file/ })

    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    void resolveFirst
  })

  it('downloads the batch ZIP with the edited filename on Ctrl+S / Cmd+S only when files are done and focus is not editable/interactive/in a dialog', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createdLinks: HTMLAnchorElement[] = []
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(
      (tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options)
        if (tagName.toLowerCase() === 'a') createdLinks.push(el as HTMLAnchorElement)
        return el
      },
    )
    vi.stubGlobal('fetch', vi.fn(async () => pdfResponse()))

    renderShell()
    dropFiles(makeFiles(2))
    await screen.findByTestId('batch-queue')

    // Before any file finishes, Ctrl+S suppresses the browser save dialog but does nothing else
    const beforeAllowed = fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    expect(beforeAllowed).toBe(false)
    expect(clickSpy).not.toHaveBeenCalled()

    // Run the batch to completion via Enter
    fireEvent.keyDown(window, { key: 'Enter' })
    await screen.findByRole('button', { name: 'Download All (.zip)' })

    // Edit the ZIP filename stem
    const zipInput = screen.getByRole('textbox', { name: 'ZIP filename' })
    fireEvent.change(zipInput, { target: { value: 'q4-board-bundle' } })

    // Ctrl+S while focused in the ZIP filename input is ignored (still suppresses browser save)
    expect(fireEvent.keyDown(zipInput, { key: 's', ctrlKey: true })).toBe(false)
    expect(clickSpy).not.toHaveBeenCalled()

    // Ctrl+S while focused on a button is ignored (still suppresses browser save)
    const clearBtn = screen.getByRole('button', { name: 'Clear all' })
    expect(fireEvent.keyDown(clearBtn, { key: 's', ctrlKey: true })).toBe(false)
    expect(clickSpy).not.toHaveBeenCalled()

    // Ctrl+S while a <dialog open> is present is ignored by the shell and left to the dialog
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      expect(fireEvent.keyDown(window, { key: 's', ctrlKey: true })).toBe(true)
      expect(clickSpy).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }

    // Cmd+S on window triggers ZIP download with the edited filename
    const cmdAllowed = fireEvent.keyDown(window, { key: 's', metaKey: true })
    expect(cmdAllowed).toBe(false)
    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1))
    expect(createdLinks.at(-1)?.download).toBe('q4-board-bundle.zip')

    vi.restoreAllMocks()
  })
})
