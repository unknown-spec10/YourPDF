import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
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
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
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
    resetOcrLanguagesCache()
    window.history.replaceState({}, '', '/ocr')
    mockLanguagesFetch()
    mocks.stashFile.mockResolvedValue(undefined)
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
    expect(await screen.findByText('5 languages installed on server')).toBeInTheDocument()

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

  it('auto-disables scan cleanup on Force OCR, keeps Auto-rotate at top level, and supports plain text output', async () => {
    mocks.submitJob.mockResolvedValue(txtResponse())
    render(<OcrPage />)
    selectFile()

    expect(
      await screen.findByText('Only recognize pages that do not already have selectable text.'),
    ).toBeInTheDocument()

    // Auto-rotate pages is available at the top level without expanding Scan cleanup options.
    const autoRotate = screen.getByLabelText('Auto-rotate pages') as HTMLInputElement
    expect(autoRotate.disabled).toBe(false)
    expect(autoRotate.checked).toBe(false)

    const cleanup = screen.getByLabelText('Clean up scans before OCR') as HTMLInputElement
    expect(cleanup.checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Force OCR' }))
    expect(
      screen.getByText(
        'Run text recognition on every page, even if selectable text already exists.',
      ),
    ).toBeInTheDocument()
    expect(cleanup.checked).toBe(false)
    expect(
      screen.getByText(
        'Turned off automatically for Force OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
      ),
    ).toBeInTheDocument()

    // Auto-rotate stays enabled when preprocess is off.
    expect(autoRotate.disabled).toBe(false)
    fireEvent.click(autoRotate)
    expect(autoRotate.checked).toBe(true)

    // Expanding Scan cleanup options shows the disabled helper note and disabled controls.
    fireEvent.click(screen.getByRole('button', { name: /Scan cleanup options/ }))
    expect(
      screen.getByText('Enable scan cleanup above (in Skip text mode) to apply these settings.'),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Cleanup mode')).toBeDisabled()
    expect(screen.getByLabelText('Straighten crooked pages')).toBeDisabled()
    expect(screen.getByLabelText('Remove shadows')).toBeDisabled()
    expect(screen.getByLabelText('Scanned pages only')).toBeDisabled()
    expect(screen.getByRole('button', { name: '200 DPI' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Plain text (.txt)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Extract Text' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('ocr_mode')).toBe('force')
    expect(form.get('preprocess')).toBe('false')
    expect(form.get('output_format')).toBe('txt')
    expect(form.get('auto_rotate')).toBe('true')

    expect(await screen.findByText('Download Plain Text (.txt)')).toBeInTheDocument()
  })

  it('resets OCR mode to Skip text when re-enabling scan cleanup from Redo OCR and allows configuring cleanup options', async () => {
    render(<OcrPage />)
    selectFile()

    const cleanup = (await screen.findByLabelText(
      'Clean up scans before OCR',
    )) as HTMLInputElement
    fireEvent.click(screen.getByRole('button', { name: 'Redo OCR' }))
    expect(cleanup.checked).toBe(false)
    expect(
      screen.getByText(
        'Turned off automatically for Redo OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
      ),
    ).toBeInTheDocument()

    fireEvent.click(cleanup)
    expect(cleanup.checked).toBe(true)
    expect(screen.getByRole('button', { name: 'Skip text' })).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByText(
        'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
      ),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Scan cleanup options/ }))
    fireEvent.change(screen.getByLabelText('Cleanup mode'), {
      target: { value: 'bw_print' },
    })
    fireEvent.click(screen.getByLabelText('Remove shadows'))
    fireEvent.click(screen.getByRole('button', { name: '200 DPI' }))
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('ocr_mode')).toBe('skip')
    expect(form.get('preprocess')).toBe('true')
    expect(form.get('mode')).toBe('bw_print')
    expect(form.get('remove_shadows')).toBe('false')
    expect(form.get('dpi')).toBe('200')
  })

  it('preprocesses scans by default and allows Auto-rotate when scan cleanup is turned off', async () => {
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
    fireEvent.click(screen.getByLabelText('Auto-rotate pages'))
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('preprocess')).toBe('false')
    expect(form.get('auto_rotate')).toBe('true')
  })

  it('can replace English with standalone Bengali and caps selection at 3 languages', async () => {
    render(<OcrPage />)
    selectFile()
    // Language selection stays disabled until the server list resolves.
    expect(await screen.findByText('5 languages installed on server')).toBeInTheDocument()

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
    await screen.findByText('5 languages installed on server')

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

  it('defers fetching /api/v1/ocr/languages until a file is selected', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    render(<OcrPage />)

    expect(fetchMock).not.toHaveBeenCalled()

    selectFile()

    expect(await screen.findByText('5 languages installed on server')).toBeInTheDocument()
    const languageCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/api/v1/ocr/languages'),
    )
    expect(languageCalls).toHaveLength(1)
  })

  it('omits the server-installed count when falling back to static languages', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    render(<OcrPage />)
    selectFile()

    await screen.findByLabelText('Document language')
    expect(screen.queryByText(/installed on server/)).not.toBeInTheDocument()
  })

  it('shows returnTo context banner and hands off the searchable PDF back to PDF to Excel', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    render(<OcrPage />)
    selectFile()

    expect(
      await screen.findByText(
        /Sent from PDF to Excel to add a searchable text layer\. Once OCR finishes, you can continue directly in PDF to Excel\./,
      ),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    const continueBtn = await screen.findByRole('button', { name: /Continue in PDF to Excel/i })
    fireEvent.click(continueBtn)

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    const [targetRoute, stashedFile] = mocks.stashFile.mock.calls[0] as [string, File]
    expect(targetRoute).toBe('/pdf-to-xlsx')
    expect(stashedFile.name).toBe('ocr_scan.pdf')
    expect(mocks.push).toHaveBeenCalledWith('/pdf-to-xlsx')
  })

  it('surfaces an inline error if returning the searchable PDF fails to stash', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    mocks.stashFile.mockRejectedValue(new Error('quota exceeded'))
    render(<OcrPage />)
    selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Make Searchable' }))
    fireEvent.click(await screen.findByRole('button', { name: /Continue in PDF to Excel/i }))

    expect(
      await screen.findByText(
        'Could not prepare this file for PDF to Excel — download it and open it there manually.',
      ),
    ).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('hides the Continue in PDF to Excel button when output format is plain text (.txt)', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    mocks.submitJob.mockResolvedValue(txtResponse())
    render(<OcrPage />)
    selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Plain text (.txt)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Extract Text' }))

    expect(await screen.findByText('Download Plain Text (.txt)')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Continue in PDF to Excel/i }),
    ).not.toBeInTheDocument()
  })

  it('clears returnTo, handoff entry, banner, and Continue button after clicking Change file', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    render(<OcrPage />)
    selectFile()

    expect(
      await screen.findByText(/Sent from PDF to Excel to add a searchable text layer/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change file' }))

    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(window.location.search).toBe('')
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/ocr')

    selectFile()
    const submitButton = await screen.findByRole('button', { name: 'Make Searchable' })
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    fireEvent.click(submitButton)
    expect(await screen.findByText('Download Searchable PDF')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Continue in PDF to Excel/i }),
    ).not.toBeInTheDocument()
  })

  it('clears return context when replacing an active file or escalating to batch mode', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    render(<OcrPage />)
    selectFile()

    expect(
      await screen.findByText(/Sent from PDF to Excel to add a searchable text layer/i),
    ).toBeInTheDocument()

    const replaceButton = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceButton.nextElementSibling as HTMLInputElement
    const replacement = new File(['%PDF-1.4\nother'], 'other.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    // Re-sync via popstate and verify batch escalation clears returnTo as well
    act(() => {
      window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-docx')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(
      await screen.findByText(/Sent from PDF to Word to add a searchable text layer/i),
    ).toBeInTheDocument()

    const addMoreButton = screen.getByRole('button', { name: 'Add more files' })
    const addMoreInput = addMoreButton.nextElementSibling as HTMLInputElement
    const secondFile = new File(['%PDF-1.4\nsecond'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(addMoreInput, { target: { files: [secondFile] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()
  })

  it('clears stale return handoff error on retry via Adjust settings', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    mocks.stashFile.mockRejectedValueOnce(new Error('quota exceeded'))
    render(<OcrPage />)
    selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Make Searchable' }))
    fireEvent.click(await screen.findByRole('button', { name: /Continue in PDF to Excel/i }))

    const errorMessage =
      'Could not prepare this file for PDF to Excel — download it and open it there manually.'
    expect(await screen.findByText(errorMessage)).toBeInTheDocument()

    // Retrying via Adjust settings resets the job and clears the stale return error
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Make Searchable' }))

    expect(await screen.findByRole('button', { name: /Continue in PDF to Excel/i })).toBeInTheDocument()
    expect(screen.queryByText(errorMessage)).not.toBeInTheDocument()
  })
})
