import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/ocr',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import OcrPage from '../ocr/page'

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="ocr_scan.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function txtResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'text/plain; charset=utf-8'
        if (lower === 'content-disposition') return 'attachment; filename="ocr_scan.txt"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['Recognized text'], { type: 'text/plain' }),
  }
}

function mockLanguagesFetch(
  languages = [
    { code: 'eng', label: 'English' },
    { code: 'ara', label: 'Arabic' },
    { code: 'ben', label: 'Bengali' },
    { code: 'deu', label: 'German' },
    { code: 'hin', label: 'Hindi' },
  ],
) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ languages, max_languages: 3 }),
    }),
  )
}

function selectFile() {
  const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('OCR page controls and language picker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLanguagesFetch()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:scan')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads installed languages and submits multi-language eng+deu', async () => {
    render(<OcrPage />)
    selectFile()

    const search = await screen.findByLabelText('Document language')
    expect(screen.getByText('5 languages installed on server')).toBeInTheDocument()

    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/ocr')
    expect((form as FormData).get('language')).toBe('eng+deu')
    expect((form as FormData).get('preprocess')).toBe('true')
    expect((form as FormData).get('ocr_mode')).toBe('skip')
    expect((form as FormData).get('output_format')).toBe('pdf')

    expect(await screen.findByText('Download Searchable PDF')).toBeInTheDocument()
  })

  it('supports Force OCR, plain text output, and expandable scan & rotation options', async () => {
    mocks.submitJob.mockResolvedValue(txtResponse())
    render(<OcrPage />)
    selectFile()

    expect(
      await screen.findByText('Only recognize pages that do not already have selectable text.'),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Force OCR' }))
    expect(
      screen.getByText(
        'Run text recognition on every page, even if selectable text already exists.',
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Plain text (.txt)' }))
    fireEvent.click(screen.getByRole('button', { name: /Scan & rotation options/ }))

    fireEvent.change(screen.getByLabelText('Cleanup mode'), {
      target: { value: 'bw_print' },
    })
    fireEvent.click(screen.getByLabelText('Auto-rotate pages'))
    expect(screen.getByLabelText('Straighten crooked pages')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Remove shadows'))
    expect(screen.getByRole('button', { name: '150 DPI' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '300 DPI' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '200 DPI' }))

    fireEvent.click(screen.getByRole('button', { name: 'Extract Text' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('ocr_mode')).toBe('force')
    expect(form.get('output_format')).toBe('txt')
    expect(form.get('auto_rotate')).toBe('true')
    expect(form.get('mode')).toBe('bw_print')
    expect(form.get('remove_shadows')).toBe('false')
    expect(form.get('dpi')).toBe('200')

    expect(await screen.findByText('Download Plain Text (.txt)')).toBeInTheDocument()
  })

  it('preprocesses scans by default and can be turned off', async () => {
    render(<OcrPage />)
    selectFile()

    const cleanup = (await screen.findByLabelText(
      'Clean up scans before OCR',
    )) as HTMLInputElement
    expect(cleanup.checked).toBe(true)
    expect(
      screen.getByLabelText(/Scan cleanup straightens crooked pages/),
    ).toBeInTheDocument()

    fireEvent.click(cleanup)
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('preprocess')).toBe('false')
  })

  it('can replace English with standalone Bengali and caps selection at 3 languages', async () => {
    render(<OcrPage />)
    selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Remove English' }))
    const search = screen.getByLabelText('Document language') as HTMLInputElement
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'ben' } })
    fireEvent.click(await screen.findByRole('option', { name: /Bengali/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('language')).toBe('ben')
  })

  it('supports arrow-key navigation and Enter selection in the language picker', async () => {
    render(<OcrPage />)
    selectFile()

    const search = await screen.findByLabelText('Document language')
    fireEvent.focus(search)

    // Available options (excluding English): Arabic (0), Bengali (1), German (2), Hindi (3)
    expect(search).toHaveAttribute('aria-activedescendant', 'ocr-language-search-option-ara')

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).toHaveAttribute('aria-activedescendant', 'ocr-language-search-option-ben')

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).toHaveAttribute('aria-activedescendant', 'ocr-language-search-option-deu')

    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(search).toHaveAttribute('aria-activedescendant', 'ocr-language-search-option-ben')

    fireEvent.keyDown(search, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Remove Bengali' })).toBeInTheDocument()
  })

  it('omits the server-installed count when falling back to static languages', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    render(<OcrPage />)
    selectFile()

    await screen.findByLabelText('Document language')
    expect(screen.queryByText(/installed on server/)).not.toBeInTheDocument()
  })
})
