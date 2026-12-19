import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pathname: '/xlsx-to-pdf',
  push: vi.fn(),
  submitJob: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mocks.getDocument(...args),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/lib/handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff')>()
  return {
    ...actual,
    takeFiles: vi.fn().mockResolvedValue([]),
    stashFile: (...args: unknown[]) => mocks.stashFile(...args),
    clearHandoff: (...args: unknown[]) => mocks.clearHandoff(...args),
  }
})

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ url }: { url: string | null }) => (
    <div data-testid="pdf-first-page" data-url={url ?? ''} />
  ),
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="pdf-preview-modal" /> : null,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: (...args: unknown[]) => mocks.submitJob(...args),
  }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
import PdfToPptxPage from '../pdf-to-pptx/page'
import PdfToXlsxPage from '../pdf-to-xlsx/page'
import XlsxToPdfPage from '../xlsx-to-pdf/page'

function fileResponse(
  filename: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
) {
  const normalizedExtra = Object.fromEntries(
    Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower in normalizedExtra) return normalizedExtra[lower]
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['result-bytes'], { type: contentType }),
  }
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('Excel to PDF, PDF to Excel, and PDF to PPTX pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetOcrLanguagesCache()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 12, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:converter-output')
    URL.revokeObjectURL = vi.fn()
  })

  it('submits an .xlsx file to /api/v1/office/xlsx-to-pdf on /xlsx-to-pdf', async () => {
    mocks.pathname = '/xlsx-to-pdf'
    mocks.submitJob.mockResolvedValue(fileResponse('converted_budget.pdf', 'application/pdf'))
    render(<XlsxToPdfPage />)

    expect(screen.getByRole('heading', { name: 'Excel to PDF', level: 1 })).toBeInTheDocument()

    const xlsxFile = new File(['xlsx-bytes'], 'budget.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    dropFiles([xlsxFile])

    const submitBtn = await screen.findByRole('button', { name: 'Convert to PDF' })
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/office/xlsx-to-pdf')
    expect((formData.get('file') as File).name).toBe('budget.xlsx')
  })

  it('submits selected sheet_mode to /api/v1/pdf-to-xlsx on /pdf-to-xlsx', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_report.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    )
    render(<PdfToXlsxPage />)

    expect(screen.getByRole('heading', { name: 'PDF to Excel', level: 1 })).toBeInTheDocument()

    const pdfFile = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    const singleSheetBtn = await screen.findByRole('button', { name: /Single combined sheet/i })
    fireEvent.click(singleSheetBtn)
    expect(singleSheetBtn).toHaveAttribute('aria-pressed', 'true')

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/pdf-to-xlsx')
    expect(formData.get('sheet_mode')).toBe('single_sheet')
  })

  it('replaces the download card with a scanned-PDF warning and OCR handoff on SCANNED_NO_TABLES', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    const noticeText =
      'This PDF appears to be scanned and contains no selectable tables. Run OCR PDF first, then convert to Excel.'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_scan.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        {
          'x-job-code': 'SCANNED_NO_TABLES',
          'x-job-notice': noticeText,
        },
      ),
    )
    render(<PdfToXlsxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    expect(await screen.findByRole('heading', { name: 'No Tables Found' })).toBeInTheDocument()
    expect(screen.getByText(noticeText)).toBeInTheDocument()
    expect(screen.queryByText('Conversion Done!')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Download Excel File/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Output filename' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Run OCR PDF/i }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', pdfFile))
    expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fpdf-to-xlsx')
  })

  it('surfaces an inline alert when OCR handoff stashing fails on SCANNED_NO_TABLES', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    mocks.stashFile.mockRejectedValue(new Error('IndexedDB unavailable'))
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_scan.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        {
          'x-job-code': 'SCANNED_NO_TABLES',
          'x-job-notice':
            'This PDF appears to be scanned and contains no selectable tables. Run OCR PDF first, then convert to Excel.',
        },
      ),
    )
    render(<PdfToXlsxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    fireEvent.click(await screen.findByRole('button', { name: /Run OCR PDF/i }))

    expect(
      await screen.findByText(
        'Could not send this file to OCR PDF — open OCR PDF and upload it manually.',
      ),
    ).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('keeps the normal download flow for NO_TABLES_FOUND digital PDFs', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    const noticeText =
      'No structured tables were detected in this PDF; text lines were exported instead.'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_notes.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        {
          'x-job-code': 'NO_TABLES_FOUND',
          'x-job-notice': noticeText,
        },
      ),
    )
    render(<PdfToXlsxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'notes.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    expect(await screen.findByRole('heading', { name: 'Conversion Done!' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Download Excel File/i })).toBeInTheDocument()
    expect(screen.getByText(noticeText)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run OCR PDF/i })).not.toBeInTheDocument()
  })

  it('submits custom page range, updates metadata/caption, and resets pages on /pdf-to-xlsx', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_report.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    )
    render(<PdfToXlsxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(pagesInput).toHaveValue('all')
    expect(await screen.findByText('12 pages')).toBeInTheDocument()

    fireEvent.change(pagesInput, { target: { value: '2-4, 7' } })
    expect(
      screen.getByText(
        'Tables from pages 2-4, 7 will be written into your downloadable Excel workbook.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Pages 2-4, 7 · One sheet per page · Auto OCR · English · Clean scans/),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/pdf-to-xlsx')
    expect(formData.get('pages')).toBe('2-4, 7')
    expect(formData.get('sheet_mode')).toBe('per_page')

    // Resetting clears the file and restores pages back to 'all'.
    fireEvent.click(await screen.findByRole('button', { name: /Start over/i }))
    dropFiles([pdfFile])
    const resetPagesInput = await screen.findByLabelText(/Page range/i)
    expect(resetPagesInput).toHaveValue('all')
  })

  it('validates malformed, open-start, out-of-range, and over-budget page specs inline on /pdf-to-xlsx', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 350, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    render(<PdfToXlsxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'large.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    const submitBtn = screen.getByRole('button', { name: 'Convert to Excel' })

    // 350 pages with "all" exceeds MAX_SOURCE_PAGES (300).
    expect(await screen.findByText(/300 or fewer/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Malformed range.
    fireEvent.change(pagesInput, { target: { value: '1--3' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/Could not parse range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Open-start range is rejected to match backend parse_page_selection.
    fireEvent.change(pagesInput, { target: { value: '-3' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/Could not parse/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Out-of-range page.
    fireEvent.change(pagesInput, { target: { value: '400' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/out of range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Valid range re-enables submit.
    fireEvent.change(pagesInput, { target: { value: '1-5, 10' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/Could not parse|out of range|300 or fewer/i)).toBeNull()
    expect(submitBtn).not.toBeDisabled()
  })

  it('disables submit while the page count is still loading on /pdf-to-xlsx', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    // Distinct object URL so the shared document cache does not reuse a prior test's doc.
    URL.createObjectURL = vi.fn(() => 'blob:slow-loading')
    mocks.getDocument.mockImplementation(() => ({
      promise: new Promise(() => {}),
      destroy: vi.fn(),
    }))
    render(<PdfToXlsxPage />)
    dropFiles([new File(['%PDF-1.4'], 'slow.pdf', { type: 'application/pdf' })])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(pagesInput).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()

    // A syntactically valid range must not enable submit while the count is unknown.
    fireEvent.change(pagesInput, { target: { value: '1-2' } })
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
  })

  it('submits selected slide mode to /api/v1/pdf-to-pptx on /pdf-to-pptx', async () => {
    mocks.pathname = '/pdf-to-pptx'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_deck.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    )
    render(<PdfToPptxPage />)

    expect(screen.getByRole('heading', { name: 'PDF to PPT', level: 1 })).toBeInTheDocument()

    const pdfFile = new File(['%PDF-1.4'], 'deck.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    const imagesBtn = await screen.findByRole('button', { name: /Slide images/i })
    fireEvent.click(imagesBtn)
    expect(imagesBtn).toHaveAttribute('aria-pressed', 'true')

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to PowerPoint' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to PowerPoint' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/pdf-to-pptx')
    expect(formData.get('mode')).toBe('images')
    expect(formData.get('pages')).toBe('all')
    expect(formData.get('ocr_mode')).toBeNull()
  })

  it('restores the default mode when reset is triggered on /pdf-to-pptx', async () => {
    mocks.pathname = '/pdf-to-pptx'
    render(<PdfToPptxPage />)

    const firstFile = new File(['%PDF-1.4'], 'deck-1.pdf', { type: 'application/pdf' })
    dropFiles([firstFile])

    const imagesBtn = await screen.findByRole('button', { name: /Slide images/i })
    fireEvent.click(imagesBtn)
    expect(imagesBtn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

    const secondFile = new File(['%PDF-1.4'], 'deck-2.pdf', { type: 'application/pdf' })
    dropFiles([secondFile])

    const editableBtn = await screen.findByRole('button', { name: /Editable text boxes/i })
    const imagesBtnAfterReset = screen.getByRole('button', { name: /Slide images/i })
    expect(editableBtn).toHaveAttribute('aria-pressed', 'true')
    expect(imagesBtnAfterReset).toHaveAttribute('aria-pressed', 'false')
  })

  it('restores the default sheet mode when reset is triggered on /pdf-to-xlsx', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    render(<PdfToXlsxPage />)

    const firstFile = new File(['%PDF-1.4'], 'report-1.pdf', { type: 'application/pdf' })
    dropFiles([firstFile])

    const singleSheetBtn = await screen.findByRole('button', {
      name: /Single combined sheet/i,
    })
    fireEvent.click(singleSheetBtn)
    expect(singleSheetBtn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

    const secondFile = new File(['%PDF-1.4'], 'report-2.pdf', { type: 'application/pdf' })
    dropFiles([secondFile])

    const perPageBtn = await screen.findByRole('button', { name: /One sheet per page/i })
    expect(perPageBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Single combined sheet/i })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('sends the active mode key in batch FormData on /pdf-to-pptx and /pdf-to-xlsx', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/ocr/languages')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            languages: [{ code: 'eng', label: 'English' }],
            max_languages: 3,
          }),
        } as unknown as Response
      }
      if (url.endsWith('/api/v1/pdf-to-pptx')) {
        return fileResponse(
          'converted_deck.pptx',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        ) as unknown as Response
      }
      return fileResponse(
        'converted_report.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ) as unknown as Response
    })

    try {
      mocks.pathname = '/pdf-to-pptx'
      const { unmount } = render(<PdfToPptxPage />)

      dropFiles([
        new File(['%PDF-1.4'], 'deck-a.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'deck-b.pdf', { type: 'application/pdf' }),
      ])

      fireEvent.click(await screen.findByRole('button', { name: /Slide images/i }))
      fireEvent.click(screen.getByRole('button', { name: /Process 2 files/i }))

      await waitFor(() => {
        const pptxCalls = fetchSpy.mock.calls.filter(([url]) =>
          String(url).endsWith('/api/v1/pdf-to-pptx'),
        )
        expect(pptxCalls).toHaveLength(2)
      })
      const pptxCalls = fetchSpy.mock.calls.filter(([url]) =>
        String(url).endsWith('/api/v1/pdf-to-pptx'),
      )
      for (const [url, init] of pptxCalls) {
        expect(String(url)).toMatch(/\/api\/v1\/pdf-to-pptx$/)
        expect((init?.body as FormData).get('mode')).toBe('images')
        expect((init?.body as FormData).get('pages')).toBe('all')
      }

      unmount()
      fetchSpy.mockClear()

      mocks.pathname = '/pdf-to-xlsx'
      render(<PdfToXlsxPage />)

      dropFiles([
        new File(['%PDF-1.4'], 'report-a.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'report-b.pdf', { type: 'application/pdf' }),
      ])

      fireEvent.click(await screen.findByRole('button', { name: /Single combined sheet/i }))
      fireEvent.click(screen.getByRole('button', { name: /Process 2 files/i }))

      await waitFor(() => {
        const xlsxCalls = fetchSpy.mock.calls.filter(([url]) =>
          String(url).endsWith('/api/v1/pdf-to-xlsx'),
        )
        expect(xlsxCalls).toHaveLength(2)
      })
      const xlsxCalls = fetchSpy.mock.calls.filter(([url]) =>
        String(url).endsWith('/api/v1/pdf-to-xlsx'),
      )
      for (const [url, init] of xlsxCalls) {
        expect(String(url)).toMatch(/\/api\/v1\/pdf-to-xlsx$/)
        expect((init?.body as FormData).get('sheet_mode')).toBe('single_sheet')
      }
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('submits page range and OCR options in editable mode and disables OCR controls in images mode on /pdf-to-pptx', async () => {
    mocks.pathname = '/pdf-to-pptx'
    mocks.submitJob.mockResolvedValue(
      fileResponse(
        'converted_deck.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    )
    render(<PdfToPptxPage />)

    const pdfFile = new File(['%PDF-1.4'], 'board-deck.pdf', { type: 'application/pdf' })
    dropFiles([pdfFile])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(pagesInput).toHaveValue('all')
    expect(await screen.findByText('12 pages')).toBeInTheDocument()

    // Custom page range updates fileMeta and preview caption.
    fireEvent.change(pagesInput, { target: { value: '1-5' } })
    expect(
      screen.getByText(/Pages 1-5 · Editable text boxes · Auto OCR · English · Clean scans/),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Slides from pages 1-5 will be written into your downloadable PowerPoint file.'),
    ).toBeInTheDocument()

    // Switch to Always OCR disables scan cleanup checkbox.
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).not.toBeChecked()

    // Submit in editable mode sends pages + OCR fields.
    fireEvent.click(screen.getByRole('button', { name: 'Convert to PowerPoint' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/pdf-to-pptx')
    expect(formData.get('pages')).toBe('1-5')
    expect(formData.get('mode')).toBe('editable')
    expect(formData.get('ocr_mode')).toBe('always')
    expect(formData.get('language')).toBe('eng')
    expect(formData.get('preprocess')).toBe('false')

    // Go back to adjust settings and switch to Slide images mode: all OCR controls disabled.
    fireEvent.click(await screen.findByRole('button', { name: /Adjust settings/i }))
    fireEvent.click(screen.getByRole('button', { name: /Slide images/i }))
    expect(screen.getByRole('button', { name: 'Auto' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Always OCR' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'No OCR' })).toBeDisabled()
    expect(screen.getByLabelText('Document language')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    expect(screen.getByRole('note')).toHaveTextContent(
      'OCR settings apply only to Editable text boxes mode.',
    )
  })

  it('enforces 100-page limits in Slide images and Always OCR modes while preserving OCR selections on /pdf-to-pptx', async () => {
    mocks.pathname = '/pdf-to-pptx'
    URL.createObjectURL = vi.fn(() => 'blob:pptx-150-pages')
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 150, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        languages: [
          { code: 'eng', label: 'English' },
          { code: 'deu', label: 'German' },
        ],
        max_languages: 3,
      }),
    } as unknown as Response)

    try {
      render(<PdfToPptxPage />)
      dropFiles([new File(['%PDF-1.4'], 'large-deck.pdf', { type: 'application/pdf' })])

      const pagesInput = await screen.findByLabelText(/Page range/i)
      expect(await screen.findByText('150 pages')).toBeInTheDocument()
      await screen.findByText('2 languages installed on server')
      const submitBtn = screen.getByRole('button', { name: 'Convert to PowerPoint' })

      // Editable + Auto OCR allows 150 pages (up to 300).
      expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
      expect(submitBtn).not.toBeDisabled()
      expect(screen.queryByRole('note')).not.toBeInTheDocument()

      // Customize OCR language and scan cleanup before toggling modes.
      const search = screen.getByLabelText('Document language')
      fireEvent.focus(search)
      fireEvent.change(search, { target: { value: 'ger' } })
      fireEvent.click(await screen.findByRole('option', { name: /German/ }))
      expect(screen.getByRole('button', { name: 'Remove German' })).toBeInTheDocument()
      const cleanupCheckbox = screen.getByLabelText('Clean up scans before OCR')
      fireEvent.click(cleanupCheckbox)
      expect(cleanupCheckbox).not.toBeChecked()

      // Switch to Slide images mode: 100-page limit enforced + inline OCR disabled reason shown.
      fireEvent.click(screen.getByRole('button', { name: /Slide images/i }))
      expect(
        screen.getByText(/Slide images mode is limited to 100 pages per job\./),
      ).toBeInTheDocument()
      expect(
        screen.getByText('This PDF has 150 pages. Pick a range of 100 or fewer.'),
      ).toHaveAttribute('role', 'alert')
      expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
      expect(submitBtn).toBeDisabled()
      expect(screen.getByRole('note')).toHaveTextContent(
        'OCR settings apply only to Editable text boxes mode.',
      )

      // Narrowing to 1-100 enables submit in Slide images mode.
      fireEvent.change(pagesInput, { target: { value: '1-100' } })
      expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
      expect(submitBtn).not.toBeDisabled()

      // Switching back to Editable restores 300-page limit, hides disabled note, and preserves OCR state.
      fireEvent.change(pagesInput, { target: { value: 'all' } })
      expect(submitBtn).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: /Editable text boxes/i }))
      expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
      expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
      expect(screen.queryByRole('note')).not.toBeInTheDocument()
      expect(submitBtn).not.toBeDisabled()
      expect(screen.getByRole('button', { name: 'Remove German' })).toBeInTheDocument()
      expect(screen.getByLabelText('Clean up scans before OCR')).not.toBeChecked()

      // Editable + Always OCR also enforces the 100-page render cap.
      fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
      expect(
        screen.getByText(/Always OCR mode is limited to 100 pages per job\./),
      ).toBeInTheDocument()
      expect(
        screen.getByText('This PDF has 150 pages. Pick a range of 100 or fewer.'),
      ).toHaveAttribute('role', 'alert')
      expect(submitBtn).toBeDisabled()

      // Switching to No OCR restores the 300-page limit and clears the error.
      fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
      expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
      expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
      expect(submitBtn).not.toBeDisabled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('defers fetching /api/v1/ocr/languages on /pdf-to-pptx until a file or batch is active in editable mode', async () => {
    mocks.pathname = '/pdf-to-pptx'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        languages: [
          { code: 'eng', label: 'English' },
          { code: 'fra', label: 'French' },
        ],
        max_languages: 3,
      }),
    } as unknown as Response)

    try {
      const { unmount } = render(<PdfToPptxPage />)

      // No file selected yet -> zero OCR language requests and no fake loading status.
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
      ).toHaveLength(0)
      expect(screen.queryByText('Loading server languages...')).not.toBeInTheDocument()

      // Selecting a single file in default Editable mode triggers the fetch.
      dropFiles([new File(['%PDF-1.4'], 'deck.pdf', { type: 'application/pdf' })])
      expect(await screen.findByText('2 languages installed on server')).toBeInTheDocument()
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
      ).toHaveLength(1)

      unmount()
      resetOcrLanguagesCache()
      fetchSpy.mockClear()

      // Batch mode in Editable mode also triggers the deferred fetch.
      render(<PdfToPptxPage />)
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
      ).toHaveLength(0)

      dropFiles([
        new File(['%PDF-1.4'], 'deck-1.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'deck-2.pdf', { type: 'application/pdf' }),
      ])
      expect(await screen.findByText('2 languages installed on server')).toBeInTheDocument()
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
      ).toHaveLength(1)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
