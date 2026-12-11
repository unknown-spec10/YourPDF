import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
  takeFile: mocks.takeFile,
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
        if (lower === 'content-disposition') return 'attachment; filename="scan_ocr.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function selectFile() {
  const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('OCR page language selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:scan')
    URL.revokeObjectURL = vi.fn()
  })

  it('defaults to English and submits English + Hindi', async () => {
    render(<OcrPage />)
    selectFile()

    const select = (await screen.findByLabelText('Document language')) as HTMLSelectElement
    expect(select.value).toBe('eng')
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'English',
      'English + Hindi',
      'English + Bengali',
      'Hindi',
      'Bengali',
    ])

    fireEvent.change(select, { target: { value: 'eng+hin' } })
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/ocr')
    expect((form as FormData).get('language')).toBe('eng+hin')
    expect((form as FormData).get('preprocess')).toBe('true')

    expect(await screen.findByText('Download Searchable PDF')).toBeInTheDocument()
  })

  it('preprocesses scans by default and can be turned off', async () => {
    render(<OcrPage />)
    selectFile()

    const cleanup = (await screen.findByLabelText(
      'Clean up scans before OCR',
    )) as HTMLInputElement
    expect(cleanup.checked).toBe(true)
    expect(
      screen.getByLabelText(/Scan cleanup deskews crooked pages/),
    ).toBeInTheDocument()

    fireEvent.click(cleanup)
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('preprocess')).toBe('false')
  })

  it('submits a standalone Bengali pack', async () => {
    render(<OcrPage />)
    selectFile()

    const select = (await screen.findByLabelText('Document language')) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'ben' } })
    fireEvent.click(screen.getByRole('button', { name: 'Make Searchable' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('language')).toBe('ben')
  })
})
