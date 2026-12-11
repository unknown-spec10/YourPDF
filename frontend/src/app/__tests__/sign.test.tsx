import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pdfPageCount: vi.fn(),
  submitJob: vi.fn(),
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/sign',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    pdfPageCount: mocks.pdfPageCount,
    submitJob: mocks.submitJob,
  }
})

import SignPage from '../sign/page'

const MOCK_SIGNATURE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function selectFile() {
  const file = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
  // Drop on the hidden file input and let the event bubble to the DropZone root.
  // (Not [role="presentation"]: #8 removes that role from the DropZone root.)
  const input = document.querySelector('input[type="file"]') as HTMLElement
  fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Sign page', () => {
  const originalImage = globalThis.Image

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.setItem('yourpdf.signature', MOCK_SIGNATURE_DATA_URL)
    mocks.pdfPageCount.mockResolvedValue(2)
    URL.createObjectURL = vi.fn(() => 'blob:page-preview')
    URL.revokeObjectURL = vi.fn()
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
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', MockImage)
  })

  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
    globalThis.Image = originalImage
  })

  it('renders the signature resize handle as a focusable 24px slider and resizes with arrow keys clamped to 5-90%', async () => {
    render(<SignPage />)
    selectFile()

    const resizeButton = await screen.findByRole('slider', { name: 'Resize signature' })
    expect(resizeButton.tagName).toBe('BUTTON')
    expect(resizeButton).toHaveAttribute('type', 'button')
    expect(resizeButton).toHaveAttribute('aria-valuemin', '5')
    expect(resizeButton).toHaveAttribute('aria-valuemax', '90')
    expect(resizeButton).toHaveAttribute('aria-valuenow', '25')
    expect(resizeButton).toHaveAttribute('aria-valuetext', '25% of page width')
    expect(resizeButton).toHaveClass('h-6', 'w-6', 'min-h-6', 'min-w-6', '-bottom-3', '-right-3')

    resizeButton.focus()
    expect(resizeButton).toHaveFocus()

    const widthSlider = screen.getByLabelText('Signature width as percent of page width') as HTMLInputElement
    expect(widthSlider.value).toBe('25')

    const rightEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    resizeButton.dispatchEvent(rightEvent)
    expect(rightEvent.defaultPrevented).toBe(true)
    await waitFor(() => expect(widthSlider.value).toBe('26'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowUp' })
    await waitFor(() => expect(widthSlider.value).toBe('27'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowLeft' })
    await waitFor(() => expect(widthSlider.value).toBe('26'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowDown' })
    await waitFor(() => expect(widthSlider.value).toBe('25'))

    // Clamp at lower bound (5%)
    fireEvent.change(widthSlider, { target: { value: '5' } })
    await waitFor(() => expect(widthSlider.value).toBe('5'))
    fireEvent.keyDown(resizeButton, { key: 'ArrowLeft' })
    expect(widthSlider.value).toBe('5')

    // Clamp at upper bound (90%)
    fireEvent.change(widthSlider, { target: { value: '90' } })
    await waitFor(() => expect(widthSlider.value).toBe('90'))
    fireEvent.keyDown(resizeButton, { key: 'ArrowRight' })
    expect(widthSlider.value).toBe('90')

    // APG slider keys: Home/End jump to min/max, PageDown steps by 10, and
    // aria-valuenow tracks the mirrored width slider.
    fireEvent.keyDown(resizeButton, { key: 'Home' })
    await waitFor(() => expect(widthSlider.value).toBe('5'))
    expect(resizeButton).toHaveAttribute('aria-valuenow', '5')
    fireEvent.keyDown(resizeButton, { key: 'End' })
    await waitFor(() => expect(widthSlider.value).toBe('90'))
    fireEvent.keyDown(resizeButton, { key: 'PageDown' })
    await waitFor(() => expect(widthSlider.value).toBe('80'))
    expect(resizeButton).toHaveAttribute('aria-valuetext', '80% of page width')
  })
})
