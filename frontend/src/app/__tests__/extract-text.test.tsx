import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/extract-text',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: vi.fn(),
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import ExtractTextPage from '../extract-text/page'

function jsonResponse(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => data,
    blob: async () => new Blob(),
  }
}

function selectPdf(name = 'quarterly-report.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, {
    dataTransfer: { files: [file], types: ['Files'] },
  })
  return file
}

describe('Extract Text page', () => {
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: vi.fn().mockResolvedValue({
          getViewport: () => ({ width: 200, height: 280 }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        }),
      }),
      destroy: vi.fn(),
    }))
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'Quarterly revenue grew 14% year over year — café.\nTotal revenue reached $48.6M.',
      }),
    )
    URL.createObjectURL = vi.fn(() => 'blob:extracted-test')
    URL.revokeObjectURL = vi.fn()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
  })

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    vi.restoreAllMocks()
  })

  it('omits the output mode toggle, submits export_txt=false, and supports Copy Text and Download .txt', async () => {
    const clickedLinks: Array<{ download: string; href: string }> = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedLinks.push({ download: this.download, href: this.href })
    })

    render(<ExtractTextPage />)
    selectPdf('quarterly-report.pdf')

    const submitBtn = await screen.findByRole('button', { name: 'Extract Text' })
    expect(
      screen.queryByRole('radiogroup', { name: 'Extraction output mode' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('View in Browser')).not.toBeInTheDocument()
    expect(screen.queryByText('Download as TXT')).not.toBeInTheDocument()

    fireEvent.click(submitBtn)

    await screen.findByRole('heading', { name: 'Extracted Content' })
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    const [endpoint, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/extract-text')
    expect(form.get('export_txt')).toBe('false')

    // Copy Text
    fireEvent.click(screen.getByRole('button', { name: 'Copy Text' }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'Quarterly revenue grew 14% year over year — café.\nTotal revenue reached $48.6M.',
    )

    // Download .txt creates a UTF-8 Blob, uses extracted_<stem>.txt, and revokes the URL
    const createUrlMock = URL.createObjectURL as unknown as ReturnType<typeof vi.fn>
    createUrlMock.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Download .txt' }))

    expect(createUrlMock).toHaveBeenCalledTimes(1)
    const blobArg = createUrlMock.mock.calls[0][0] as Blob
    expect(blobArg).toBeInstanceOf(Blob)
    expect(blobArg.type).toBe('text/plain;charset=utf-8')
    expect(await blobArg.text()).toBe(
      'Quarterly revenue grew 14% year over year — café.\nTotal revenue reached $48.6M.',
    )
    expect(clickedLinks).toEqual([
      { download: 'extracted_quarterly-report.txt', href: 'blob:extracted-test' },
    ])
    await waitFor(() => {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:extracted-test')
    })
  })

  it('returns to the workspace with the selected file preserved and search cleared when Adjust settings is clicked', async () => {
    render(<ExtractTextPage />)
    selectPdf('notes.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Extract Text' }))
    await screen.findByRole('heading', { name: 'Extracted Content' })

    const searchInput = screen.getByLabelText('Search within extracted text')
    fireEvent.change(searchInput, { target: { value: 'revenue' } })
    expect(screen.getByText(/2 matches for "revenue"/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))

    // Still in workspace with the same file selected (Extract Text button visible again)
    const resubmitBtn = await screen.findByRole('button', { name: 'Extract Text' })
    expect(screen.getByText('notes.pdf')).toBeInTheDocument()

    // Re-extracting starts with a cleared search query
    fireEvent.click(resubmitBtn)
    await screen.findByRole('heading', { name: 'Extracted Content' })
    expect(screen.getByLabelText('Search within extracted text')).toHaveValue('')
  })

  it('shows No text found with Run OCR first and omits Download .txt when backend returns the no-text sentinel', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
      }),
    )

    render(<ExtractTextPage />)
    const file = selectPdf('scanned-invoice.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Extract Text' }))

    await screen.findByText('No text found')
    expect(screen.queryByRole('button', { name: 'Download .txt' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Run OCR first' }))
    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file)
      expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fextract-text')
    })
  })

  it('disables Run OCR first while stashing and shows a dismissible error on stash failure', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
      }),
    )

    let rejectStash!: (reason?: unknown) => void
    mocks.stashFile.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStash = reject
        }),
    )

    render(<ExtractTextPage />)
    selectPdf('scanned-invoice.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Extract Text' }))
    await screen.findByText('No text found')

    fireEvent.click(screen.getByRole('button', { name: 'Run OCR first' }))

    const busyBtn = await screen.findByRole('button', { name: 'Opening OCR PDF...' })
    expect(busyBtn).toBeDisabled()

    rejectStash(new Error('IndexedDB unavailable'))

    const alertText = await screen.findByText(/Could not send this file to OCR PDF/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Run OCR first' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    expect(screen.queryByText(/Could not send this file to OCR PDF/i)).not.toBeInTheDocument()
  })

  it('shows an inline error without stashing when the file exceeds MAX_FILE_SIZE_BYTES', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
      }),
    )

    render(<ExtractTextPage />)
    const file = selectPdf('huge-scan.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Extract Text' }))
    await screen.findByText('No text found')

    Object.defineProperty(file, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.click(screen.getByRole('button', { name: 'Run OCR first' }))

    const alertText = await screen.findByText(/over the 30 MB handoff limit/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
})
