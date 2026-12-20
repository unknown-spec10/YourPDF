import { Profiler } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIBRARY_STORAGE_KEY, MAX_PLACEMENTS } from '@/lib/sign'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  encryptedFile: null as File | null,
  retryableFile: null as File | null,
  parseRetryKeys: [] as number[],
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (file: File | null, _onLoaded?: (pageCount: number) => void, reloadKey = 0) => {
    if (!file) {
      return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
    }
    if (file === mocks.retryableFile) {
      mocks.parseRetryKeys.push(reloadKey)
      if (reloadKey === 0) {
        return {
          doc: null,
          pageCount: 0,
          error: 'Invalid PDF structure.',
          isEncrypted: false,
          loading: false,
        }
      }
      return {
        doc: {
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale = 1 }: { scale?: number } = {}) => ({
              width: 500 * scale,
              height: 700 * scale,
              scale,
            }),
            render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
          }),
        },
        pageCount: 1,
        error: null,
        isEncrypted: false,
        loading: false,
      }
    }
    if (file === mocks.encryptedFile) {
      return {
        doc: null,
        pageCount: 0,
        error: 'This PDF is password-protected. Unlock it first before continuing.',
        isEncrypted: true,
        loading: false,
      }
    }
    return {
      doc: null,
      pageCount: 0,
      error: 'Invalid PDF structure.',
      isEncrypted: false,
      loading: false,
    }
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/sign',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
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
    mocks.encryptedFile = null
    mocks.retryableFile = null
    mocks.parseRetryKeys.length = 0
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

  it('skips /pdf-info for encrypted PDFs, disables signing, and unlocks in place', async () => {
    const lockedFile = new File(['%PDF-encrypted'], 'locked.pdf', { type: 'application/pdf' })
    mocks.encryptedFile = lockedFile

    render(<SignPage />)
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [lockedFile], types: ['Files'] } })

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign PDF' })).toBeDisabled()
    expect(mocks.pdfPageCount).not.toHaveBeenCalled()

    mocks.submitJob.mockResolvedValueOnce(pdfResponse())
    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    await waitFor(() => {
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
    })
    const [endpoint] = mocks.submitJob.mock.calls[0] as [string]
    expect(endpoint).toBe('/api/v1/unlock')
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

  it('supports undo and redo via toolbar buttons and keyboard shortcuts, ignoring editable inputs', async () => {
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

    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    const redoBtn = screen.getByRole('button', { name: 'Redo' })
    expect(undoBtn).toBeDisabled()
    expect(redoBtn).toBeDisabled()

    // Place a Text field
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()
    expect(undoBtn).toBeEnabled()
    expect(redoBtn).toBeDisabled()

    // Ctrl+Z inside #field-text-input must NOT trigger workspace undo
    const textInput = screen.getByLabelText('Text') as HTMLInputElement
    textInput.focus()
    fireEvent.keyDown(textInput, { key: 'z', ctrlKey: true })
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()

    // Move focus out of input and delete the field
    textInput.blur()
    fireEvent.click(screen.getByRole('button', { name: 'Delete field' }))
    expect(screen.queryByTestId('placed-field-text')).not.toBeInTheDocument()

    // Undo deletion via toolbar button -> field returns and announces
    fireEvent.click(undoBtn)
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()
    expect(redoBtn).toBeEnabled()
    await waitFor(
      () => {
        const matching = screen
          .getAllByRole('status')
          .filter((el) => /Undid last change/.test(el.textContent ?? ''))
        expect(matching).toHaveLength(1)
      },
      { timeout: 1000 },
    )

    // Redo deletion via Ctrl+Shift+Z -> field removed again
    fireEvent.keyDown(window, { key: 'Z', ctrlKey: true, shiftKey: true })
    expect(screen.queryByTestId('placed-field-text')).not.toBeInTheDocument()

    // Undo deletion via Ctrl+Z -> field returns
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()

    // Redo via Ctrl+Y -> field removed again
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(screen.queryByTestId('placed-field-text')).not.toBeInTheDocument()
    await waitFor(
      () => {
        const matching = screen
          .getAllByRole('status')
          .filter((el) => /Redid change/.test(el.textContent ?? ''))
        expect(matching).toHaveLength(1)
      },
      { timeout: 1000 },
    )
  })

  it('coalesces pointer drag and slider edits into single undo steps and undoes multi-page repeat in one step', async () => {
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

    // Place a Text field at (50%, 50%)
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    const fieldEl = screen.getByTestId('placed-field-text')
    fieldEl.setPointerCapture = vi.fn()

    // Drag across multiple pointerMove events -> single undo step
    fireEvent.pointerDown(fieldEl, { pointerId: 1, clientX: 250, clientY: 350 })
    fireEvent.pointerMove(fieldEl, { pointerId: 1, clientX: 275, clientY: 385 })
    fireEvent.pointerMove(fieldEl, { pointerId: 1, clientX: 300, clientY: 420 })
    fireEvent.pointerUp(fieldEl, { pointerId: 1 })
    expect(screen.getByLabelText('X (%)')).toHaveValue(60)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(60)

    // Slide font size across multiple change events -> single undo step
    const fontSlider = screen.getByLabelText('Font size') as HTMLInputElement
    fireEvent.pointerDown(fontSlider)
    fireEvent.change(fontSlider, { target: { value: '16' } })
    fireEvent.change(fontSlider, { target: { value: '20' } })
    fireEvent.change(fontSlider, { target: { value: '24' } })
    expect(fontSlider.value).toBe('24')

    // Apply bulk repeat onto pages 2-4
    fireEvent.change(screen.getByLabelText('Repeat on pages'), { target: { value: '1-4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(screen.getByText(/4 fields placed/i)).toBeInTheDocument()

    // 1st Undo reverts the entire multi-page repeat back to 1 field
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByText(/1 field placed/i)).toBeInTheDocument()
    expect(fontSlider.value).toBe('24')

    // 2nd Undo reverts the entire coalesced font-size drag back to 12pt
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(fontSlider.value).toBe('12')

    // 3rd Undo reverts the entire coalesced pointer drag back to (50%, 50%)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByLabelText('X (%)')).toHaveValue(50)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(50)

    // 4th Undo removes the placed field
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByTestId('placed-field-text')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()

    // Redo restores step by step
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()
  })

  it('lists placed fields grouped by page in the sidebar, jumps on click, deletes, and jumps to empty text on submit', async () => {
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

    // Place Signature on page 1
    fireEvent.click(stage, { clientX: 250, clientY: 350 })

    // Navigate to page 3 and place a Text field, then clear its text
    const pageInput = screen.getByLabelText('Preview page number')
    fireEvent.change(pageInput, { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.click(stage, { clientX: 200, clientY: 300 })
    const textInput = screen.getByLabelText('Text') as HTMLInputElement
    fireEvent.change(textInput, { target: { value: '' } })

    // Placed fields sidebar shows Page 1 (1) and Page 3 (1) with Empty text badge
    const placedSection = screen.getByTestId('placed-fields-section')
    expect(within(placedSection).getByText('Page 1 (1)')).toBeInTheDocument()
    expect(within(placedSection).getByText('Page 3 (1)')).toBeInTheDocument()
    expect(within(placedSection).getByText('Empty text')).toBeInTheDocument()

    // Clicking the Page 1 Signature row jumps back to page 1 and selects Signature
    fireEvent.click(within(placedSection).getByRole('button', { name: /^Signature$/i }))
    expect(pageInput).toHaveValue(1)
    expect(screen.getByTestId('placed-field-signature')).toBeInTheDocument()

    // Clicking Sign PDF while on page 1 with empty text on page 3 jumps to page 3, selects Text, and focuses #field-text-input
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    expect(await screen.findByText(/Text field on page 3 cannot be empty/i)).toBeInTheDocument()
    expect(pageInput).toHaveValue(3)
    const focusedTextInput = screen.getByLabelText('Text')
    expect(document.activeElement).toBe(focusedTextInput)
    expect(mocks.submitJob).not.toHaveBeenCalled()

    // Quick delete from the Placed fields sidebar removes the Text field
    fireEvent.click(within(placedSection).getByRole('button', { name: 'Delete Text on page 3' }))
    expect(within(placedSection).queryByText('Page 3 (1)')).not.toBeInTheDocument()
    expect(screen.getByText(/1 field placed/i)).toBeInTheDocument()

    // Collapsing and expanding the Placed fields section works
    const toggleBtn = within(placedSection).getByRole('button', { name: /04 — Placed fields/i })
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')
    expect(within(placedSection).queryByText('Page 1 (1)')).not.toBeInTheDocument()
    fireEvent.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')
    expect(within(placedSection).getByText('Page 1 (1)')).toBeInTheDocument()
  })

  it('clears undo and redo history when replacing or removing the PDF', async () => {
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

    // Place two fields and undo once so both past and future are non-empty
    fireEvent.click(stage, { clientX: 200, clientY: 300 })
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Field tools' })).getByRole('button', {
        name: 'Signature',
      }),
    )
    fireEvent.click(stage, { clientX: 300, clientY: 400 })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled()

    // Remove file -> Discard and remove -> drop a new PDF -> history is empty
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    await screen.findByRole('button', { name: /drop/i })
    dropPdf()
    await screen.findByTestId('sign-preview-stage')

    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled()
  })

  it('drags across 20 pointermove events with zero renders or layout reads, previews via rAF transform, and commits once on pointerup', async () => {
    seedSavedSignature()
    const onRender = vi.fn()
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(
        <Profiler id="SignPage" onRender={onRender}>
          <SignPage />
        </Profiler>,
      )
      dropPdf()

      const stage = await screen.findByTestId('sign-preview-stage')
      const rectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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

      // Place a signature at (50%, 50%) -> already selected
      fireEvent.click(stage, { clientX: 250, clientY: 350 })
      const fieldEl = screen.getByTestId('placed-field-signature')
      fieldEl.setPointerCapture = vi.fn()

      rectSpy.mockClear()
      onRender.mockClear()

      // pointerdown caches stage bounds once
      fireEvent.pointerDown(fieldEl, { pointerId: 1, clientX: 250, clientY: 350 })
      expect(rectSpy).toHaveBeenCalledTimes(1)

      rectSpy.mockClear()
      onRender.mockClear()

      // 20 consecutive pointermove events: zero renders, zero getBoundingClientRect reads, single coalesced rAF
      for (let i = 1; i <= 20; i++) {
        fireEvent.pointerMove(fieldEl, {
          pointerId: 1,
          clientX: 250 + i * 5,
          clientY: 350 + i * 7,
        })
      }
      expect(onRender).toHaveBeenCalledTimes(0)
      expect(rectSpy).toHaveBeenCalledTimes(0)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      // Inspector still shows pre-drag coordinates until pointerup
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(50)

      // Flush the single coalesced animation frame -> GPU-composited translate3d applied
      const frame = rafQueue.shift()
      expect(frame).toBeDefined()
      frame!(16)
      expect(fieldEl.style.transform).toBe('translate3d(100px, 140px, 0) translate(-50%, -50%) rotate(0deg)')

      // pointerup clears transient transform and commits once
      fireEvent.pointerUp(fieldEl, { pointerId: 1 })
      expect(onRender).toHaveBeenCalled()
      expect(rectSpy).toHaveBeenCalledTimes(0)
      expect(screen.getByLabelText('X (%)')).toHaveValue(70)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(70)
      expect(fieldEl.style.transform).toBe('translate(-50%, -50%) rotate(0deg)')

      // Ctrl+Z restores exact pre-drag position in a single step
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(50)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('resizes signature, checkmark, and text fields with inline DOM previews and single pointerup commit/undo', async () => {
    seedSavedSignature()
    const onRender = vi.fn()
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(
        <Profiler id="SignPage" onRender={onRender}>
          <SignPage />
        </Profiler>,
      )
      dropPdf()

      const stage = await screen.findByTestId('sign-preview-stage')
      const rectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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

      // 1. Signature resize (clamped [6, 60] to 1dp): start width 24%
      fireEvent.click(stage, { clientX: 250, clientY: 350 })
      const sigEl = screen.getByTestId('placed-field-signature')
      const sigHandle = screen.getByRole('slider', { name: 'Resize signature' })
      sigHandle.setPointerCapture = vi.fn()

      rectSpy.mockClear()
      fireEvent.pointerDown(sigHandle, { pointerId: 1, clientX: 250, clientY: 350 })
      expect(rectSpy).toHaveBeenCalledTimes(1)
      rectSpy.mockClear()
      onRender.mockClear()

      // Drag +250px (+50% -> 74% clamped to 60%)
      fireEvent.pointerMove(sigHandle, { pointerId: 1, clientX: 350, clientY: 350 })
      fireEvent.pointerMove(sigHandle, { pointerId: 1, clientX: 500, clientY: 350 })
      expect(onRender).toHaveBeenCalledTimes(0)
      expect(rectSpy).toHaveBeenCalledTimes(0)
      rafQueue.shift()!(16)
      expect(sigEl.style.width).toBe('60%')

      fireEvent.pointerUp(sigHandle, { pointerId: 1 })
      expect(onRender).toHaveBeenCalled()
      expect(screen.getByLabelText('Width')).toHaveValue('60')

      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByLabelText('Width')).toHaveValue('24')

      // 2. Checkmark resize (clamped [2, 15] to 1dp): start width 3.5%
      fireEvent.click(screen.getByRole('button', { name: 'Checkmark' }))
      fireEvent.click(stage, { clientX: 200, clientY: 300 })
      const checkEl = screen.getByTestId('placed-field-checkmark')
      const checkHandle = screen.getByRole('slider', { name: 'Resize checkmark' })
      checkHandle.setPointerCapture = vi.fn()

      fireEvent.pointerDown(checkHandle, { pointerId: 2, clientX: 200, clientY: 300 })
      rectSpy.mockClear()
      onRender.mockClear()

      // +23px on 500px stage = +4.6% -> 3.5 + 4.6 = 8.1%
      fireEvent.pointerMove(checkHandle, { pointerId: 2, clientX: 223, clientY: 300 })
      expect(onRender).toHaveBeenCalledTimes(0)
      expect(rectSpy).toHaveBeenCalledTimes(0)
      rafQueue.shift()!(16)
      expect(checkEl.style.width).toBe('8.1%')

      fireEvent.pointerUp(checkHandle, { pointerId: 2 })
      expect(onRender).toHaveBeenCalled()
      expect(checkHandle).toHaveAttribute('aria-valuenow', '8.1')
      expect(checkEl.style.width).toBe('8.1%')

      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(checkHandle).toHaveAttribute('aria-valuenow', '3.5')
      expect(checkEl.style.width).toBe('3.5%')

      // 3. Text resize (clamped [8, 36] integer): start fontSize 12pt
      fireEvent.click(screen.getByRole('button', { name: 'Text' }))
      fireEvent.click(stage, { clientX: 150, clientY: 250 })
      const textEl = screen.getByTestId('placed-field-text')
      const textSpan = textEl.querySelector('span') as HTMLSpanElement
      const textHandle = screen.getByRole('slider', { name: 'Resize text' })
      textHandle.setPointerCapture = vi.fn()

      fireEvent.pointerDown(textHandle, { pointerId: 3, clientX: 150, clientY: 250 })
      rectSpy.mockClear()
      onRender.mockClear()

      // +100px on 500px stage = +20% * 0.5 = +10pt -> 22pt
      fireEvent.pointerMove(textHandle, { pointerId: 3, clientX: 250, clientY: 250 })
      expect(onRender).toHaveBeenCalledTimes(0)
      expect(rectSpy).toHaveBeenCalledTimes(0)
      rafQueue.shift()!(16)
      expect(textSpan.style.fontSize).toBe(`${(22 / 612) * 100}cqw`)

      fireEvent.pointerUp(textHandle, { pointerId: 3 })
      expect(onRender).toHaveBeenCalled()
      expect(screen.getByLabelText('Font size')).toHaveValue('22')

      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByLabelText('Font size')).toHaveValue('12')
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('drags a rotated field along screen axes without drift and restores visual state on pointercancel', async () => {
    seedSavedSignature()
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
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
      // Rotate field to 90 degrees
      const rotationInput = screen.getByLabelText('Rotation (°)')
      fireEvent.change(rotationInput, { target: { value: '90' } })

      const fieldEl = screen.getByTestId('placed-field-signature')
      fieldEl.setPointerCapture = vi.fn()
      expect(fieldEl.style.transform).toBe('translate(-50%, -50%) rotate(90deg)')

      // Drag rotated field +50px right, +70px down -> (+10%, +10%)
      fireEvent.pointerDown(fieldEl, { pointerId: 1, clientX: 250, clientY: 350 })
      fireEvent.pointerMove(fieldEl, { pointerId: 1, clientX: 300, clientY: 420 })
      rafQueue.shift()!(16)
      // Translation delta must precede rotate(90deg)
      expect(fieldEl.style.transform).toBe('translate3d(50px, 70px, 0) translate(-50%, -50%) rotate(90deg)')

      // Commit on pointerup -> exact screen-axis coordinates (60%, 60%) and clean transform
      fireEvent.pointerUp(fieldEl, { pointerId: 1 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(60)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(60)
      expect(fieldEl.style.transform).toBe('translate(-50%, -50%) rotate(90deg)')

      // Now start another drag and fire pointercancel mid-drag
      fireEvent.pointerDown(fieldEl, { pointerId: 2, clientX: 300, clientY: 420 })
      fireEvent.pointerMove(fieldEl, { pointerId: 2, clientX: 400, clientY: 560 })
      rafQueue.shift()!(16)
      expect(fieldEl.style.transform).toBe('translate3d(100px, 140px, 0) translate(-50%, -50%) rotate(90deg)')

      // Schedule one more pending frame before pointercancel to verify cancelAnimationFrame
      fireEvent.pointerMove(fieldEl, { pointerId: 2, clientX: 410, clientY: 570 })
      fireEvent.pointerCancel(fieldEl, { pointerId: 2 })
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(fieldEl.style.transform).toBe('translate(-50%, -50%) rotate(90deg)')
      expect(screen.getByLabelText('X (%)')).toHaveValue(60)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(60)

      // Undo should revert the committed drag back to (50%, 50%), proving pointercancel added no history entry
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(50)

      // Tapping a field without moving should not add an undo entry
      fireEvent.pointerDown(fieldEl, { pointerId: 3, clientX: 250, clientY: 350 })
      fireEvent.pointerUp(fieldEl, { pointerId: 3 })
      // Next undo reverts the rotation change (90 -> 0), not a no-op drag
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByLabelText('Rotation (°)')).toHaveValue(0)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('ignores foreign pointer events and refreshes cached stage bounds on window resize mid-drag', async () => {
    seedSavedSignature()
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(<SignPage />)
      dropPdf()

      const stage = await screen.findByTestId('sign-preview-stage')
      const rectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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
      const fieldEl = screen.getByTestId('placed-field-signature')
      fieldEl.setPointerCapture = vi.fn()

      // Start drag with pointer 1
      fireEvent.pointerDown(fieldEl, { pointerId: 1, clientX: 250, clientY: 350 })

      // Foreign pointer move/up/cancel must not affect the active drag
      fireEvent.pointerMove(fieldEl, { pointerId: 9, clientX: 350, clientY: 420 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      fireEvent.pointerCancel(fieldEl, { pointerId: 9 })
      fireEvent.pointerUp(fieldEl, { pointerId: 9 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      // Still mid-drag for pointer 1: layout resize now doubles the stage width
      rectSpy.mockReturnValue({
        left: 0,
        top: 0,
        width: 1000,
        height: 700,
        right: 1000,
        bottom: 700,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })
      fireEvent(window, new Event('resize'))

      // +100px on the new 1000px stage = +10%, not +20%
      fireEvent.pointerMove(fieldEl, { pointerId: 1, clientX: 350, clientY: 420 })
      while (rafQueue.length > 0) rafQueue.shift()!(16)
      expect(fieldEl.style.transform).toBe('translate3d(100px, 70px, 0) translate(-50%, -50%) rotate(0deg)')

      // Foreign pointerup still ignored; pointer 1 commits against refreshed bounds
      fireEvent.pointerUp(fieldEl, { pointerId: 9 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(50)
      fireEvent.pointerUp(fieldEl, { pointerId: 1 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(60)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(60)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('performs zero SignPage renders and zero getBoundingClientRect reads during pointermove with MAX_PLACEMENTS (100) fields', async () => {
    seedSavedSignature()
    const onRender = vi.fn()
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(
        <Profiler id="SignPage" onRender={onRender}>
          <SignPage />
        </Profiler>,
      )
      dropPdf()

      const stage = await screen.findByTestId('sign-preview-stage')
      const rectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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

      // Place MAX_PLACEMENTS (100) signature fields on page 1
      const signatureToolBtn = screen.getByRole('button', { name: 'Signature' })
      for (let i = 0; i < MAX_PLACEMENTS; i++) {
        if (i > 0) fireEvent.click(signatureToolBtn)
        fireEvent.click(stage, {
          clientX: 50 + (i % 10) * 40,
          clientY: 50 + Math.floor(i / 10) * 60,
        })
      }
      const placed = screen.getAllByTestId('placed-field-signature')
      expect(placed).toHaveLength(MAX_PLACEMENTS)

      // Drag the last (already-selected) field across 20 pointermove events
      const target = placed[MAX_PLACEMENTS - 1]
      target.setPointerCapture = vi.fn()

      rectSpy.mockClear()
      fireEvent.pointerDown(target, { pointerId: 1, clientX: 410, clientY: 590 })
      expect(rectSpy).toHaveBeenCalledTimes(1)

      rectSpy.mockClear()
      onRender.mockClear()

      for (let step = 1; step <= 20; step++) {
        fireEvent.pointerMove(target, {
          pointerId: 1,
          clientX: 410 - step * 5,
          clientY: 590 - step * 7,
        })
        while (rafQueue.length > 0) {
          rafQueue.shift()!(step * 16)
        }
      }

      expect(onRender).toHaveBeenCalledTimes(0)
      expect(rectSpy).toHaveBeenCalledTimes(0)

      // Single commit on pointerup
      fireEvent.pointerUp(target, { pointerId: 1 })
      expect(onRender).toHaveBeenCalled()
      expect(rectSpy).toHaveBeenCalledTimes(0)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  }, 30_000)

  it('toggles armed tools off, exposes a Select cursor button, and disarms after placement so empty canvas clicks deselect', async () => {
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

    const selectBtn = screen.getByRole('button', { name: 'Select' })
    const signatureBtn = screen.getByRole('button', { name: 'Signature' })
    const dateBtn = screen.getByRole('button', { name: 'Date' })

    // Signature starts armed -> clicking Signature again disarms it and activates Select
    expect(signatureBtn).toHaveAttribute('aria-pressed', 'true')
    expect(selectBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(signatureBtn)
    expect(signatureBtn).toHaveAttribute('aria-pressed', 'false')
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true')
    expect(stage).toHaveClass('cursor-default')

    // Arm Date, place it on the stage -> Date auto-disarms and Select becomes active
    fireEvent.click(dateBtn)
    expect(dateBtn).toHaveAttribute('aria-pressed', 'true')
    expect(stage).toHaveClass('cursor-crosshair')

    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    expect(screen.getAllByTestId('placed-field-date')).toHaveLength(1)
    expect(dateBtn).toHaveAttribute('aria-pressed', 'false')
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Date text')).toBeInTheDocument()

    // Clicking empty canvas clears selection instead of stamping a duplicate
    fireEvent.click(stage, { clientX: 100, clientY: 100 })
    expect(screen.getAllByTestId('placed-field-date')).toHaveLength(1)
    expect(screen.queryByLabelText('Date text')).not.toBeInTheDocument()

    // Clicking Select explicitly disarms an armed tool
    fireEvent.click(dateBtn)
    expect(dateBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(selectBtn)
    expect(dateBtn).toHaveAttribute('aria-pressed', 'false')
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true')
  })

  it('handles Escape in priority order: close studio, then disarm tool, then clear selected field', async () => {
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

    // Place a Date field (selected), then arm Text, then open the Signature Studio
    fireEvent.click(screen.getByRole('button', { name: 'Date' }))
    fireEvent.click(stage, { clientX: 250, clientY: 350 })
    expect(screen.getByLabelText('Date text')).toBeInTheDocument()

    const textBtn = screen.getByRole('button', { name: 'Text' })
    fireEvent.click(textBtn)
    expect(textBtn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '+ New' }))
    expect(screen.getByRole('tab', { name: 'Draw' })).toBeInTheDocument()

    // 1st Escape: closes studio only; Text stays armed and Date stays selected
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('tab', { name: 'Draw' })).not.toBeInTheDocument()
    expect(textBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Date text')).toBeInTheDocument()

    // Escape inside the editable Date field is ignored.
    const dateInput = screen.getByLabelText('Date text')
    dateInput.focus()
    fireEvent.keyDown(dateInput, { key: 'Escape' })
    expect(textBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Date text')).toBeInTheDocument()

    // 2nd Escape (outside the field): disarms Text tool; Date stays selected
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(textBtn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Date text')).toBeInTheDocument()

    // 3rd Escape: clears selected field
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByLabelText('Date text')).not.toBeInTheDocument()
  })

  it('renders Retry and Replace file actions on pageError fallback and recovers when Retry succeeds', async () => {
    seedSavedSignature()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500, blob: async () => new Blob() })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        blob: async () => new Blob(['png'], { type: 'image/png' }),
      })
    global.fetch = fetchMock as unknown as typeof fetch

    render(<SignPage />)
    dropPdf()

    // Initial server fallback fails -> pageError panel renders with Retry and Replace file
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const errorMsg = await screen.findByText(/Invalid PDF structure/i)
    const alert = errorMsg.closest('[role="alert"]') as HTMLElement
    expect(alert).not.toBeNull()
    expect(within(alert).queryByRole('button')).toBeNull()
    const retryBtn = screen.getByRole('button', { name: 'Retry' })
    const replaceBtn = screen.getByRole('button', { name: 'Replace file' })
    expect(retryBtn).toBeInTheDocument()
    expect(replaceBtn).toBeInTheDocument()

    // Clicking Retry re-attempts rendering and succeeds
    fireEvent.click(retryBtn)
    expect(await screen.findByTestId('sign-preview-stage')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Verify Replace file resets the workspace back to the dropzone when in error state
    fetchMock.mockResolvedValue({ ok: false, status: 500, blob: async () => new Blob() })
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    dropPdf()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const errorMsg2 = await screen.findByText(/Invalid PDF structure/i)
    const alert2 = errorMsg2.closest('[role="alert"]') as HTMLElement
    expect(within(alert2).queryByRole('button')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Replace file' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })

  it('retries local PDF.js parsing on Retry before using the server fallback', async () => {
    seedSavedSignature()
    const retryableFile = new File(['%PDF-broken'], 'recoverable.pdf', {
      type: 'application/pdf',
    })
    mocks.retryableFile = retryableFile
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500, blob: async () => new Blob() })
    global.fetch = fetchMock as unknown as typeof fetch

    render(<SignPage />)
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [retryableFile], types: ['Files'] } })

    const errorMsg = await screen.findByText(/Invalid PDF structure/i)
    expect(errorMsg.closest('[role="alert"]')).not.toBeNull()
    expect(mocks.parseRetryKeys[0]).toBe(0)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByTestId('sign-preview-stage')).toBeInTheDocument()
    expect(mocks.parseRetryKeys.at(-1)).toBe(1)
    // Local parse recovered, so the server-image fallback is not requested again.
    expect(fetchMock).toHaveBeenCalledTimes(1)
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

    // All interactive mobile quick-bar buttons include focus-visible rings
    const quickBar = screen.getByTestId('sign-mobile-quick-bar')
    for (const button of within(quickBar).getAllByRole('button')) {
      expect(button).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-accent')
    }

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

  it('provides Undo/Redo in mobileQuickBar and opens the settings sheet focusing #field-text-input on empty text submit', async () => {
    seedSavedSignature()

    render(<SignPage />)
    dropPdf()

    const stage = await screen.findByTestId('sign-preview-stage')
    mockStageRect(stage)

    const mobileHistory = screen.getByTestId('sign-mobile-history-controls')
    const mobileUndo = within(mobileHistory).getByRole('button', { name: 'Undo' })
    const mobileRedo = within(mobileHistory).getByRole('button', { name: 'Redo' })
    expect(mobileUndo).toBeDisabled()
    expect(mobileRedo).toBeDisabled()

    // Place a Text field on page 1, then undo and redo via mobileQuickBar
    fireEvent.click(within(screen.getByTestId('sign-mobile-quick-bar')).getByRole('button', { name: 'Text' }))
    fireEvent.click(stage, { clientX: 180, clientY: 250 })
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()
    expect(mobileUndo).toBeEnabled()

    fireEvent.click(mobileUndo)
    expect(screen.queryByTestId('placed-field-text')).not.toBeInTheDocument()
    expect(mobileRedo).toBeEnabled()

    fireEvent.click(mobileRedo)
    expect(screen.getByTestId('placed-field-text')).toBeInTheDocument()

    // Clear the Text field inside the sheet, close sheet, then submit -> sheet opens and focuses #field-text-input
    const sheet = screen.getByTestId('mobile-settings-sheet')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(sheet).toHaveAttribute('open')
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: '' } })
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')

    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    expect(await screen.findByText(/Text field on page 1 cannot be empty/i)).toBeInTheDocument()
    expect(sheet).toHaveAttribute('open')
    expect(document.activeElement).toBe(screen.getByLabelText('Text'))
  })
})
