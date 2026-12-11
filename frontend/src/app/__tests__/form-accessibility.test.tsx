import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/protect',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: vi.fn(),
  takeFile: vi.fn().mockResolvedValue(null),
  clearHandoff: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: vi.fn(),
    pdfPageCount: vi.fn().mockResolvedValue(4),
  }
})

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))
vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="pdf-first-page">{children}</div>
  ),
}))
vi.mock('@/components/pdf/PdfPagePreview', () => ({ default: () => <div /> }))

import AddPageNumbersPage from '../add-page-numbers/page'
import ProtectPage from '../protect/page'
import UnlockPage from '../unlock/page'
import WatermarkPage from '../watermark/page'

function uploadPdf(name = 'sample.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('Tool form label associations and password toggles', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:mock-pdf')
    URL.revokeObjectURL = vi.fn()
  })

  it('Protect PDF associates password label and renders a single inline visibility toggle', async () => {
    render(<ProtectPage />)
    uploadPdf()

    const passwordInput = (await screen.findByLabelText(/Choose open password/i)) as HTMLInputElement
    expect(passwordInput).toHaveAttribute('type', 'password')

    fireEvent.change(passwordInput, { target: { value: 's3cr3t!' } })

    // Only one visibility toggle button exists (inline inside PasswordField, not duplicated in preview)
    const showButtons = screen.getAllByRole('button', { name: 'Show password' })
    expect(showButtons).toHaveLength(1)

    fireEvent.click(showButtons[0])
    expect(passwordInput).toHaveAttribute('type', 'text')
    expect(screen.getAllByRole('button', { name: 'Hide password' })).toHaveLength(1)
  })

  it('Unlock PDF associates password label and toggles visibility inline', async () => {
    render(<UnlockPage />)
    uploadPdf()

    const passwordInput = (await screen.findByLabelText(/Enter current password/i)) as HTMLInputElement
    expect(passwordInput).toHaveAttribute('type', 'password')

    const toggle = screen.getByRole('button', { name: 'Show password' })
    fireEvent.click(toggle)
    expect(passwordInput).toHaveAttribute('type', 'text')
    expect(toggle).toHaveAttribute('aria-label', 'Hide password')
  })

  it('Watermark PDF associates watermark text, pages, and all advanced controls with labels', async () => {
    render(<WatermarkPage />)
    uploadPdf()

    const textInput = await screen.findByLabelText(/01 — Watermark Text/i)
    expect(textInput.tagName).toBe('INPUT')

    const pagesInput = screen.getByLabelText(/Pages to stamp/i)
    expect(pagesInput.tagName).toBe('INPUT')

    fireEvent.click(screen.getByRole('button', { name: /Advanced options/i }))

    await waitFor(() => {
      expect(screen.getByLabelText(/Text Color/i).tagName).toBe('SELECT')
      expect(screen.getByLabelText(/Opacity \(30%\)/i)).toHaveAttribute('type', 'range')
      expect(screen.getByLabelText(/Rotation \(45°\)/i)).toHaveAttribute('type', 'range')
      expect(screen.getByLabelText(/Font Size \(48pt\)/i)).toHaveAttribute('type', 'range')
    })
  })

  it('Add Page Numbers associates position label with select control', async () => {
    render(<AddPageNumbersPage />)
    uploadPdf()

    const positionSelect = await screen.findByLabelText(/01 — Number Location \/ Position/i)
    expect(positionSelect.tagName).toBe('SELECT')
  })
})
