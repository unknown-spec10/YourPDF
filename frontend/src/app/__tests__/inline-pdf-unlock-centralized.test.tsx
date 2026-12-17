import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/merge',
  stashFile: vi.fn(),
  stashFiles: vi.fn(),
  takeFile: vi.fn(),
  takeFiles: vi.fn(),
  clearHandoff: vi.fn(),
  submitJob: vi.fn(),
  encryptedFileNames: new Set<string>(),
  canvasViewerProps: null as Record<string, unknown> | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: mocks.stashFiles,
  takeFile: mocks.takeFile,
  takeFiles: mocks.takeFiles,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ title }: { title?: string }) => <div data-testid="pdf-page-preview">{title}</div>,
}))

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.canvasViewerProps = props
    return <div data-testid="mock-pdf-canvas-viewer" />
  },
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: () => ({
    doc: null,
    pageCount: 2,
    loading: false,
    error: null,
    isEncrypted: false,
  }),
  usePdfPageCount: () => ({
    pageCount: 2,
    loading: false,
    error: null,
    isEncrypted: false,
  }),
  usePdfPageCountsWithStatus: (
    entries: ReadonlyArray<{ key: string; file: File | Blob }>,
  ) => {
    const counts: Record<string, number> = {}
    const encryptedKeys: Record<string, boolean> = {}
    for (const entry of entries) {
      const name = entry.file instanceof File ? entry.file.name : ''
      if (mocks.encryptedFileNames.has(name)) {
        encryptedKeys[entry.key] = true
      } else {
        counts[entry.key] = 3
      }
    }
    return { counts, encryptedKeys }
  },
  usePdfEncryptedFiles: (files: ReadonlyArray<File>, enabled = true) => {
    if (!enabled) return new Set<File>()
    return new Set(files.filter((file) => mocks.encryptedFileNames.has(file.name)))
  },
}))

import EditPage from '../edit/page'
import MergePage from '../merge/page'
import WorkflowsPage from '../workflows/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function mockUnlockSuccess(onResolved?: () => void) {
  mocks.submitJob.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => 'application/pdf' },
    json: async () => ({}),
    blob: async () => {
      onResolved?.()
      return new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' })
    },
  })
}

describe('Centralized inline PDF unlock in /edit, /merge, and /workflows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.encryptedFileNames = new Set()
    mocks.canvasViewerProps = null
    mocks.takeFile.mockResolvedValue(null)
    mocks.takeFiles.mockResolvedValue([])
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.stashFiles.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:centralized-test')
    URL.revokeObjectURL = vi.fn()
  })

  it('passes onFileUnlocked and unlock props to PdfCanvasViewer in /edit', async () => {
    mocks.pathname = '/edit'
    render(<EditPage />)

    const file = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
    dropFiles([file])

    await screen.findByTestId('mock-pdf-canvas-viewer')
    expect(mocks.canvasViewerProps).not.toBeNull()
    expect(typeof mocks.canvasViewerProps?.onFileUnlocked).toBe('function')
    expect(typeof mocks.canvasViewerProps?.onChooseAnotherFile).toBe('function')
    expect(mocks.canvasViewerProps?.unlockRoute).toBe('/edit')
    expect(mocks.canvasViewerProps?.unlockActionVerb).toBe('editing')
  })

  it('unlocks only the locked file slot inline in /merge and re-enables Merge PDFs', async () => {
    mocks.pathname = '/merge'
    mocks.encryptedFileNames = new Set(['locked.pdf'])
    render(<MergePage />)

    const openFile = new File(['%PDF-1.4 open'], 'open.pdf', { type: 'application/pdf' })
    const lockedFile = new File(['%PDF-1.4 locked'], 'locked.pdf', { type: 'application/pdf' })
    dropFiles([openFile, lockedFile])

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getAllByText(/open\.pdf/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/locked\.pdf/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /Merge 2 PDFs/i })).toBeDisabled()

    // Unlock locked.pdf in place; mock returns an unlocked File with the same name,
    // so clear it from encryptedFileNames when the unlock response resolves.
    mockUnlockSuccess(() => {
      mocks.encryptedFileNames = new Set()
    })

    fireEvent.change(screen.getByLabelText(/PDF password/i), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() =>
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument(),
    )
    expect(screen.getAllByText(/open\.pdf/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/locked\.pdf/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /Merge 2 PDFs/i })).not.toBeDisabled()
  })

  it('blocks /workflows pre-run when an input PDF is encrypted and skips gating when first step is unlock', async () => {
    mocks.pathname = '/workflows'
    mocks.encryptedFileNames = new Set(['locked-report.pdf'])
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const locked = new File(['%PDF-1.4'], 'locked-report.pdf', { type: 'application/pdf' })
    dropFiles([locked])

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run Workflow' })).toBeDisabled()

    // Unlock in place and verify Run Workflow becomes enabled.
    mockUnlockSuccess(() => {
      mocks.encryptedFileNames = new Set()
    })
    fireEvent.change(screen.getByLabelText(/PDF password/i), { target: { value: 'pw123' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() =>
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Run Workflow' })).not.toBeDisabled()
  })

  it('blocks a merge-first workflow with multiple PDFs when one is encrypted and unlocks it in place', async () => {
    mocks.pathname = '/workflows'
    mocks.encryptedFileNames = new Set(['locked-merge.pdf'])
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    const openFile = new File(['%PDF-1.4 open'], 'open-merge.pdf', { type: 'application/pdf' })
    const lockedFile = new File(['%PDF-1.4 locked'], 'locked-merge.pdf', {
      type: 'application/pdf',
    })
    dropFiles([openFile, lockedFile])

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run Workflow' })).toBeDisabled()

    mockUnlockSuccess(() => {
      mocks.encryptedFileNames = new Set()
    })
    fireEvent.change(screen.getByLabelText(/PDF password/i), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: /Unlock & continue/i }))

    await waitFor(() =>
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Run Workflow' })).not.toBeDisabled()
  })

  it('does not block /workflows when the first step is unlock', async () => {
    mocks.pathname = '/workflows'
    mocks.encryptedFileNames = new Set(['locked-input.pdf'])
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /New workflow/i }))
    fireEvent.change(screen.getByLabelText('Add step'), { target: { value: 'unlock' } })

    const locked = new File(['%PDF-1.4'], 'locked-input.pdf', { type: 'application/pdf' })
    dropFiles([locked])

    await screen.findByText('locked-input.pdf')
    expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
  })
})
