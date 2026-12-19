import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/docx-to-pdf',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: ({ caption, unavailableText }: { caption?: string; unavailableText?: string }) => (
    <div data-testid="docx-preview" data-unavailable={unavailableText}>
      {caption}
    </div>
  ),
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
        Close modal
      </button>
    </div>
  ),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import DocxToPdfPage from '../docx-to-pdf/page'
import PptxToPdfPage from '../pptx-to-pdf/page'
import XlsxToPdfPage from '../xlsx-to-pdf/page'
import OfficeToPdfPage from '@/components/tool/OfficeToPdfPage'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function pdfResponse(filename: string) {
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
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('OfficeToPdfPage routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/docx-to-pdf'
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:office-pdf')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders Word page copy, DocxPreview, submits to docx-to-pdf, toggles PdfPreviewModal, and resets cleanly', async () => {
    mocks.submitJob.mockResolvedValue(pdfResponse('converted_report.pdf'))
    const file = new File(['docx-bytes'], 'report.docx', { type: DOCX_MIME })

    render(<DocxToPdfPage />)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    dropFiles([file])

    expect(await screen.findByText('Selected document')).toBeInTheDocument()
    expect(screen.getAllByText('report.docx').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/Word document/)).toBeInTheDocument()
    expect(
      screen.getByText(
        'No options to tune. Convert the document as-is into a high-quality PDF.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByTestId('docx-preview')).toHaveTextContent(
      'Live preview rendered from the document text. Formatting may differ slightly from the converted PDF.',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Convert to PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/docx-to-pdf')
    expect((form as FormData).get('file')).toBe(file)

    expect(
      await screen.findByText('Your PDF file is ready. Click the button below to download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download PDF')).toBeInTheDocument()

    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /preview/i }))
    const modal = await screen.findByTestId('pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'true')
    expect(modal).toHaveAttribute('data-url', 'blob:office-pdf')
    expect(modal).toHaveAttribute('data-filename', 'converted_report.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }))
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    // Re-open modal before resetting to verify reset closes modal and clears job/file
    fireEvent.click(screen.getByRole('button', { name: /preview/i }))
    expect(await screen.findByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('renders PowerPoint page copy, fallback preview caption, submits to pptx-to-pdf, toggles modal, and resets cleanly', async () => {
    mocks.pathname = '/pptx-to-pdf'
    mocks.submitJob.mockResolvedValue(pdfResponse('converted_deck.pdf'))
    const file = new File(['pptx-bytes'], 'deck.pptx', { type: PPTX_MIME })

    render(<PptxToPdfPage />)
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    dropFiles([file])

    expect(await screen.findByText('Selected presentation')).toBeInTheDocument()
    expect(screen.getAllByText('deck.pptx').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/Presentation/)).toBeInTheDocument()
    expect(
      screen.getByText('No options to tune. Convert the deck as-is into a high-quality PDF.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Slide decks cannot be previewed in the browser. Verify the name and size above, then convert.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('docx-preview')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/pptx-to-pdf')
    expect((form as FormData).get('file')).toBe(file)

    expect(
      await screen.findByText('Your presentation PDF is ready. Click the button below to download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download PDF')).toBeInTheDocument()

    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /preview/i }))
    const modal = await screen.findByTestId('pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'true')
    expect(modal).toHaveAttribute('data-filename', 'converted_deck.pdf')

    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('activates batch mode when multiple files are dropped on Word and PowerPoint routes', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      const stem = file.name.replace(/\.[^.]+$/, '')
      return pdfResponse(`converted_${stem}.pdf`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { unmount } = render(<DocxToPdfPage />)
    dropFiles([
      new File(['a'], 'memo.docx', { type: DOCX_MIME }),
      new File(['b'], 'notes.docx', { type: DOCX_MIME }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('converted_memo')
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/docx-to-pdf')
    }
    unmount()

    fetchMock.mockClear()
    mocks.pathname = '/pptx-to-pdf'
    render(<PptxToPdfPage />)
    dropFiles([
      new File(['a'], 'slides.pptx', { type: PPTX_MIME }),
      new File(['b'], 'pitch.pptx', { type: PPTX_MIME }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('converted_slides')
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/office/pptx-to-pdf')
    }
  })

  it('does not activate batch mode when supportsBatch is not enabled', async () => {
    render(
      <OfficeToPdfPage
        endpoint="/api/v1/office/pptx-to-pdf"
        mimeType={PPTX_MIME}
        extension=".pptx"
        icon={<span>icon</span>}
        title="Single-file PPT"
        subtitle="Subtitle"
        dropzoneText="Drop presentation here"
        dropzoneHint="Hint"
        busyMessage="Converting..."
        doneBody="Done"
        settingsNote="Settings note"
        previewTitle="Selected presentation"
        fileTypeLabel="Presentation"
      />,
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).not.toHaveAttribute('multiple')

    dropFiles([
      new File(['a'], 'first.pptx', { type: PPTX_MIME }),
      new File(['b'], 'second.pptx', { type: PPTX_MIME }),
    ])
    expect(screen.queryByTestId('batch-queue')).not.toBeInTheDocument()

    dropFiles([new File(['a'], 'first.pptx', { type: PPTX_MIME })])
    expect(await screen.findByText('Selected presentation')).toBeInTheDocument()
    expect(screen.queryByTestId('batch-queue')).not.toBeInTheDocument()
  })

  it('renders Excel layout settings and submits orientation and fit_to_page for single and batch jobs', async () => {
    mocks.pathname = '/xlsx-to-pdf'
    mocks.submitJob.mockResolvedValue(pdfResponse('converted_budget.pdf'))
    const file = new File(['xlsx-bytes'], 'budget.xlsx', { type: XLSX_MIME })

    const { unmount } = render(<XlsxToPdfPage />)
    dropFiles([file])

    expect(await screen.findByText('Selected spreadsheet')).toBeInTheDocument()
    expect(screen.getByText('Layout settings')).toBeInTheDocument()

    const orientationSelect = screen.getByLabelText('Page orientation') as HTMLSelectElement
    const scalingSelect = screen.getByLabelText('Page scaling') as HTMLSelectElement
    expect(orientationSelect.value).toBe('auto')
    expect(scalingSelect.value).toBe('none')

    fireEvent.change(orientationSelect, { target: { value: 'landscape' } })
    fireEvent.change(scalingSelect, { target: { value: 'fit_columns' } })
    fireEvent.click(screen.getByRole('button', { name: 'Convert to PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/xlsx-to-pdf')
    expect((form as FormData).get('file')).toBe(file)
    expect((form as FormData).get('orientation')).toBe('landscape')
    expect((form as FormData).get('fit_to_page')).toBe('fit_columns')
    unmount()

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const formData = init?.body as FormData
      const uploaded = formData.get('file') as File
      const stem = uploaded.name.replace(/\.[^.]+$/, '')
      return pdfResponse(`converted_${stem}.pdf`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<XlsxToPdfPage />)
    dropFiles([
      new File(['a'], 'q1.xlsx', { type: XLSX_MIME }),
      new File(['b'], 'q2.xlsx', { type: XLSX_MIME }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Page orientation'), { target: { value: 'portrait' } })
    fireEvent.change(screen.getByLabelText('Page scaling'), { target: { value: 'fit_sheet' } })
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/office/xlsx-to-pdf')
      const body = init?.body as FormData
      expect(body.get('orientation')).toBe('portrait')
      expect(body.get('fit_to_page')).toBe('fit_sheet')
    }
  })

  it('labels saved worksheet defaults clearly, describes lossless print-setup patching, guards unsaved layout edits, and resets layout settings', async () => {
    mocks.pathname = '/xlsx-to-pdf'
    render(<XlsxToPdfPage />)
    dropFiles([new File(['xlsx'], 'budget.xlsx', { type: XLSX_MIME })])

    const orientationSelect = (await screen.findByLabelText('Page orientation')) as HTMLSelectElement
    const scalingSelect = screen.getByLabelText('Page scaling') as HTMLSelectElement
    expect(orientationSelect.options[0].text).toBe('Keep worksheet setting')
    expect(scalingSelect.options[0].text).toBe('Keep worksheet setting')
    expect(
      screen.getByText(
        /updates only each sheet's print setup while keeping charts, images, styles, themes, and pivot tables unchanged/i,
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/may drop advanced Excel features/i)).not.toBeInTheDocument()

    // Unchanged defaults do not prompt on Remove file
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).not.toBeInTheDocument()

    dropFiles([new File(['xlsx'], 'budget.xlsx', { type: XLSX_MIME })])
    const orientationSelect2 = (await screen.findByLabelText('Page orientation')) as HTMLSelectElement
    const scalingSelect2 = screen.getByLabelText('Page scaling') as HTMLSelectElement
    fireEvent.change(orientationSelect2, { target: { value: 'landscape' } })
    fireEvent.change(scalingSelect2, { target: { value: 'fit_sheet' } })
    expect(orientationSelect2.value).toBe('landscape')
    expect(scalingSelect2.value).toBe('fit_sheet')

    // Modified layout settings trigger dirty-state confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Page orientation')).toHaveValue('landscape')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

    dropFiles([new File(['xlsx'], 'next.xlsx', { type: XLSX_MIME })])
    expect(await screen.findByLabelText('Page orientation')).toHaveValue('auto')
    expect(screen.getByLabelText('Page scaling')).toHaveValue('none')
  })
})
