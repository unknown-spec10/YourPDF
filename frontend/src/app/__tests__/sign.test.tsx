import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/sign',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

import SignPage from '../sign/page'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        if (name.toLowerCase() === 'content-type') return 'application/pdf'
        if (name.toLowerCase() === 'content-disposition') {
          return 'attachment; filename="signed_doc.pdf"'
        }
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['pdf'], { type: 'application/pdf' }),
  }
}

function selectPdfFile() {
  const file = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Sign page keyboard and single-pointer placement', () => {
  const OriginalImage = globalThis.Image

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.setItem('yourpdf.signature', TINY_PNG_DATA_URL)
    mocks.pdfPageCount.mockResolvedValue(2)
    mocks.submitJob.mockResolvedValue(pdfResponse())

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: async () => new Blob(['png'], { type: 'image/png' }),
      }),
    )

    class MockImage {
      naturalWidth = 200
      naturalHeight = 80
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        setTimeout(() => this.onload?.(), 0)
      }
    }
    vi.stubGlobal('Image', MockImage)

    URL.createObjectURL = vi.fn(() => 'blob:page-preview')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    localStorage.clear()
    vi.stubGlobal('Image', OriginalImage)
    vi.unstubAllGlobals()
  })

  it('supports keyboard movement, Shift steps, Home/End, +/- resize, numeric controls, and submits updated coordinates', async () => {
    render(<SignPage />)
    selectPdfFile()

    const sigBox = await screen.findByRole('group', { name: /Signature box at 70 percent across/ })
    expect(sigBox).toHaveAttribute('tabindex', '0')
    expect(sigBox).toHaveAttribute('aria-roledescription', 'movable signature')
    expect(document.querySelector('[role="application"]')).toBeNull()

    // Arrow keys nudge by 1%
    fireEvent.keyDown(sigBox, { key: 'ArrowRight' })
    fireEvent.keyDown(sigBox, { key: 'ArrowUp' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(71)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(79)

    // Shift+Arrow nudges by 5%
    fireEvent.keyDown(sigBox, { key: 'ArrowLeft', shiftKey: true })
    fireEvent.keyDown(sigBox, { key: 'ArrowDown', shiftKey: true })
    expect(screen.getByLabelText('X (%)')).toHaveValue(66)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(84)

    // Home/End jump to horizontal edges
    fireEvent.keyDown(sigBox, { key: 'Home' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(0)
    fireEvent.keyDown(sigBox, { key: 'End' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(100)

    // +/- adjust width by 1%
    fireEvent.keyDown(sigBox, { key: '+' })
    fireEvent.keyDown(sigBox, { key: '+' })
    fireEvent.keyDown(sigBox, { key: '-' })
    expect(screen.getByLabelText('Signature width as percent of page width')).toHaveValue('26')

    // Single-pointer numeric inputs and nudge buttons
    fireEvent.change(screen.getByLabelText('X (%)'), { target: { value: '42' } })
    fireEvent.change(screen.getByLabelText('Y (%)'), { target: { value: '55' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move signature left' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move signature up' }))
    expect(screen.getByLabelText('X (%)')).toHaveValue(41)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(54)

    // Live region announces updated coordinates after debounce
    await waitFor(
      () => {
        expect(screen.getByRole('status')).toHaveTextContent(
          /Signature at X 41%, Y 54%, width 26%/,
        )
      },
      { timeout: 1000 },
    )

    // Submit form data contains updated cx, cy, width
    fireEvent.click(screen.getByRole('button', { name: /Sign PDF/ }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, formData] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/sign')
    expect((formData as FormData).get('cx')).toBe('41')
    expect((formData as FormData).get('cy')).toBe('54')
    expect((formData as FormData).get('width')).toBe('26')
  })
})
