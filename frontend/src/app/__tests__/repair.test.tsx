import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  routerPush: vi.fn(),
  takeFiles: vi.fn(() => Promise.resolve([])),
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
  stashFile: vi.fn(() => Promise.resolve(true)),
  clearHandoff: vi.fn(),
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({
    isOpen,
    fileName,
  }: {
    isOpen: boolean
    onClose: () => void
    pdfUrl: string
    fileName?: string
  }) => (isOpen ? <div data-testid="mock-pdf-preview-modal">{fileName}</div> : null),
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

    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveTextContent('recovered_contract.pdf')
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
})
