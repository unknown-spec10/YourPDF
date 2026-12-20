import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  getDocument: vi.fn(),
  forceEncryptedPageCount: false,
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('@/components/pdf/usePdfDocument', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/pdf/usePdfDocument')>()
  return {
    ...actual,
    usePdfPageCount: (source: Parameters<typeof actual.usePdfPageCount>[0], file?: File | null) => {
      const result = actual.usePdfPageCount(source, file)
      if (mocks.forceEncryptedPageCount && source) {
        return { ...result, pageCount: null, loading: false, isEncrypted: true }
      }
      return result
    },
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/watermark',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({
    onClick,
    buttonAriaLabel,
    children,
  }: {
    onClick?: () => void
    buttonAriaLabel?: string
    children?: React.ReactNode
  }) => (
    <div data-testid="mock-pdf-first-page">
      <button type="button" aria-label={buttonAriaLabel} onClick={onClick}>
        Preview
      </button>
      {children}
    </div>
  ),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="mock-pdf-page-preview" />,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div data-testid="mock-pdf-preview-modal" />,
}))

vi.mock('@/components/tool/ZoomDialog', () => ({
  default: ({
    open,
    title,
    children,
  }: {
    open: boolean
    title: string
    children: React.ReactNode
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}))

import WatermarkPage from '../watermark/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makePdfResponse(filename = 'watermarked_contract.pdf') {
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
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4-watermarked'], { type: 'application/pdf' }),
  }
}

describe('WatermarkPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.forceEncryptedPageCount = false
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('submits text watermark with PDF-specific layer, pages range, color, and mosaic tiling', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makePdfResponse>>
    >(async () => makePdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])

    const submitBtn = await screen.findByRole('button', { name: 'Add Watermark' })
    // Default text is empty -> submit disabled
    expect(submitBtn).toBeDisabled()
    // Default rotation is 45°
    expect(screen.getByText('45°')).toBeInTheDocument()

    // Enter text, select Red color, Below content layer, pages 1-3, Mosaic (Tile)
    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: 'CONFIDENTIAL' },
    })
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Red' }))
    fireEvent.click(screen.getByRole('button', { name: 'Below content' }))
    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), {
      target: { value: '1-3' },
    })
    fireEvent.click(screen.getByRole('switch', { name: 'Mosaic (Tile)' }))

    fireEvent.click(submitBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain('/api/v1/watermark')
    const form = init?.body as FormData
    expect((form.get('file') as File).name).toBe('contract.pdf')
    expect(form.get('text')).toBe('CONFIDENTIAL')
    expect(form.get('color')).toBe('red')
    expect(form.get('opacity')).toBe('0.3')
    expect(form.get('rotation')).toBe('45')
    expect(form.get('font_size')).toBe('48')
    expect(form.get('pages')).toBe('1-3')
    expect(form.get('layer')).toBe('below')
    expect(form.get('tile')).toBe('true')
    expect(form.get('image')).toBeNull()
  })

  it('submits selected font family, italic style, and custom hex color in Text mode', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makePdfResponse>>
    >(async () => makePdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])

    const submitBtn = await screen.findByRole('button', { name: 'Add Watermark' })
    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: 'CONFIDENTIAL' },
    })
    // PDF page defaults to non-bold, so Times + Italic resolves to Times-Italic.
    fireEvent.change(screen.getByLabelText('Font'), { target: { value: 'times' } })
    fireEvent.click(screen.getByRole('button', { name: 'Italic' }))
    fireEvent.change(screen.getByLabelText('Hex color code'), { target: { value: '#1e3a8a' } })

    fireEvent.click(submitBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [, init] = fetchMock.mock.calls[0]
    const form = init?.body as FormData
    expect(form.get('font_name')).toBe('Times-Italic')
    expect(form.get('color')).toBe('#1E3A8A')
  })

  it('validates logo uploads and page ranges, and submits image mode FormData', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makePdfResponse>>
    >(async () => makePdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })])

    const submitBtn = await screen.findByRole('button', { name: 'Add Watermark' })

    // Switch to Image mode
    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    expect(submitBtn).toBeDisabled()

    const logoInput = screen.getByLabelText('Upload watermark image')

    // Reject unsupported type
    fireEvent.change(logoInput, {
      target: { files: [new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' })] },
    })
    expect(screen.getByText('Please select a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image.')).toBeInTheDocument()

    // Reject > 5 MB
    fireEvent.change(logoInput, {
      target: {
        files: [
          new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' }),
        ],
      },
    })
    expect(screen.getByText('Watermark image must be 5 MB or smaller.')).toBeInTheDocument()

    // Accept valid PNG logo
    fireEvent.change(logoInput, {
      target: { files: [new File(['png'], 'company-logo.png', { type: 'image/png' })] },
    })
    expect(screen.getByText('company-logo.png')).toBeInTheDocument()

    // Out-of-range pages disables submit once page count (5) loads
    await waitFor(() => expect(screen.getByText('5 pages')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), {
      target: { value: '10-12' },
    })
    expect(submitBtn).toBeDisabled()

    // Valid range re-enables submit
    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), {
      target: { value: '2, 4' },
    })
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Top Right' }))
    fireEvent.change(screen.getByLabelText(/Image Size/i), { target: { value: '0.4' } })
    fireEvent.click(submitBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [, init] = fetchMock.mock.calls[0]
    const form = init?.body as FormData
    expect((form.get('image') as File).name).toBe('company-logo.png')
    expect(form.get('image_scale')).toBe('0.4')
    expect(form.get('position')).toBe('top-right')
    expect(form.get('pages')).toBe('2, 4')
    expect(form.get('layer')).toBe('over')
    expect(form.get('tile')).toBe('false')
    expect(form.get('text')).toBeNull()
  })

  it('sends watermark parameters including layer and pages for every file in batch mode', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makePdfResponse(`watermarked_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkPage />)
    dropFiles([
      new File(['%PDF-1.4'], 'one.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'two.pdf', { type: 'application/pdf' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(processBtn).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: 'INTERNAL' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Below content' }))
    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), {
      target: { value: '1' },
    })
    expect(processBtn).not.toBeDisabled()

    fireEvent.click(processBtn)

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/watermark')
      const form = init?.body as FormData
      expect(form.get('text')).toBe('INTERNAL')
      expect(form.get('layer')).toBe('below')
      expect(form.get('pages')).toBe('1')
      expect(form.get('rotation')).toBe('45')
    }
  })

  it('guards Remove, Replace, and beforeunload when watermark settings, layer, or pages are modified, and clears on reset or completion', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makePdfResponse>>
    >(async () => makePdfResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])
    await screen.findByText('contract.pdf')

    // Clean defaults: beforeunload not prevented and Remove file resets immediately
    const cleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanUnload)
    expect(cleanUnload.defaultPrevented).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Re-load and test layer change -> dirty guard activates, restoring clears it
    dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])
    await screen.findByText('contract.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Below content' }))
    const layerDirtyUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(layerDirtyUnload)
    expect(layerDirtyUnload.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Over content' }))
    const layerCleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(layerCleanUnload)
    expect(layerCleanUnload.defaultPrevented).toBe(false)

    // Test pages change -> dirty guard activates, restoring 'all' clears it
    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), { target: { value: '1-2' } })
    const pagesDirtyUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(pagesDirtyUnload)
    expect(pagesDirtyUnload.defaultPrevented).toBe(true)

    fireEvent.change(screen.getByLabelText(/Pages to stamp/i), { target: { value: 'all' } })
    const pagesCleanUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(pagesCleanUnload)
    expect(pagesCleanUnload.defaultPrevented).toBe(false)

    // Edit watermark text -> Remove and Replace prompt
    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: 'CONFIDENTIAL' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(
      -1,
    ) as HTMLInputElement
    fireEvent.change(replaceInput, {
      target: { files: [new File(['%PDF-1.4'], 'other.pdf', { type: 'application/pdf' })] },
    })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Replacing contract\.pdf with other\.pdf will discard your unsaved changes in Watermark PDF\./,
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    // Submitting and completing clears the dirty guard
    fireEvent.click(screen.getByRole('button', { name: 'Add Watermark' }))
    expect(await screen.findByText('Watermark Added!')).toBeInTheDocument()

    const doneUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(doneUnload)
    expect(doneUnload.defaultPrevented).toBe(false)
  })

  it('uses canvas-first layout with mobileQuickBar and MobileSettingsSheet on mobile viewports', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    try {
      render(<WatermarkPage />)
      dropFiles([new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })])

      const quickBar = await screen.findByTestId('watermark-mobile-quick-bar')
      expect(screen.getByText(/02 — Watermark preview/i)).toBeInTheDocument()
      expect(screen.queryByLabelText('Watermark text')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Watermark settings' })
      expect(settingsBtn).toBeInTheDocument()

      expect(within(quickBar).getByRole('button', { name: 'Text' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByRole('button', { name: 'Mosaic' })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      expect(within(quickBar).getByTestId('watermark-mobile-summary')).toHaveTextContent(
        'Center · 30%',
      )

      // Initial text mode with empty text shows text-entry hint and does not auto-open sheet
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      expect(within(bottomBar).getByRole('button', { name: 'Add Watermark' })).toBeDisabled()
      expect(
        within(bottomBar).getByText('Enter watermark text in Watermark settings.'),
      ).toBeInTheDocument()

      // Toggle Mosaic from quick bar
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Mosaic' }))
      expect(within(quickBar).getByRole('button', { name: 'Mosaic' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('watermark-mobile-summary')).toHaveTextContent(
        'Mosaic · 30%',
      )

      // Tapping Image with no uploaded logo switches mode and auto-opens Watermark settings
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Image' }))
      expect(within(quickBar).getByRole('button', { name: 'Image' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      const dialog = screen.getByRole('dialog', { name: 'Watermark settings' })
      expect(within(dialog).getByRole('button', { name: 'Image' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )

      // Dismissing without uploading a logo keeps submit disabled and shows image-upload hint
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      expect(within(bottomBar).getByRole('button', { name: 'Add Watermark' })).toBeDisabled()
      expect(
        within(bottomBar).getByText('Upload a watermark image in Watermark settings.'),
      ).toBeInTheDocument()
      expect(
        screen.getByText(/Open Watermark settings to upload a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image/i),
      ).toBeInTheDocument()

      // Re-open settings, upload a valid logo -> hint clears and submit enables
      fireEvent.click(settingsBtn)
      const reopenedDialog = screen.getByRole('dialog', { name: 'Watermark settings' })
      fireEvent.change(within(reopenedDialog).getByLabelText('Upload watermark image'), {
        target: { files: [new File(['png'], 'brand-logo.png', { type: 'image/png' })] },
      })
      fireEvent.keyDown(reopenedDialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      expect(
        within(bottomBar).queryByText('Upload a watermark image in Watermark settings.'),
      ).not.toBeInTheDocument()
      expect(within(bottomBar).getByRole('button', { name: 'Add Watermark' })).not.toBeDisabled()

      // Switching to Text and back to Image after a logo is uploaded does not reopen the sheet
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Text' }))
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Image' }))
      expect(within(quickBar).getByRole('button', { name: 'Image' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('preserves encrypted PDF unlock submitHint over missing watermark content hints', async () => {
    mocks.forceEncryptedPageCount = true

    render(<WatermarkPage />)
    dropFiles([new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })])

    expect(
      await screen.findByText('Unlock this PDF first before adding a watermark.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Enter watermark text in Watermark settings.'),
    ).not.toBeInTheDocument()

    // Switching to Image mode with no logo still prioritizes the unlock hint
    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    expect(
      screen.getByText('Unlock this PDF first before adding a watermark.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Upload a watermark image in Watermark settings.'),
    ).not.toBeInTheDocument()
  })
})
