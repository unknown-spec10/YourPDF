import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mocks.getDocument(...args),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/pdf-to-docx',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: () => <div data-testid='docx-preview' />,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
import PdfToDocxPage from '../pdf-to-docx/page'

function docxResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') {
          return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }
        if (lower === 'content-disposition') return 'attachment; filename="converted_scan.docx"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () =>
      new Blob(['PK'], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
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
    return docxResponse()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function selectFiles(names: string[] = ['scan.pdf']) {
  const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  return files
}

describe('PDF to Word OCR controls', () => {
  let fetchMock: ReturnType<typeof mockFetch>

  beforeEach(() => {
    vi.clearAllMocks()
    resetOcrLanguagesCache()
    fetchMock = mockFetch()
    mocks.submitJob.mockResolvedValue(docxResponse())
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 12, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:scan')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults to Auto OCR, English, clean scans, and shows the updated preview caption', async () => {
    render(<PdfToDocxPage />)
    selectFiles(['scan.pdf'])

    await screen.findByText('scan.pdf')
    expect(await screen.findByText('3 languages installed on server')).toBeInTheDocument()
    expect(
      screen.getByText('Text preview appears after conversion alongside your Word download.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/no in-browser preview/i),
    ).not.toBeInTheDocument()

    const cleanupCheckbox = screen.getByLabelText('Clean up scans before OCR')
    expect(cleanupCheckbox).toBeChecked()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Word' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Word' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/pdf-to-docx')
    expect((form as FormData).get('pages')).toBe('all')
    expect((form as FormData).get('language')).toBe('eng')
    expect((form as FormData).get('ocr_mode')).toBe('auto')
    expect((form as FormData).get('preprocess')).toBe('true')
    expect(await screen.findByText('Download Word File')).toBeInTheDocument()
  })

  it('submits multi-language selection, Always OCR mode, and disabled scan cleanup', async () => {
    render(<PdfToDocxPage />)
    selectFiles(['scan.pdf'])
    await screen.findByText('3 languages installed on server')

    const search = await screen.findByLabelText('Document language')
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).not.toBeChecked()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Convert to Word' })).not.toBeDisabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Word' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect((form as FormData).get('pages')).toBe('all')
    expect((form as FormData).get('language')).toBe('eng+deu')
    expect((form as FormData).get('ocr_mode')).toBe('always')
    expect((form as FormData).get('preprocess')).toBe('false')
  })

  it('disables language and cleanup controls in No OCR mode and allows submission', async () => {
    render(<PdfToDocxPage />)
    selectFiles(['scan.pdf'])

    await screen.findByText('scan.pdf')
    expect(await screen.findByText('12 pages')).toBeInTheDocument()
    await screen.findByText('3 languages installed on server')
    // Clear English first so we verify No OCR still allows submitting with zero languages
    fireEvent.click(screen.getByRole('button', { name: 'Remove English' }))
    expect(screen.getByRole('button', { name: 'Convert to Word' })).toBeDisabled()
    expect(screen.getByText('Select at least one document language.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))

    expect(screen.getByLabelText('Document language')).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Convert to Word' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Word' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect((form as FormData).get('pages')).toBe('all')
    expect((form as FormData).get('ocr_mode')).toBe('off')
    expect((form as FormData).get('preprocess')).toBe('false')
    expect((form as FormData).get('language')).toBe('eng')
  })

  it('forwards pages, language, ocr_mode, and preprocess in batch mode', async () => {
    render(<PdfToDocxPage />)
    selectFiles(['one.pdf', 'two.pdf'])
    // Batch mode activates the deferred server-language fetch too.
    await screen.findByText('3 languages installed on server')
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(1)

    const pagesInput = await screen.findByLabelText(/Page range/i)
    fireEvent.change(pagesInput, { target: { value: '1-3' } })

    const search = await screen.findByLabelText('Document language')
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => {
      const batchCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/api/v1/pdf-to-docx'),
      )
      expect(batchCalls).toHaveLength(2)
    })

    const batchCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/api/v1/pdf-to-docx'),
    )
    for (const [, init] of batchCalls) {
      const form = (init as RequestInit).body as FormData
      expect(form.get('pages')).toBe('1-3')
      expect(form.get('language')).toBe('eng+deu')
      expect(form.get('ocr_mode')).toBe('always')
      expect(form.get('preprocess')).toBe('false')
    }
  })

  it('validates page range inline and submits selected pages on /pdf-to-docx', async () => {
    render(<PdfToDocxPage />)
    selectFiles(['scan.pdf'])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(pagesInput).toHaveValue('all')
    expect(await screen.findByText('12 pages')).toBeInTheDocument()

    const submitBtn = screen.getByRole('button', { name: 'Convert to Word' })

    fireEvent.change(pagesInput, { target: { value: '99' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/out of range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: '2-4, 7' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(submitBtn).not.toBeDisabled()
    expect(
      screen.getByText(/Pages 2-4, 7 · Auto OCR · English · Clean scans/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Pages 2-4, 7 will be converted. Text preview appears after conversion alongside your Word download.',
      ),
    ).toBeInTheDocument()

    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect((form as FormData).get('pages')).toBe('2-4, 7')
    expect((form as FormData).get('language')).toBe('eng')
    expect((form as FormData).get('ocr_mode')).toBe('auto')
    expect((form as FormData).get('preprocess')).toBe('true')
  })

  it('defers fetching /api/v1/ocr/languages until a file is selected', async () => {
    render(<PdfToDocxPage />)

    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(0)

    selectFiles(['scan.pdf'])

    expect(await screen.findByText('3 languages installed on server')).toBeInTheDocument()
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages')),
    ).toHaveLength(1)
  })

  it('enforces the 100-page render budget in Always OCR mode and restores 300 pages in Auto/No OCR', async () => {
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 150, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:docx-150-pages')

    render(<PdfToDocxPage />)
    selectFiles(['long-report.pdf'])

    const pagesInput = await screen.findByLabelText(/Page range/i)
    expect(await screen.findByText('150 pages')).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: 'Convert to Word' })

    // Default Auto OCR allows up to 300 pages.
    expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()
    expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()

    // Switching to Always OCR enforces 100-page render cap immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(
      screen.getByText(/Always OCR mode is limited to 100 pages per job\./),
    ).toBeInTheDocument()
    expect(
      screen.getByText('This PDF has 150 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(submitBtn).toBeDisabled()

    // Narrowing selection to 100 pages clears the error and enables submit.
    fireEvent.change(pagesInput, { target: { value: '1-100' } })
    expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()

    // Over-100 explicit range is also blocked in Always OCR.
    fireEvent.change(pagesInput, { target: { value: '1-120' } })
    expect(
      screen.getByText('Selected 120 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Switching back to Auto restores the 300-page limit and clears the error.
    fireEvent.click(screen.getByRole('button', { name: 'Auto' }))
    expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
    expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()

    // Switching to Always OCR and then No OCR also restores the 300-page limit.
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(submitBtn).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
    expect(screen.getByText(/Up to 300 pages per job\./)).toBeInTheDocument()
    expect(screen.queryByText(/Pick a range of 100 or fewer/i)).not.toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()
  })
})
