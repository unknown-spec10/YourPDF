import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  routerPush: vi.fn(),
  takeFiles: vi.fn(() => Promise.resolve([])),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  usePathname: () => '/flatten',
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

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ file }: { file: File | null }) => (
    <div data-testid="pdf-first-page">{file?.name ?? 'none'}</div>
  ),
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

import FlattenPage from '../flatten/page'

function pdfResponse(filename = 'flattened_W-9_Signed_Form.pdf') {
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

function makePdf(name = 'W-9_Signed_Form.pdf') {
  return new File(['%PDF-1.4\n'], name, { type: 'application/pdf' })
}

async function selectPdf(file = makePdf()) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [file] } })
  await waitFor(() =>
    expect(screen.getByTestId('pdf-first-page')).toHaveTextContent(file.name),
  )
}

describe('FlattenPage', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.routerPush.mockReset()
    mocks.takeFiles.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it('submits both flatten_forms and flatten_annotations true by default', async () => {
    mocks.submitJob.mockResolvedValue({
      blob: new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }),
      fileName: 'flattened_W-9_Signed_Form.pdf',
      notice: null,
      noticeCode: null,
    })

    render(<FlattenPage />)
    await selectPdf()

    expect(screen.getByRole('button', { name: 'Flatten all' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(screen.getByLabelText(/Form fields/)).toBeChecked()
    expect(screen.getByLabelText(/Annotations & comments/)).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Flatten PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/flatten')
    expect(form.get('flatten_forms')).toBe('true')
    expect(form.get('flatten_annotations')).toBe('true')
  })

  it('switches to Custom mode when unchecking Annotations and submits forms-only', async () => {
    mocks.submitJob.mockResolvedValue({
      blob: new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }),
      fileName: 'flattened_W-9_Signed_Form.pdf',
      notice: null,
      noticeCode: null,
    })

    render(<FlattenPage />)
    await selectPdf()

    fireEvent.click(screen.getByLabelText(/Annotations & comments/))
    expect(screen.getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Flatten PDF' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(form.get('flatten_forms')).toBe('true')
    expect(form.get('flatten_annotations')).toBe('false')
  })

  it('disables submit when both checkboxes are unchecked and restores on Flatten all', async () => {
    render(<FlattenPage />)
    await selectPdf()

    fireEvent.click(screen.getByLabelText(/Form fields/))
    fireEvent.click(screen.getByLabelText(/Annotations & comments/))

    const submit = screen.getByRole('button', { name: 'Flatten PDF' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Flatten all' }))
    expect(screen.getByLabelText(/Form fields/)).toBeChecked()
    expect(screen.getByLabelText(/Annotations & comments/)).toBeChecked()
    expect(submit.disabled).toBe(false)
  })

  it('uses ToolShell preview modal with edited output filename when flattening completes', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:mock-flatten')
    URL.revokeObjectURL = vi.fn()
    mocks.submitJob.mockResolvedValue(pdfResponse('flattened_W-9_Signed_Form.pdf'))

    render(<FlattenPage />)
    await selectPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Flatten PDF' }))

    expect(await screen.findByText('PDF Flattened!')).toBeInTheDocument()

    const filenameInput = screen.getByLabelText('Output filename')
    fireEvent.change(filenameInput, { target: { value: 'signed_w9_final' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))

    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveTextContent('signed_w9_final.pdf')
  })

  it('closes the preview modal on close, Adjust settings, and Start over', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:mock-flatten')
    URL.revokeObjectURL = vi.fn()
    mocks.submitJob.mockResolvedValue(pdfResponse('flattened_W-9_Signed_Form.pdf'))

    render(<FlattenPage />)
    await selectPdf()

    fireEvent.click(screen.getByRole('button', { name: 'Flatten PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Flattened!' })).toBeInTheDocument()
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }))
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    expect(screen.getByTestId('mock-pdf-preview-modal')).toHaveAttribute('data-open', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Flatten PDF' }))
    expect(await screen.findByRole('heading', { name: 'PDF Flattened!' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await screen.findByRole('button', { name: /drop/i })
    expect(screen.queryByTestId('mock-pdf-preview-modal')).not.toBeInTheDocument()
  })
})
