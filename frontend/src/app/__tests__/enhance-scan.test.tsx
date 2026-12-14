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
  usePathname: () => '/enhance-scan',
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

import EnhanceScanPage from '../enhance-scan/page'

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="enhanced_invoice_scan.pdf"',
      'x-enhance-mode': 'color_clean',
      'x-pages-processed': '2',
      'x-pages-skipped-digital': '1',
      'x-max-deskew-deg': '3.40',
    }),
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function selectFile(name = 'invoice_scan.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Clean Scans page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:cleaned-scan')
    URL.revokeObjectURL = vi.fn()
  })

  it('submits selected cleanup options to /api/v1/enhance-scan and shows summary headers', async () => {
    render(<EnhanceScanPage />)
    selectFile()

    expect(await screen.findByText('01 — Cleanup Settings')).toBeInTheDocument()
    expect(screen.getByText('02 — Scanned page preview')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Color Clean/i }))
    fireEvent.click(screen.getByRole('button', { name: '200 DPI' }))
    fireEvent.click(screen.getByLabelText('Remove shadows'))

    fireEvent.click(screen.getByRole('button', { name: 'Clean Scan' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/enhance-scan')
    expect((form as FormData).get('mode')).toBe('color_clean')
    expect((form as FormData).get('dpi')).toBe('200')
    expect((form as FormData).get('deskew')).toBe('true')
    expect((form as FormData).get('remove_shadows')).toBe('false')
    expect((form as FormData).get('only_scanned_pages')).toBe('true')

    expect(await screen.findByText('Download Cleaned PDF')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Cleaned 2 scanned pages, kept 1 digital page untouched \(max deskew 3\.40°\)\./,
      ),
    ).toBeInTheDocument()
  })

  it('supports batch queue mode when multiple PDFs are dropped', async () => {
    render(<EnhanceScanPage />)
    const files = [
      new File(['%PDF-1.4'], 'scan-1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'scan-2.pdf', { type: 'application/pdf' }),
    ]
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })

    expect(await screen.findByText('scan-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('scan-2.pdf')).toBeInTheDocument()
  })
})
