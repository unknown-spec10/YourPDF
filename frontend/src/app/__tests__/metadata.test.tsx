import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/metadata',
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
      data-testid="mock-pdf-preview-modal"
      data-open={String(isOpen)}
      data-url={pdfUrl}
      data-filename={fileName ?? ''}
    >
      {isOpen ? (
        <>
          <span>{fileName}</span>
          <button type="button" onClick={onClose}>
            Close modal
          </button>
        </>
      ) : null}
    </div>
  ),
}))

import MetadataPage from '../metadata/page'

const MOCK_INSPECT_PAYLOAD = {
  num_pages: 12,
  pdf_version: 'PDF 1.7',
  title: 'Q3 2026 Board Financial Review',
  author: 'J. Vance',
  subject: 'Quarterly Performance',
  keywords: 'draft, q3, internal',
  creator: 'Microsoft Word for Mac',
  producer: 'macOS Quartz PDFContext',
  creation_date: 'D:20261012091422Z',
  mod_date: 'D:20261014164005Z',
  custom: {
    Department: 'Corporate Finance',
    DocumentID: 'FIN-2026-089',
  },
  has_xmp: true,
  javascript: 1,
  embedded_files: 2,
  thumbnails: 12,
  has_signatures: false,
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => body,
    blob: async () => new Blob(),
  }
}

function pdfResponse(filename: string, notice?: string) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        if (lower === 'x-job-notice') return notice ?? null
        if (lower === 'x-job-code') return notice ? 'SIGNATURES_INVALIDATED' : null
        return null
      },
    },
    blob: async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

function uploadPdf(name = 'Q3_Board_Report.pdf') {
  const file = new File(['%PDF-1.7'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('Edit Metadata page', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.push.mockReset()
    URL.createObjectURL = vi.fn(() => 'blob:mock-metadata')
    URL.revokeObjectURL = vi.fn()
  })

  it('inspects uploaded PDF, displays audit summary and editable fields, and submits edited metadata', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_PAYLOAD))
      .mockResolvedValueOnce(pdfResponse('metadata_Q3_Board_Report.pdf'))

    render(<MetadataPage />)
    uploadPdf()

    const authorInput = await screen.findByLabelText('Author')
    expect(authorInput).toHaveValue('J. Vance')
    expect(screen.getByText('2 detected')).toBeInTheDocument()
    expect(screen.getByText('1 detected')).toBeInTheDocument()
    expect(screen.getByText('12 detected')).toBeInTheDocument()

    // Edit author and add a custom field
    fireEvent.change(authorInput, { target: { value: 'Alex Rivera' } })
    fireEvent.click(screen.getByRole('button', { name: /Add field/i }))

    const newKeyInput = screen.getByLabelText('Custom metadata key 3')
    const newValueInput = screen.getByLabelText('Custom metadata value 3')
    fireEvent.change(newKeyInput, { target: { value: 'TrackingCode' } })
    fireEvent.change(newValueInput, { target: { value: 'BOARD-42' } })

    // Pending changes table reflects the live diff
    expect(screen.getByText('Alex Rivera')).toBeInTheDocument()
    expect(screen.getByText('TrackingCode')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata changes' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(2))
    const [applyEndpoint, applyForm] = mocks.submitJob.mock.calls[1]
    expect(applyEndpoint).toBe('/api/v1/metadata/apply')
    expect(applyForm.get('mode')).toBe('edit')
    expect(JSON.parse(applyForm.get('standard_fields') as string).author).toBe('Alex Rivera')
    expect(JSON.parse(applyForm.get('custom_fields') as string)).toEqual({
      Department: 'Corporate Finance',
      DocumentID: 'FIN-2026-089',
      TrackingCode: 'BOARD-42',
    })

    expect(await screen.findByText('Metadata Updated!')).toBeInTheDocument()

    const filenameInput = screen.getByLabelText('Output filename')
    fireEvent.change(filenameInput, { target: { value: 'custom_metadata_report' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('mock-pdf-preview-modal')).toHaveTextContent(
      'custom_metadata_report.pdf',
    )
  })

  it('switches to Scrub all mode and submits scrub request', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(jsonResponse({ ...MOCK_INSPECT_PAYLOAD, has_signatures: true }))
      .mockResolvedValueOnce(
        pdfResponse(
          'scrubbed_Q3_Board_Report.pdf',
          'This PDF was digitally signed. Rewriting it invalidated the signature.',
        ),
      )

    render(<MetadataPage />)
    uploadPdf()

    await screen.findByLabelText('Author')
    expect(screen.getByText(/This PDF carries a digital signature/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scrub all' }))
    expect(screen.getByText('Permanent scrub')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scrub metadata' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(2))
    const [applyEndpoint, applyForm] = mocks.submitJob.mock.calls[1]
    expect(applyEndpoint).toBe('/api/v1/metadata/apply')
    expect(applyForm.get('mode')).toBe('scrub')

    expect(await screen.findByText('Metadata Scrubbed!')).toBeInTheDocument()
  })

  it('surfaces ENCRYPTED_PDF error so ToolShell offers inline PDF unlock', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse(
        {
          detail: 'This PDF is password-protected. Unlock it first.',
          code: 'ENCRYPTED_PDF',
        },
        422,
      ),
    )

    render(<MetadataPage />)
    uploadPdf('locked.pdf')

    expect(await screen.findByText('Could Not Inspect PDF')).toBeInTheDocument()
    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Unlock & continue/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Open Unlock PDF/i })).toBeInTheDocument()
  })

  it('closes the preview modal on close, Adjust settings, and Start over; scrub updates the filename', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_PAYLOAD))
      .mockResolvedValueOnce(pdfResponse('metadata_Q3_Board_Report.pdf'))
      .mockResolvedValueOnce(pdfResponse('scrubbed_Q3_Board_Report.pdf'))

    render(<MetadataPage />)
    uploadPdf()

    await screen.findByLabelText('Author')
    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata changes' }))

    expect(await screen.findByText('Metadata Updated!')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    const modal = await screen.findByTestId('mock-pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'true')
    expect(modal).toHaveAttribute('data-url', 'blob:mock-metadata')
    expect(modal).toHaveAttribute('data-filename', 'metadata_Q3_Board_Report.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }))
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    // Re-open, then Adjust settings closes the modal and unmounts the done view.
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scrub all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scrub metadata' }))

    expect(await screen.findByText('Metadata Scrubbed!')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    const scrubbedModal = await screen.findByTestId('mock-pdf-preview-modal')
    expect(scrubbedModal).toHaveAttribute('data-open', 'true')
    expect(scrubbedModal).toHaveAttribute('data-filename', 'scrubbed_Q3_Board_Report.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('uses native datetime-local inputs, formats edited dates to UTC D: strings, and uses viewport-neutral pending copy', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_PAYLOAD))
      .mockResolvedValueOnce(pdfResponse('metadata_Q3_Board_Report.pdf'))

    render(<MetadataPage />)
    uploadPdf()

    const createdInput = (await screen.findByLabelText('Creation date')) as HTMLInputElement
    const modifiedInput = screen.getByLabelText('Modification date') as HTMLInputElement
    expect(createdInput.type).toBe('datetime-local')
    expect(modifiedInput.type).toBe('datetime-local')
    expect(createdInput.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    expect(screen.getByText(/Update any field in the settings panel/i)).toBeInTheDocument()

    fireEvent.change(createdInput, { target: { value: '2026-11-01T10:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata changes' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(2))
    const [, applyForm] = mocks.submitJob.mock.calls[1]
    const submitted = JSON.parse(applyForm.get('standard_fields') as string)
    expect(submitted.creation_date).toMatch(/^D:\d{14}Z$/)
  })

  it('shows a readable fallback note for unparseable legacy dates and omits them when unedited', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(
        jsonResponse({
          ...MOCK_INSPECT_PAYLOAD,
          creation_date: 'October 2020 (legacy)',
        }),
      )
      .mockResolvedValueOnce(pdfResponse('metadata_legacy.pdf'))

    render(<MetadataPage />)
    uploadPdf('legacy.pdf')

    const authorInput = await screen.findByLabelText('Author')
    expect(screen.getByText(/Legacy date in file:/i)).toBeInTheDocument()
    expect(screen.getByText('October 2020 (legacy)')).toBeInTheDocument()

    fireEvent.change(authorInput, { target: { value: 'Sam Lee' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata changes' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(2))
    const [, applyForm] = mocks.submitJob.mock.calls[1]
    const submitted = JSON.parse(applyForm.get('standard_fields') as string)
    expect(submitted.author).toBe('Sam Lee')
    expect('creation_date' in submitted).toBe(false)
  })

  it('retries failed PDF inspection via Try again and hydrates metadata fields on recovery', async () => {
    let inspectAttempts = 0
    mocks.submitJob.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/v1/metadata/inspect') {
        inspectAttempts += 1
        if (inspectAttempts === 1) {
          return jsonResponse(
            { detail: 'This PDF could not be read. It may be corrupt or truncated.' },
            400,
          )
        }
        return jsonResponse(MOCK_INSPECT_PAYLOAD)
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    render(<MetadataPage />)
    uploadPdf('corrupt.pdf')

    expect(await screen.findByText('Could Not Inspect PDF')).toBeInTheDocument()
    expect(
      screen.getByText('This PDF could not be read. It may be corrupt or truncated.'),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))

    const authorInput = await screen.findByLabelText('Author')
    expect(authorInput).toHaveValue('J. Vance')
    expect(inspectAttempts).toBe(2)
    expect(screen.getByRole('button', { name: 'Apply metadata changes' })).toBeEnabled()
  })

  it('aborts in-flight PDF inspection on reset and ignores stale response', async () => {
    let capturedSignal: AbortSignal | undefined
    let resolveInspect!: (res: ReturnType<typeof jsonResponse>) => void
    mocks.submitJob.mockImplementation(
      (endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        if (endpoint === '/api/v1/metadata/inspect') {
          capturedSignal = signal
          return new Promise((resolve) => {
            resolveInspect = resolve
          })
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`)
      },
    )

    render(<MetadataPage />)
    uploadPdf('slow.pdf')

    await waitFor(() => {
      expect(screen.getByText(/Inspecting PDF metadata and active content/i)).toBeInTheDocument()
    })
    expect(capturedSignal?.aborted).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true)
    })
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Late resolution from the aborted request should not hydrate the form or show an error
    resolveInspect(jsonResponse(MOCK_INSPECT_PAYLOAD))
    await waitFor(() => {
      expect(screen.queryByLabelText('Author')).not.toBeInTheDocument()
      expect(screen.queryByText('Could Not Inspect PDF')).not.toBeInTheDocument()
    })
  })
})
