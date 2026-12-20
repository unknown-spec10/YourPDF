import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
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
  clearHandoff: vi.fn(),
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
import ExtractTextPage from '../extract-text/page'

function jsonResponse(data: unknown, extraHeaders: Record<string, string> = {}) {
  const headerMap = new Map<string, string>([['content-type', 'application/json']])
  for (const [k, v] of Object.entries(extraHeaders)) {
    headerMap.set(k.toLowerCase(), v)
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => data,
    blob: async () => new Blob(),
  }
}

function mockLanguagesFetch() {
  const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/v1/ocr/languages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          languages: [
            { code: 'eng', label: 'English' },
            { code: 'deu', label: 'German' },
            { code: 'fra', label: 'French' },
          ],
          max_languages: 3,
        }),
      }
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function selectPdf(name = 'quarterly-report.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, {
    dataTransfer: { files: [file], types: ['Files'] },
  })
  return file
}

async function waitForSubmitEnabled() {
  const submitBtn = await screen.findByRole('button', { name: 'Extract Text' })
  await waitFor(() => expect(submitBtn).not.toBeDisabled())
  return submitBtn
}

describe('Extract Text page', () => {
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL

  beforeEach(() => {
    vi.clearAllMocks()
    resetOcrLanguagesCache()
    mockLanguagesFetch()
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 10,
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
        ocr_applied: false,
        notice: null,
        notice_code: null,
        pages_extracted: 10,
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
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('omits the output mode toggle, submits export_txt=false with default OCR options, and supports Copy Text and Download .txt', async () => {
    const clickedLinks: Array<{ download: string; href: string }> = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedLinks.push({ download: this.download, href: this.href })
    })

    render(<ExtractTextPage />)
    selectPdf('quarterly-report.pdf')

    const submitBtn = await waitForSubmitEnabled()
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
    expect(form.get('pages')).toBe('all')
    expect(form.get('ocr_mode')).toBe('auto')
    expect(form.get('language')).toBe('eng')
    expect(form.get('preprocess')).toBe('true')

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

  it('submits page range, multi-language selection, and renders inline OCR notice banner above extracted text card', async () => {
    const noticeText = 'This PDF had no text layer, so we ran OCR automatically before extracting text.'
    mocks.submitJob.mockResolvedValue(
      jsonResponse(
        {
          text: '--- Page 3 ---\nVertragstext',
          ocr_applied: true,
          notice: noticeText,
          notice_code: 'OCR_APPLIED',
          pages_extracted: 4,
        },
        {
          'x-ocr-applied': '1',
          'x-job-notice': noticeText,
          'x-job-code': 'OCR_APPLIED',
        },
      ),
    )

    render(<ExtractTextPage />)
    selectPdf('quarterly-scan.pdf')
    await waitForSubmitEnabled()
    await screen.findByText('3 languages installed on server')

    fireEvent.change(screen.getByLabelText(/Page range/i), { target: { value: '3-6' } })
    expect(
      screen.getByText(
        'Pages 3-6 will be extracted. Text opens inline for search, copy, and direct .txt download.',
      ),
    ).toBeInTheDocument()

    const search = screen.getByLabelText('Document language')
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(await waitForSubmitEnabled())

    await screen.findByRole('heading', { name: 'Extracted Content' })
    const [, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(form.get('pages')).toBe('3-6')
    expect(form.get('ocr_mode')).toBe('auto')
    expect(form.get('language')).toBe('eng+deu')
    expect(form.get('preprocess')).toBe('true')

    // Notice banner appears once (above the extracted text card, not duplicated below by ToolShell).
    expect(screen.getAllByText(noticeText)).toHaveLength(1)
  })

  it('returns to the workspace with the selected file preserved and search cleared when Adjust settings is clicked', async () => {
    render(<ExtractTextPage />)
    selectPdf('notes.pdf')

    fireEvent.click(await waitForSubmitEnabled())
    await screen.findByRole('heading', { name: 'Extracted Content' })

    const searchInput = screen.getByLabelText('Search within extracted text')
    fireEvent.change(searchInput, { target: { value: 'revenue' } })
    expect(screen.getByText(/2 matches for "revenue"/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))

    // Still in workspace with the same file selected (Extract Text button visible again)
    const resubmitBtn = await waitForSubmitEnabled()
    expect(screen.getByText('notes.pdf')).toBeInTheDocument()

    // Re-extracting starts with a cleared search query
    fireEvent.click(resubmitBtn)
    await screen.findByRole('heading', { name: 'Extracted Content' })
    expect(screen.getByLabelText('Search within extracted text')).toHaveValue('')
  })

  it('offers one-click Retry with Auto OCR and Run OCR first on empty result when ocrMode is off', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(
        jsonResponse({
          text: 'No text could be extracted from this document.',
          ocr_applied: false,
          notice: null,
          notice_code: null,
          pages_extracted: 10,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            text: '--- Page 1 ---\nRecovered scanned text',
            ocr_applied: true,
            notice: 'This PDF had no text layer, so we ran OCR automatically before extracting text.',
            notice_code: 'OCR_APPLIED',
            pages_extracted: 10,
          },
          {
            'x-ocr-applied': '1',
            'x-job-notice':
              'This PDF had no text layer, so we ran OCR automatically before extracting text.',
            'x-job-code': 'OCR_APPLIED',
          },
        ),
      )

    render(<ExtractTextPage />)
    selectPdf('scanned-invoice.pdf')
    await waitForSubmitEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
    fireEvent.click(await waitForSubmitEnabled())

    await screen.findByText('No text found')
    expect(screen.getByRole('button', { name: 'Run OCR first' })).toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: 'Retry with Auto OCR' })
    fireEvent.click(retryBtn)

    await screen.findByRole('heading', { name: 'Extracted Content' })
    expect(mocks.submitJob).toHaveBeenCalledTimes(2)
    const [, firstForm] = mocks.submitJob.mock.calls[0] as [string, FormData]
    const [, secondForm] = mocks.submitJob.mock.calls[1] as [string, FormData]
    expect(firstForm.get('ocr_mode')).toBe('off')
    expect(secondForm.get('ocr_mode')).toBe('auto')
    expect(secondForm.get('preprocess')).toBe('true')
  })

  it('shows No text found with Run OCR first and omits Download .txt when backend returns the no-text sentinel', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
      }),
    )

    render(<ExtractTextPage />)
    const file = selectPdf('scanned-invoice.pdf')

    fireEvent.click(await waitForSubmitEnabled())

    await screen.findByText('No text found')
    expect(screen.queryByRole('button', { name: 'Download .txt' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry with Auto OCR' })).not.toBeInTheDocument()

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

    fireEvent.click(await waitForSubmitEnabled())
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

    fireEvent.click(await waitForSubmitEnabled())
    await screen.findByText('No text found')

    Object.defineProperty(file, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.click(screen.getByRole('button', { name: 'Run OCR first' }))

    const alertText = await screen.findByText(/over the 30 MB handoff limit/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('promotes Adjust settings as primary and explains OCR ran when zero text is returned in Auto or Always OCR mode', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
        ocr_applied: true,
      }),
    )

    render(<ExtractTextPage />)
    selectPdf('scanned-form.pdf')
    await waitForSubmitEnabled()

    // Change page range before submitting so we can verify settings are preserved on return
    fireEvent.change(screen.getByLabelText(/Page range/i), { target: { value: '1-5' } })
    fireEvent.click(await waitForSubmitEnabled())

    await screen.findByText('No text found')
    expect(
      screen.getByText(/OCR ran on this PDF but found no readable text/i),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Try OCR to make it searchable/i)).not.toBeInTheDocument()

    const adjustBtn = screen.getByRole('button', { name: 'Adjust settings' })
    const runOcrBtn = screen.getByRole('button', { name: 'Run OCR first' })
    expect(adjustBtn.className).toContain('bg-accent')
    expect(runOcrBtn.className).not.toContain('bg-accent')
    expect(runOcrBtn.className).toContain('border-border')

    // Clicking Adjust settings returns to the form with the same file and page range intact
    fireEvent.click(adjustBtn)
    await waitForSubmitEnabled()
    expect(screen.getByText('scanned-form.pdf')).toBeInTheDocument()
    expect(screen.getByLabelText(/Page range/i)).toHaveValue('1-5')

    // Switch to Always OCR and confirm the same OCR-aware empty state
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    fireEvent.click(await waitForSubmitEnabled())
    await screen.findByText('No text found')
    expect(
      screen.getByText(/OCR ran on this PDF but found no readable text/i),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Adjust settings' }).className).toContain('bg-accent')
    expect(screen.getByRole('button', { name: 'Run OCR first' }).className).not.toContain(
      'bg-accent',
    )
  })

  it('keeps Retry with Auto OCR as primary and includes secondary Adjust settings when ocrMode is off', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
      }),
    )

    render(<ExtractTextPage />)
    selectPdf('no-ocr-scan.pdf')
    await waitForSubmitEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
    fireEvent.click(await waitForSubmitEnabled())

    await screen.findByText('No text found')
    const retryBtn = screen.getByRole('button', { name: 'Retry with Auto OCR' })
    const adjustBtn = screen.getByRole('button', { name: 'Adjust settings' })
    const runOcrBtn = screen.getByRole('button', { name: 'Run OCR first' })

    expect(retryBtn.className).toContain('bg-accent')
    expect(adjustBtn.className).not.toContain('bg-accent')
    expect(runOcrBtn.className).not.toContain('bg-accent')

    fireEvent.click(adjustBtn)
    await waitForSubmitEnabled()
    expect(screen.getByText('no-ocr-scan.pdf')).toBeInTheDocument()
  })

  it('enforces the 100-page render limit in Always OCR mode and restores 300 pages in Auto/No OCR', async () => {
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 150,
        getPage: vi.fn().mockResolvedValue({
          getViewport: () => ({ width: 200, height: 280 }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        }),
      }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:extract-150-pages')

    render(<ExtractTextPage />)
    selectPdf('long-book.pdf')

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(await screen.findByText('150 pages')).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: 'Extract Text' })

    // Default Auto OCR allows up to 300 pages
    expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()

    // Switching to Always OCR enforces 100-page cap immediately
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(
      screen.getByText(/Always OCR mode is limited to 100 pages per job\./),
    ).toBeInTheDocument()
    expect(
      screen.getByText('This PDF has 150 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(submitBtn).toBeDisabled()

    // Explicit 101-page range is also rejected in Always OCR
    fireEvent.change(pagesInput, { target: { value: '1-101' } })
    expect(
      screen.getByText('Selected 101 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Narrowing to 100 pages clears the error and enables submit
    fireEvent.change(pagesInput, { target: { value: '1-100' } })
    expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()

    // Switching back to Auto restores 300-page limit
    fireEvent.change(pagesInput, { target: { value: '1-101' } })
    expect(submitBtn).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Auto' }))
    expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()
  })

  it('does not claim OCR ran when Auto OCR skipped it on an empty extraction result', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        text: 'No text could be extracted from this document.',
        ocr_applied: false,
      }),
    )
    render(<ExtractTextPage />)
    selectPdf('blank.pdf')

    fireEvent.click(await waitForSubmitEnabled())
    await screen.findByText('No text found')
    expect(screen.getByText(/No readable text was found in this PDF/i)).toBeInTheDocument()
    expect(screen.queryByText(/OCR ran on this PDF/i)).not.toBeInTheDocument()
  })

  it('rejects an explicit over-limit page range in batch mode without a client page count', async () => {
    render(<ExtractTextPage />)
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [
          new File(['%PDF-1.4 a'], 'batch-a.pdf', { type: 'application/pdf' }),
          new File(['%PDF-1.4 b'], 'batch-b.pdf', { type: 'application/pdf' }),
        ],
        types: ['Files'],
      },
    })
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Always OCR' }))
    const pagesInput = await screen.findByLabelText(/Page range/i)
    fireEvent.change(pagesInput, { target: { value: '1-101' } })

    expect(
      await screen.findByText('Selected 101 pages. Pick a range of 100 or fewer.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Process 2 files/i })).toBeDisabled()
  })
})
