import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/compress',
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

import ToolShell from '../ToolShell'

// Shared defaults for describes that don't set their own: takeFile must
// resolve (mount effect chains .then on it) and stash/clear must not throw.
beforeEach(() => {
  mocks.pathname = '/compress'
  mocks.takeFile.mockResolvedValue(null)
  mocks.stashFile.mockResolvedValue(undefined)
  mocks.clearHandoff.mockResolvedValue(undefined)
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

function renderShell(overrides: Partial<Parameters<typeof ToolShell>[0]> = {}) {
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
      supportsBatch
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
      {...overrides}
    />,
  )
}

describe('ToolShell batch mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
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
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('renders the optional before/after panel above the actions', () => {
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

    expect(screen.getByTestId('compare-panel')).toBeInTheDocument()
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
    mocks.takeFile.mockResolvedValue(null)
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
      expect(screen.getByText(/Click Compress PDF on the left to continue without preview/i)).toBeInTheDocument()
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
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
  })

  it('shows Unlock this PDF on single-file ENCRYPTED_PDF errors, stashes the file, and navigates with returnTo', async () => {
    const lockedFile = new File(['%PDF-1.4'], 'Q4-Financial-Report.pdf', {
      type: 'application/pdf',
    })
    renderShell({
      file: lockedFile,
      job: {
        ...baseJob,
        isError: true,
        submitError: 'Unlock this PDF before compressing it.',
        errorCode: 'ENCRYPTED_PDF',
      },
    })

    expect(screen.getByText('Q4-Financial-Report.pdf')).toBeInTheDocument()
    expect(screen.getByText(/Password protected/i)).toBeInTheDocument()
    expect(
      screen.getByText(/opens in Unlock PDF and returns to Compress PDF once unlocked/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Unlock this PDF/i }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile))
    expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompress')
  })

  it('does not show Unlock this PDF when already on /unlock', () => {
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

    expect(screen.queryByRole('button', { name: /Unlock this PDF/i })).toBeNull()
  })

  it('surfaces a fallback message when IndexedDB stash fails', async () => {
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

    fireEvent.click(screen.getByRole('button', { name: /Unlock this PDF/i }))

    expect(await screen.findByText(/Could not send this file to Unlock PDF/i)).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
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
    const unlockButton = await screen.findByRole('button', { name: /Unlock PDF/i })
    // Guard: unlocking navigates away and would discard the completed result, so
    // the handoff stays disabled while a sibling file is done. Removing the
    // completed item (after downloading it) re-enables it.
    expect(unlockButton).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove normal.pdf' }))
    await waitFor(() => expect(unlockButton).not.toBeDisabled())
    fireEvent.click(unlockButton)

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile))
    expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompress')
  })
})
