import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pageCountState: {
    pageCount: 12 as number | null,
    loading: false,
    error: null as string | null,
    isEncrypted: false,
  },
  pdfDocState: {
    doc: null as unknown,
    pageCount: 12,
    loading: false,
    error: null as string | null,
    isEncrypted: false,
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/pdf-to-xlsx',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ url }: { url: string | null }) => (
    <div data-testid="pdf-first-page" data-url={url ?? ''} />
  ),
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: () => mocks.pdfDocState,
  usePdfPageCount: () => mocks.pageCountState,
  usePdfEncryptedFiles: () => new Set<File>(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
import PdfToXlsxPage from '../pdf-to-xlsx/page'

function xlsxResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') {
          return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        }
        if (lower === 'content-disposition') return 'attachment; filename="converted_invoice.xlsx"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () =>
      new Blob(['PK'], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
  }
}

function mockFetch(
  languages = [
    { code: 'eng', label: 'English' },
    { code: 'deu', label: 'German' },
    { code: 'fra', label: 'French' },
  ],
) {
  const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/v1/ocr/languages')) {
      return {
        ok: true,
        json: async () => ({ languages, max_languages: 3 }),
      }
    }
    return xlsxResponse()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function selectFiles(names: string[] = ['invoice_scan.pdf']) {
  const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  return files
}

describe('PDF to Excel OCR controls', () => {
  let fetchMock: ReturnType<typeof mockFetch>

  beforeEach(() => {
    vi.clearAllMocks()
    resetOcrLanguagesCache()
    fetchMock = mockFetch()
    mocks.submitJob.mockResolvedValue(xlsxResponse())
    mocks.pageCountState = {
      pageCount: 12,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    mocks.pdfDocState = {
      doc: null,
      pageCount: 12,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    URL.createObjectURL = vi.fn(() => 'blob:invoice')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defers fetching /api/v1/ocr/languages until a file is selected', async () => {
    render(<PdfToXlsxPage />)

    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(0)

    selectFiles(['invoice_scan.pdf'])

    expect(await screen.findByText('3 languages installed on server')).toBeInTheDocument()
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(1)
  })

  it('defaults to per_page, Auto OCR, English, clean scans, and removes manual-OCR note', async () => {
    render(<PdfToXlsxPage />)
    selectFiles(['invoice_scan.pdf'])

    await screen.findByText('invoice_scan.pdf')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    expect(await screen.findByText('3 languages installed on server')).toBeInTheDocument()
    expect(
      screen.getByText(/One sheet per page · Auto OCR · English · Clean scans/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/run OCR PDF first/i)).not.toBeInTheDocument()

    const cleanupCheckbox = screen.getByLabelText('Clean up scans before OCR')
    expect(cleanupCheckbox).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/pdf-to-xlsx')
    expect((form as FormData).get('sheet_mode')).toBe('per_page')
    expect((form as FormData).get('language')).toBe('eng')
    expect((form as FormData).get('ocr_mode')).toBe('auto')
    expect((form as FormData).get('preprocess')).toBe('true')
    expect(await screen.findByText('Download Excel File')).toBeInTheDocument()
  })

  it('submits single_sheet, multi-language selection, Always OCR, and disabled cleanup', async () => {
    render(<PdfToXlsxPage />)
    selectFiles(['invoice_scan.pdf'])

    const singleSheetBtn = await screen.findByRole('button', { name: /Single combined sheet/i })
    fireEvent.click(singleSheetBtn)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )

    const search = screen.getByLabelText('Document language')
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).not.toBeChecked()

    expect(
      screen.getByText(/Single combined sheet · Always OCR · English \+ German/),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect((form as FormData).get('sheet_mode')).toBe('single_sheet')
    expect((form as FormData).get('language')).toBe('eng+deu')
    expect((form as FormData).get('ocr_mode')).toBe('always')
    expect((form as FormData).get('preprocess')).toBe('false')
  })

  it('disables language and cleanup controls in No OCR mode and allows submission', async () => {
    render(<PdfToXlsxPage />)
    selectFiles(['invoice_scan.pdf'])

    await screen.findByText('invoice_scan.pdf')
    await screen.findByText('3 languages installed on server')
    fireEvent.click(screen.getByRole('button', { name: 'Remove English' }))
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
    expect(screen.getByText('Select at least one document language.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))

    expect(screen.getByLabelText('Document language')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).not.toBeDisabled(),
    )
    expect(screen.getByText(/One sheet per page · No OCR/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Excel' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect((form as FormData).get('ocr_mode')).toBe('off')
    expect((form as FormData).get('preprocess')).toBe('false')
    expect((form as FormData).get('language')).toBe('eng')
  })

  it('forwards sheet_mode, language, ocr_mode, and preprocess in batch mode', async () => {
    render(<PdfToXlsxPage />)
    selectFiles(['one.pdf', 'two.pdf'])
    await screen.findByText('3 languages installed on server')
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(1)

    const singleSheetBtn = await screen.findByRole('button', { name: /Single combined sheet/i })
    fireEvent.click(singleSheetBtn)

    const search = screen.getByLabelText('Document language')
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => {
      const batchCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/api/v1/pdf-to-xlsx'),
      )
      expect(batchCalls).toHaveLength(2)
    })

    const batchCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/api/v1/pdf-to-xlsx'),
    )
    for (const [, init] of batchCalls) {
      const form = (init as RequestInit).body as FormData
      expect(form.get('sheet_mode')).toBe('single_sheet')
      expect(form.get('language')).toBe('eng+deu')
      expect(form.get('ocr_mode')).toBe('always')
      expect(form.get('preprocess')).toBe('false')
    }
  })

  it('stops counting for an unreadable PDF with a page-count error, shows the error, and keeps submit gated on the unknown count', async () => {
    mocks.pageCountState = {
      pageCount: null,
      loading: false,
      error: 'Could not open this PDF.',
      isEncrypted: false,
    }
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: null,
      isEncrypted: false,
    }

    render(<PdfToXlsxPage />)
    selectFiles(['broken.pdf'])

    await screen.findByText('broken.pdf')
    await waitFor(() => expect(screen.queryByText(/counting/i)).not.toBeInTheDocument())
    expect(screen.getByText('Could not open this PDF.')).toBeInTheDocument()
    expect(screen.getByText(/up to 300 per job/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
    expect(mocks.submitJob).not.toHaveBeenCalled()
  })

  it('keeps counting and disables submit while the page count is actively loading', async () => {
    mocks.pageCountState = {
      pageCount: null,
      loading: true,
      error: null,
      isEncrypted: false,
    }
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: null,
      isEncrypted: false,
    }

    render(<PdfToXlsxPage />)
    selectFiles(['large.pdf'])

    await screen.findByText('large.pdf')
    expect(screen.getByText(/counting/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
  })

  it('keeps counting in the initial unsettled gap before page counting starts', async () => {
    mocks.pageCountState = {
      pageCount: null,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: null,
      isEncrypted: false,
    }

    render(<PdfToXlsxPage />)
    selectFiles(['pending.pdf'])

    await screen.findByText('pending.pdf')
    expect(screen.getByText(/counting/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
  })

  it('never deadlocks on counting for encrypted PDFs and shows inline unlock card', async () => {
    mocks.pageCountState = {
      pageCount: null,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    }
    mocks.pdfDocState = {
      doc: null,
      pageCount: 0,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    }

    render(<PdfToXlsxPage />)
    selectFiles(['locked-statement.pdf'])

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.queryByText(/counting…/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Convert to Excel' })).toBeNull()
  })
})
