import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pathname: '/xlsx-to-pdf',
  push: vi.fn(),
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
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
    takeFile: (...args: unknown[]) => mocks.takeFile(...args),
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
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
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

    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Excel' }))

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
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Excel' }))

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
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Excel' }))

    expect(await screen.findByRole('heading', { name: 'Conversion Done!' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Download Excel File/i })).toBeInTheDocument()
    expect(screen.getByText(noticeText)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run OCR PDF/i })).not.toBeInTheDocument()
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

    fireEvent.click(screen.getByRole('button', { name: 'Convert to PowerPoint' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/pdf-to-pptx')
    expect(formData.get('mode')).toBe('images')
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

    const secondFile = new File(['%PDF-1.4'], 'deck-2.pdf', { type: 'application/pdf' })
    dropFiles([secondFile])

    const editableBtn = await screen.findByRole('button', { name: /Editable text boxes/i })
    const imagesBtnAfterReset = screen.getByRole('button', { name: /Slide images/i })
    expect(editableBtn).toHaveAttribute('aria-pressed', 'true')
    expect(imagesBtnAfterReset).toHaveAttribute('aria-pressed', 'false')
  })

  it('sends the active mode key in batch FormData on /pdf-to-pptx and /pdf-to-xlsx', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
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

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      for (const [url, init] of fetchSpy.mock.calls) {
        expect(String(url)).toMatch(/\/api\/v1\/pdf-to-pptx$/)
        expect((init?.body as FormData).get('mode')).toBe('images')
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

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      for (const [url, init] of fetchSpy.mock.calls) {
        expect(String(url)).toMatch(/\/api\/v1\/pdf-to-xlsx$/)
        expect((init?.body as FormData).get('sheet_mode')).toBe('single_sheet')
      }
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
