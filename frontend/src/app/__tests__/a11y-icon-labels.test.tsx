import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  getDocument: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/merge',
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
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ title }: { title?: string }) => <div data-testid="pdf-page-preview">{title}</div>,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div data-testid="pdf-modal" />,
}))

vi.mock('@/components/tool/ZoomDialog', () => ({
  default: ({ open, title }: { open: boolean; title: string }) =>
    open ? <div role="dialog">{title}</div> : null,
}))

import MergePage from '../merge/page'
import SignPage from '../sign/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('icon-only controls carry accessible names (#58 residual)', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.pdfPageCount.mockResolvedValue(3)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 3, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => `blob:mock-url-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
  })

  it('merge thumbnail zoom triggers are labelled per file in both modes', async () => {
    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf' }),
    ])

    const zoom = await screen.findByRole('button', { name: 'Zoom first page of first.pdf' })
    expect(zoom).toHaveAttribute('type', 'button')

    fireEvent.click(screen.getByRole('button', { name: /Custom Sequence/ }))

    expect(
      await screen.findByRole('button', { name: 'Zoom first page of first.pdf' }),
    ).toBeInTheDocument()
  })

  it('sign pen-size buttons and the remove-white-background switch are labelled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: async () => new Blob(['png'], { type: 'image/png' }),
      }),
    )

    render(<SignPage />)
    dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])

    fireEvent.click(await screen.findByRole('button', { name: '+ New' }))

    expect(await screen.findByRole('button', { name: '2 px pen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '3.5 px pen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '5 px pen' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Upload' }))
    expect(screen.getByRole('switch', { name: 'Remove white background' })).toBeInTheDocument()
  })
})
