import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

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

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/repair',
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({
    isOpen,
    onClose,
    pdfUrl,
    fileName,
  }: {
    isOpen: boolean
    onClose: () => void
    pdfUrl: string
    fileName?: string
  }) => (
    <div
      data-testid="pdf-preview-modal"
      data-open={String(isOpen)}
      data-url={pdfUrl}
      data-filename={fileName}
    >
      <button type="button" onClick={onClose}>
        Close modal
      </button>
    </div>
  ),
}))

import RepairPage from '../repair/page'

function pdfResponse(filename = 'repaired_damaged.pdf') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    blob: async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

function upload(name = 'damaged.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('RepairPage', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/repair')
    URL.createObjectURL = vi.fn(() => 'blob:repaired-result')
    URL.revokeObjectURL = vi.fn()
    mocks.push.mockReset()
    mocks.stashFile.mockReset()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.takeFile.mockReset()
    mocks.takeFile.mockResolvedValue(null)
    mocks.clearHandoff.mockReset()
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.submitJob.mockReset()
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_damaged.pdf'))
  })

  it('opens and closes PdfPreviewModal with repaired filename and resets cleanly on Adjust settings and Start over', async () => {
    render(<RepairPage />)
    upload('damaged.pdf')

    const submitButton = await screen.findByRole('button', { name: 'Repair PDF' })
    fireEvent.click(submitButton)

    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    const modal = screen.getByTestId('pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'false')
    expect(modal).toHaveAttribute('data-url', 'blob:repaired-result')
    expect(modal).toHaveAttribute('data-filename', 'repaired_damaged.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }))
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'false')

    // Re-open and verify Adjust settings closes the modal
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()

    // Re-submit, re-open, and verify Start over closes the modal and resets the file
    fireEvent.click(await screen.findByRole('button', { name: 'Repair PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('renders Continue in <Tool> before Preview PDF when returnTo is valid and hands off the repaired file', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
    render(<RepairPage />)
    upload('damaged.pdf')

    const submitButton = await screen.findByRole('button', { name: 'Repair PDF' })
    fireEvent.click(submitButton)

    const continueButton = await screen.findByRole('button', {
      name: /Continue in Compress PDF/i,
    })
    const previewButton = screen.getByRole('button', { name: 'Preview PDF' })

    expect(
      continueButton.compareDocumentPosition(previewButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    fireEvent.click(previewButton)
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('pdf-preview-modal')).toHaveAttribute(
      'data-filename',
      'repaired_damaged.pdf',
    )

    fireEvent.click(continueButton)
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    expect(mocks.stashFile.mock.calls[0][0]).toBe('/compress')
    expect(mocks.stashFile.mock.calls[0][1]).toBeInstanceOf(File)
    expect(mocks.push).toHaveBeenCalledWith('/compress')
  })

  it('ignores external returnTo values and still renders Preview PDF', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=https%3A%2F%2Fevil.example')
    render(<RepairPage />)
    upload('damaged.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Repair PDF' }))

    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeInTheDocument()
  })
})
