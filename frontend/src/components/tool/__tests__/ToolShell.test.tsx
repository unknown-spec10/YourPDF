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
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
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
        endpoint: '/api/compress',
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
