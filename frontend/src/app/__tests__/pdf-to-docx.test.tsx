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
  usePathname: () => '/pdf-to-docx',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: () => <div data-testid='docx-preview' />,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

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

function selectFile() {
  const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('PDF to Word scan cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(docxResponse())
    URL.createObjectURL = vi.fn(() => 'blob:scan')
    URL.revokeObjectURL = vi.fn()
  })

  it('sends scan cleanup by default', async () => {
    render(<PdfToDocxPage />)
    selectFile()

    const cleanup = (await screen.findByLabelText(
      'Clean up scans before PDF to Word',
    )) as HTMLInputElement
    expect(cleanup.checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Convert to Word' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/pdf-to-docx')
    expect((form as FormData).get('preprocess')).toBe('true')
    expect(await screen.findByText('Download Word File')).toBeInTheDocument()
  })

  it('can disable cleanup', async () => {
    render(<PdfToDocxPage />)
    selectFile()

    const cleanup = (await screen.findByLabelText(
      'Clean up scans before PDF to Word',
    )) as HTMLInputElement
    fireEvent.click(cleanup)
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Word' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('preprocess')).toBe('false')
  })
})
