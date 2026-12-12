import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/compress',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

import ToolShell from '../ToolShell'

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
    expect(screen.getByRole('status')).toHaveTextContent('0 of 2 files complete, 2 cancelled.')
    const resumeBtn = screen.getByRole('button', { name: 'Resume 2 files' })
    expect(resumeBtn).not.toBeDisabled()

    cancelFirstRun = false
    fireEvent.click(resumeBtn)

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Download All (.zip)' })).toBeTruthy()
  })
})

describe('ToolShell result screen', () => {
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

  it('still clears the files with Escape when no dialog is open', () => {
    const onReset = vi.fn()
    renderShell({
      file: new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' }),
      onReset,
    })

    fireEvent.keyDown(window, { key: 'Escape' })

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

      const alert = screen.getByRole('alert')
      expect(alert).toBeInTheDocument()
      expect(screen.getByText('Preview could not render')).toBeInTheDocument()
      expect(screen.getByText(/Click Compress PDF on the left to continue without preview/i)).toBeInTheDocument()
      expect(alert).not.toHaveTextContent('malformed xref')

      const submitBtn = screen.getByRole('button', { name: 'Compress PDF' })
      expect(submitBtn).toBeEnabled()
      fireEvent.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(1)

      shouldCrash = false
      fireEvent.click(screen.getByRole('button', { name: /retry preview/i }))
      expect(screen.getByTestId('recovered-pdf-canvas')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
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

      expect(screen.queryByRole('alert')).toBeNull()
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

