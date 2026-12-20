import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  routerPush: vi.fn(),
  takeFiles: vi.fn(() => Promise.resolve([])),
  stashFile: vi.fn(() => Promise.resolve(true)),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  usePathname: () => '/repair',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
  }
})

vi.mock('@/lib/handoff', () => ({
  takeFiles: mocks.takeFiles,
  stashFile: mocks.stashFile,
  clearHandoff: mocks.clearHandoff,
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
      data-testid="mock-pdf-preview-modal"
      data-open={String(isOpen)}
      data-url={pdfUrl}
      data-filename={fileName ?? ''}
    >
      {isOpen ? (
        <>
          <span>{fileName}</span>
          <button type="button" onClick={onClose}>
            Close modal
          </button>
        </>
      ) : null}
    </div>
  ),
}))

import RepairPage from '../repair/page'

function pdfResponse(filename = 'repaired_broken.pdf') {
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
    blob: async () => new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

async function selectPdf(name = 'broken.pdf') {
  const file = new File(['%PDF-1.4\n'], name, { type: 'application/pdf' })
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [file] } })
  await screen.findByRole('button', { name: 'Repair PDF' })
  return file
}

describe('RepairPage', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.routerPush.mockReset()
    mocks.takeFiles.mockResolvedValue([])
    mocks.stashFile.mockReset()
    mocks.stashFile.mockResolvedValue(true)
    mocks.clearHandoff.mockReset()
    mocks.clearHandoff.mockResolvedValue(undefined)
    window.history.replaceState({}, '', '/repair')
    URL.createObjectURL = vi.fn(() => 'blob:mock-repair')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    cleanup()
  })

  it('uses ToolShell preview modal with edited output filename after repair', async () => {
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_broken.pdf'))

    render(<RepairPage />)
    await selectPdf('broken.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/repair')
    expect(form.get('mode')).toBe('auto')

    expect(await screen.findByText('PDF Repaired!')).toBeInTheDocument()

    const filenameInput = screen.getByLabelText('Output filename')
    fireEvent.change(filenameInput, { target: { value: 'recovered_contract' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))

    expect(await screen.findByTestId('mock-pdf-preview-modal')).toHaveTextContent('recovered_contract.pdf')
  })

  it('preserves Continue in returnTool action before Preview when returnTo is set', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=/compress')
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_broken.pdf'))

    render(<RepairPage />)
    await selectPdf('broken.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))

    const continueBtn = await screen.findByRole('button', { name: /Continue in Compress PDF/i })
    const previewBtn = screen.getByRole('button', { name: 'Preview PDF' })

    expect(
      continueBtn.compareDocumentPosition(previewBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('closes the preview modal on close, Adjust settings, and Start over', async () => {
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_broken.pdf'))
    render(<RepairPage />)
    await selectPdf('broken.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()

    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    const modal = await screen.findByTestId('mock-pdf-preview-modal')
    expect(modal).toHaveAttribute('data-open', 'true')
    expect(modal).toHaveAttribute('data-url', 'blob:mock-repair')
    expect(modal).toHaveAttribute('data-filename', 'repaired_broken.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }))
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    // Re-open, then Adjust settings closes the modal and unmounts the done view.
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(await screen.findByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    // Re-submit, re-open, then Start over closes the modal and returns to the dropzone.
    fireEvent.click(await screen.findByRole('button', { name: 'Repair PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()
  })

  it('ignores external returnTo values and still renders Preview PDF', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=https%3A%2F%2Fevil.example')
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_broken.pdf'))

    render(<RepairPage />)
    await selectPdf('broken.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))

    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')
  })

  it('clears returnTo, handoff entry, banner, and Continue button after clicking Change file', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fmerge')
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_other.pdf'))

    render(<RepairPage />)
    await selectPdf('broken.pdf')

    expect(
      await screen.findByText(/Sent from Merge PDF after a corrupt PDF error/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change file' }))

    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(window.location.search).toBe('')
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/repair')

    await selectPdf('other.pdf')
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Repaired!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
  })

  it('clears return context when replacing an active file or escalating to batch mode', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fmerge')
    render(<RepairPage />)
    await selectPdf('broken.pdf')

    expect(
      await screen.findByText(/Sent from Merge PDF after a corrupt PDF error/i),
    ).toBeInTheDocument()

    const replaceButton = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceButton.nextElementSibling as HTMLInputElement
    const replacement = new File(['%PDF-1.4\nother'], 'other.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    // Re-sync via popstate and verify batch escalation clears returnTo as well
    act(() => {
      window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(
      await screen.findByText(/Sent from Compress PDF after a corrupt PDF error/i),
    ).toBeInTheDocument()

    const addMoreButton = screen.getByRole('button', { name: 'Add more files' })
    const addMoreInput = addMoreButton.nextElementSibling as HTMLInputElement
    const secondFile = new File(['%PDF-1.4\nsecond'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(addMoreInput, { target: { files: [secondFile] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()
  })

  it('clears stale return handoff error on retry via Adjust settings', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
    mocks.submitJob.mockResolvedValue(pdfResponse('repaired_broken.pdf'))
    mocks.stashFile.mockRejectedValueOnce(new Error('quota exceeded'))

    render(<RepairPage />)
    await selectPdf('broken.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Repair PDF' }))
    fireEvent.click(await screen.findByRole('button', { name: /Continue in Compress PDF/i }))

    const errorMessage =
      'Could not prepare this file for Compress PDF — download it and open it there manually.'
    expect(await screen.findByText(errorMessage)).toBeInTheDocument()

    // Retrying via Adjust settings resets the job and clears the stale return error
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Repair PDF' }))

    const continueBtn = await screen.findByRole('button', { name: /Continue in Compress PDF/i })
    expect(screen.queryByText(errorMessage)).not.toBeInTheDocument()

    fireEvent.click(continueBtn)
    await waitFor(() => expect(mocks.routerPush).toHaveBeenCalledWith('/compress'))
  })
})
