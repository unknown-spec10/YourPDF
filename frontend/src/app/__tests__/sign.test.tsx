import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIBRARY_STORAGE_KEY } from '@/lib/sign'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/sign',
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

import SignPage from '../sign/page'

const SAMPLE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="signed_contract.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function dropPdf() {
  const file = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

function seedSavedSignature() {
  localStorage.setItem(
    LIBRARY_STORAGE_KEY,
    JSON.stringify([
      {
        id: 'saved_1',
        kind: 'signature',
        label: 'Alex Morgan',
        dataUrl: SAMPLE_PNG,
        aspect: 3,
        color: '#1E3A8A',
      },
    ]),
  )
}

describe('Sign PDF multi-field workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.pdfPageCount.mockResolvedValue(4)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:page-preview')
    URL.revokeObjectURL = vi.fn()
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: async () => new Blob(['png'], { type: 'image/png' }),
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('keeps saved library ready without opening the studio on PDF upload', async () => {
    seedSavedSignature()

    render(<SignPage />)
    dropPdf()

    expect(await screen.findByText('Alex Morgan')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Draw' })).not.toBeInTheDocument()
  })

  it('supports click-to-place, rejects reversed repeat range 5-2, and submits placements', async () => {
    seedSavedSignature()

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 700,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Click to place armed saved signature
    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    expect(screen.getByTestId('placed-field-signature')).toBeInTheDocument()

    // Reversed range 5-2 shows inline validation error
    const repeatInput = screen.getByLabelText('Repeat on pages')
    fireEvent.change(repeatInput, { target: { value: '5-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const repeatError = await screen.findByText(/start page exceeds end page/i)
    expect(repeatError).toHaveAttribute('role', 'alert')

    // Place a Date field with crimson ink
    fireEvent.click(screen.getByRole('button', { name: 'Date' }))
    fireEvent.click(stage, { clientX: 350, clientY: 500 })
    expect(screen.getByTestId('placed-field-date')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Crimson red ink' }))

    // Submit
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))

    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/sign')
    const placements = JSON.parse(String(formData.get('placements')))
    expect(placements).toHaveLength(2)
    expect(placements[0].type).toBe('signature')
    expect(placements[0].cx).toBeCloseTo(50, 0)
    expect(placements[0].cy).toBeCloseTo(50, 0)
    expect(placements[1].type).toBe('date')
    expect(placements[1].color).toBe('#B91C1C')
  })

  it('supports keyboard movement, Shift steps, Home/End, +/- resize, numeric controls, and submits updated coordinates', async () => {
    seedSavedSignature()

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 700,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Place a signature at (50%, 50%) with default width 24%
    fireEvent.click(stage, { clientX: 250, clientY: 350 })

    const sigBox = screen.getByTestId('placed-field-signature')
    expect(sigBox).toHaveAttribute('role', 'group')
    expect(sigBox).toHaveAttribute('tabindex', '0')
    expect(sigBox).toHaveAttribute('aria-roledescription', 'movable signature')
    expect(document.querySelector('[role="application"]')).toBeNull()

    fireEvent.focus(sigBox)

    // Arrow keys nudge by 1%
    fireEvent.keyDown(sigBox, { key: 'ArrowRight' })
    fireEvent.keyDown(sigBox, { key: 'ArrowUp' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(51)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(49)

    // Shift+Arrow nudges by 5%
    fireEvent.keyDown(sigBox, { key: 'ArrowLeft', shiftKey: true })
    fireEvent.keyDown(sigBox, { key: 'ArrowDown', shiftKey: true })
    expect(screen.getByLabelText('X (%)')).toHaveValue(46)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(54)

    // Home/End jump to horizontal edges
    fireEvent.keyDown(sigBox, { key: 'Home' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(0)
    fireEvent.keyDown(sigBox, { key: 'End' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(100)

    // +/- adjust width by 1% (24 + 1 + 1 - 1 = 25)
    fireEvent.keyDown(sigBox, { key: '+' })
    fireEvent.keyDown(sigBox, { key: '+' })
    fireEvent.keyDown(sigBox, { key: '-' })
    expect(screen.getByLabelText('Width')).toHaveValue('25')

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
        const matchingStatus = screen
          .getAllByRole('status')
          .filter((el) => /Signature at X 41%, Y 54%, width 25%/.test(el.textContent ?? ''))
        expect(matchingStatus).toHaveLength(1)
      },
      { timeout: 1000 },
    )

    // Submit form data contains updated cx, cy, width in placements JSON
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))

    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/sign')
    const placements = JSON.parse(String(formData.get('placements')))
    expect(placements).toHaveLength(1)
    expect(placements[0].cx).toBe(41)
    expect(placements[0].cy).toBe(54)
    expect(placements[0].width).toBe(25)
  })

  it('renders the signature resize handle as a focusable 24px slider and resizes with keyboard keys clamped to 6-60%', async () => {
    localStorage.setItem(
      LIBRARY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'saved_1',
          kind: 'signature',
          label: 'Alex Morgan',
          dataUrl: SAMPLE_PNG,
          aspect: 3,
          color: '#1E3A8A',
        },
      ]),
    )

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 700,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    fireEvent.click(stage, { clientX: 250, clientY: 350 })

    const resizeButton = await screen.findByRole('slider', { name: 'Resize signature' })
    expect(resizeButton.tagName).toBe('BUTTON')
    expect(resizeButton).toHaveAttribute('type', 'button')
    expect(resizeButton).toHaveAttribute('aria-valuemin', '6')
    expect(resizeButton).toHaveAttribute('aria-valuemax', '60')
    expect(resizeButton).toHaveAttribute('aria-valuenow', '24')
    expect(resizeButton).toHaveAttribute('aria-valuetext', '24% of page width')
    expect(resizeButton).toHaveClass('h-6', 'w-6', 'min-h-6', 'min-w-6', '-bottom-3', '-right-3')

    resizeButton.focus()
    expect(resizeButton).toHaveFocus()

    const widthSlider = screen.getByLabelText('Width') as HTMLInputElement
    expect(widthSlider.value).toBe('24')

    const rightEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    resizeButton.dispatchEvent(rightEvent)
    expect(rightEvent.defaultPrevented).toBe(true)
    await waitFor(() => expect(widthSlider.value).toBe('25'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowUp' })
    await waitFor(() => expect(widthSlider.value).toBe('26'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowLeft' })
    await waitFor(() => expect(widthSlider.value).toBe('25'))

    fireEvent.keyDown(resizeButton, { key: 'ArrowDown' })
    await waitFor(() => expect(widthSlider.value).toBe('24'))

    // Clamp at lower bound (6%)
    fireEvent.keyDown(resizeButton, { key: 'Home' })
    await waitFor(() => expect(widthSlider.value).toBe('6'))
    expect(resizeButton).toHaveAttribute('aria-valuenow', '6')
    fireEvent.keyDown(resizeButton, { key: 'ArrowLeft' })
    expect(widthSlider.value).toBe('6')

    // Clamp at upper bound (60%)
    fireEvent.keyDown(resizeButton, { key: 'End' })
    await waitFor(() => expect(widthSlider.value).toBe('60'))
    expect(resizeButton).toHaveAttribute('aria-valuenow', '60')
    fireEvent.keyDown(resizeButton, { key: 'ArrowRight' })
    expect(widthSlider.value).toBe('60')

    // PageDown steps by 10%
    fireEvent.keyDown(resizeButton, { key: 'PageDown' })
    await waitFor(() => expect(widthSlider.value).toBe('50'))
    expect(resizeButton).toHaveAttribute('aria-valuetext', '50% of page width')
  })

  it('closes the signature panel on Escape without wiping the PDF and confirms Remove file when fields are placed', async () => {
    render(<SignPage />)
    dropPdf()

    await screen.findByTestId('sign-preview-stage')

    // Open signature studio panel
    const newBtn = screen.getByRole('button', { name: '+ New' })
    fireEvent.click(newBtn)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()

    // Pressing Escape closes the studio panel and keeps the PDF intact
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.getByTestId('sign-preview-stage')).toBeInTheDocument()

    // Pressing Escape again on the workspace does not wipe the PDF
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('sign-preview-stage')).toBeInTheDocument()

    // Place a Date field to make workspace dirty
    fireEvent.click(screen.getByRole('button', { name: 'Date' }))
    const stage = screen.getByTestId('sign-preview-stage')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 700,
      right: 500,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    expect(await screen.findByText(/1 field placed/i)).toBeInTheDocument()

    // Clicking Remove file opens ConfirmDialog with safe focus on Keep editing
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    const keepBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepBtn)

    // Keep editing preserves the PDF and placed field
    fireEvent.click(keepBtn)
    expect(screen.getByText(/1 field placed/i)).toBeInTheDocument()

    // Discard and remove clears the workspace
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })
})

function stubMobileViewport(matches: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('1023px') ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
}

function mockStageRect(stage: HTMLElement) {
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 360,
    height: 504,
    right: 360,
    bottom: 504,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
}

describe('Sign PDF mobile viewport workflows (< 1024px)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.pdfPageCount.mockResolvedValue(3)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:page-preview')
    URL.revokeObjectURL = vi.fn()
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: async () => new Blob(['png'], { type: 'image/png' }),
    }) as unknown as typeof fetch

    stubMobileViewport(true)

    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
    document.body.style.overflow = ''
  })

  it('opens the Signatures mobile sheet on Signature/Initials/stage tap when library is empty and auto-closes on save', async () => {
    // Mock canvas + Image decoding so TypeStudio can save a real signature asset in jsdom
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4)
        // Mark one opaque pixel so trimmedDataURL finds a bounding box
        const idx = (10 * w + 10) * 4
        data[idx + 3] = 255
        return { data, width: w, height: h } as ImageData
      },
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(SAMPLE_PNG)

    class MockImage {
      naturalWidth = 180
      naturalHeight = 60
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', MockImage)

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    mockStageRect(stage)

    // Sticky bottom bar shows "Signatures" next to "Sign PDF"
    expect(screen.getByRole('button', { name: 'Signatures' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign PDF' })).toBeInTheDocument()

    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).not.toHaveAttribute('open')

    // Tapping Signature in mobileQuickBar with empty library opens the sheet with the studio active
    fireEvent.click(screen.getByRole('button', { name: 'Signature' }))
    expect(sheet).toHaveAttribute('open')
    expect(screen.getByRole('tab', { name: 'Draw' })).toBeInTheDocument()

    // Close the sheet and verify tapping Initials also opens it
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')

    fireEvent.click(screen.getByRole('button', { name: /Initials/i }))
    expect(sheet).toHaveAttribute('open')
    expect(screen.getByRole('tab', { name: 'Type' })).toBeInTheDocument()

    // Close again and verify tapping the PDF stage with armed Signature/Initials opens the sheet
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')

    fireEvent.click(stage, { clientX: 180, clientY: 250 })
    expect(sheet).toHaveAttribute('open')
    expect(screen.getByRole('tab', { name: 'Type' })).toBeInTheDocument()

    // Switch to Type tab, enter initials, and save -> sheet auto-closes and arms asset
    fireEvent.click(screen.getByRole('tab', { name: 'Type' }))
    const nameInput = screen.getByLabelText('Initials')
    fireEvent.change(nameInput, { target: { value: 'AM' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save initials' }))

    await waitFor(() => {
      expect(sheet).not.toHaveAttribute('open')
    })

    // Next tap on the PDF stage places the newly armed initials immediately
    fireEvent.click(stage, { clientX: 180, clientY: 250 })
    expect(screen.getByTestId('placed-field-initials')).toBeInTheDocument()
  })

  it('reveals inline Edit and Delete actions for selected fields and provides touch-visible 36px saved signature delete button', async () => {
    seedSavedSignature()

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    mockStageRect(stage)

    // No inline field actions before a field is selected
    expect(screen.queryByTestId('sign-mobile-field-actions')).not.toBeInTheDocument()

    // Place a saved signature on the stage
    fireEvent.click(stage, { clientX: 180, clientY: 250 })
    expect(screen.getByTestId('placed-field-signature')).toBeInTheDocument()

    // Inline field action strip appears with label, Edit, and Delete
    const actionBar = screen.getByTestId('sign-mobile-field-actions')
    expect(actionBar).toHaveTextContent('Signature selected')
    const editBtn = screen.getByRole('button', { name: 'Edit' })
    const deleteBtn = screen.getByRole('button', { name: 'Delete' })
    expect(editBtn).toBeInTheDocument()
    expect(deleteBtn).toBeInTheDocument()

    // Tapping Edit opens MobileSettingsSheet and focuses the Selected field section
    const sheet = screen.getByTestId('mobile-settings-sheet')
    fireEvent.click(editBtn)
    expect(sheet).toHaveAttribute('open')
    const selectedSection = screen.getByTestId('selected-field-section')
    expect(selectedSection).toBeInTheDocument()
    expect(document.activeElement).toBe(selectedSection)

    // Inside the open Signatures sheet, saved signature remove button is touch-visible (>= 36px)
    const removeSavedBtn = screen.getByRole('button', { name: 'Remove saved Alex Morgan' })
    expect(removeSavedBtn).toHaveClass('h-9', 'w-9', 'opacity-100')

    // Selecting a saved asset closes the mobile sheet
    fireEvent.click(screen.getByTitle(/Click to arm Alex Morgan/i))
    expect(sheet).not.toHaveAttribute('open')

    // Tapping inline Delete removes the placed field and announces removal
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByTestId('placed-field-signature')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sign-mobile-field-actions')).not.toBeInTheDocument()

    await waitFor(
      () => {
        const matchingStatus = screen
          .getAllByRole('status')
          .filter((el) => /Signature removed/.test(el.textContent ?? ''))
        expect(matchingStatus).toHaveLength(1)
      },
      { timeout: 1000 },
    )
  })
})
