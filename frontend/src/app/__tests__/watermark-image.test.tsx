import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/watermark-image',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

import WatermarkImagePage from '../watermark-image/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeImageResponse(filename = 'watermarked_photo.png') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'image/png'
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['watermarked-bytes'], { type: 'image/png' }),
  }
}

describe('WatermarkImagePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('toggles between Text and Image modes, validates logo uploads, and submits logo FormData', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makeImageResponse>>
    >(async () => makeImageResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkImagePage />)
    dropFiles([new File(['photo'], 'product-photo.jpg', { type: 'image/jpeg' })])

    const applyBtn = await screen.findByRole('button', { name: 'Apply watermark' })
    expect(applyBtn).not.toBeDisabled()

    // Switch to Image mode -> disabled until logo is uploaded
    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    expect(applyBtn).toBeDisabled()

    const logoInput = screen.getByLabelText('Upload watermark image')

    // Reject unsupported extension
    const badFile = new File(['<svg/>'], 'vector.svg', { type: 'image/svg+xml' })
    fireEvent.change(logoInput, { target: { files: [badFile] } })
    expect(
      screen.getByText('Please select a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image.'),
    ).toBeInTheDocument()
    expect(applyBtn).toBeDisabled()

    // Reject file > 5 MB
    const hugeFile = new File([new Uint8Array(5 * 1024 * 1024 + 10)], 'huge.png', {
      type: 'image/png',
    })
    fireEvent.change(logoInput, { target: { files: [hugeFile] } })
    expect(screen.getByText('Watermark image must be 5 MB or smaller.')).toBeInTheDocument()
    expect(applyBtn).toBeDisabled()

    // Accept valid PNG logo
    const logoFile = new File(['png-bytes'], 'acme-logo.png', { type: 'image/png' })
    fireEvent.change(logoInput, { target: { files: [logoFile] } })
    expect(screen.getByText('acme-logo.png')).toBeInTheDocument()
    expect(applyBtn).not.toBeDisabled()

    // Select Bottom Right, set Opacity 40%, Rotation -15°, Image Size 30%
    fireEvent.click(screen.getByRole('button', { name: 'Bottom Right' }))
    fireEvent.change(screen.getByLabelText(/Opacity/i), { target: { value: '0.4' } })
    fireEvent.change(screen.getByLabelText(/Rotation/i), { target: { value: '-15' } })
    fireEvent.change(screen.getByLabelText(/Image Size/i), { target: { value: '0.3' } })

    fireEvent.click(applyBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain('/api/v1/image/watermark')
    const form = init?.body as FormData
    expect((form.get('image') as File).name).toBe('acme-logo.png')
    expect(form.get('image_scale')).toBe('0.3')
    expect(form.get('opacity')).toBe('0.4')
    expect(form.get('rotation')).toBe('-15')
    expect(form.get('position')).toBe('bottom-right')
    expect(form.get('tile')).toBe('false')
    expect(form.get('text')).toBeNull()
  })

  it('supports Remove logo action and Text mode with White color, Font Size, Rotation, and Mosaic (Tile)', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makeImageResponse>>
    >(async () => makeImageResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkImagePage />)
    dropFiles([new File(['photo'], 'proof.png', { type: 'image/png' })])

    // Verify Remove logo clears file and disables submit
    fireEvent.click(await screen.findByRole('button', { name: 'Image' }))
    const logoInput = screen.getByLabelText('Upload watermark image')
    fireEvent.change(logoInput, {
      target: { files: [new File(['png'], 'mark.png', { type: 'image/png' })] },
    })
    expect(screen.getByText('mark.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.queryByText('mark.png')).toBeNull()
    expect(screen.getByRole('button', { name: 'Apply watermark' })).toBeDisabled()

    // Switch back to Text mode
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: '© 2026 Studio' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'White' }))
    fireEvent.change(screen.getByLabelText(/Rotation/i), { target: { value: '-45' } })
    fireEvent.change(screen.getByLabelText(/Font Size/i), { target: { value: '64' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Mosaic (Tile)' }))

    fireEvent.click(screen.getByRole('button', { name: 'Apply watermark' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [, init] = fetchMock.mock.calls[0]
    const form = init?.body as FormData
    expect(form.get('text')).toBe('© 2026 Studio')
    expect(form.get('color')).toBe('white')
    expect(form.get('rotation')).toBe('-45')
    expect(form.get('font_size')).toBe('64')
    expect(form.get('tile')).toBe('true')
    expect(form.get('image')).toBeNull()
  })

  it('sends logo and watermark parameters for every file in batch mode', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeImageResponse(`watermarked_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkImagePage />)
    dropFiles([
      new File(['a'], 'one.png', { type: 'image/png' }),
      new File(['b'], 'two.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(processBtn).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Upload watermark image'), {
      target: { files: [new File(['logo'], 'brand.webp', { type: 'image/webp' })] },
    })
    expect(processBtn).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Top Left' }))
    fireEvent.change(screen.getByLabelText(/Rotation/i), { target: { value: '15' } })
    fireEvent.click(processBtn)

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchMock.mock.calls) {
      const form = init?.body as FormData
      expect((form.get('image') as File).name).toBe('brand.webp')
      expect(form.get('image_scale')).toBe('0.25')
      expect(form.get('rotation')).toBe('15')
      expect(form.get('position')).toBe('top-left')
      expect(form.get('tile')).toBe('false')
    }
  })

  it('submits selected font family, bold/italic style, and custom hex color in Text mode', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makeImageResponse>>
    >(async () => makeImageResponse())
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkImagePage />)
    dropFiles([new File(['photo'], 'brand.png', { type: 'image/png' })])

    const applyBtn = await screen.findByRole('button', { name: 'Apply watermark' })
    fireEvent.change(screen.getByLabelText('Font'), { target: { value: 'times' } })
    fireEvent.click(screen.getByRole('button', { name: 'Italic' }))
    fireEvent.change(screen.getByLabelText('Hex color code'), { target: { value: '#1e3a8a' } })

    fireEvent.click(applyBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [, init] = fetchMock.mock.calls[0]
    const form = init?.body as FormData
    expect(form.get('font_name')).toBe('Times-BoldItalic')
    expect(form.get('color')).toBe('#1E3A8A')
  })

  it('allows immediate removal when settings are default, and guards Replace, Remove file, and beforeunload after edits', async () => {
    render(<WatermarkImagePage />)
    dropFiles([new File(['photo'], 'hero-banner.png', { type: 'image/png' })])

    await screen.findByText('hero-banner.png')

    // Clean defaults: beforeunload not prevented and Remove file resets immediately
    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Re-load and edit watermark text -> dirty state activates
    dropFiles([new File(['photo'], 'hero-banner.png', { type: 'image/png' })])
    await screen.findByText('hero-banner.png')

    fireEvent.change(screen.getByLabelText('Watermark text'), {
      target: { value: 'Confidential Draft' },
    })

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    // Replace opens ConfirmDialog naming current and incoming files
    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(-1) as HTMLInputElement
    const incoming = new File(['next'], 'product-shot.png', { type: 'image/png' })
    fireEvent.change(replaceInput, { target: { files: [incoming] } })

    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Replacing hero-banner\.png with product-shot\.png will discard your unsaved changes in Watermark Image\./,
      ),
    ).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByText('hero-banner.png')).toBeInTheDocument()

    fireEvent.change(replaceInput, { target: { files: [incoming] } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(await screen.findByText('product-shot.png')).toBeInTheDocument()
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
      render(<WatermarkImagePage />)
      dropFiles([new File(['photo'], 'hero-banner.png', { type: 'image/png' })])

      const quickBar = await screen.findByTestId('watermark-image-mobile-quick-bar')
      expect(screen.getByText('Live preview')).toBeInTheDocument()
      expect(screen.queryByLabelText('Watermark text')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Watermark settings' })
      expect(settingsBtn).toBeInTheDocument()

      expect(within(quickBar).getByRole('button', { name: 'Text' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('watermark-image-mobile-summary')).toHaveTextContent(
        'Center · 30%',
      )

      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      expect(within(bottomBar).getByRole('button', { name: 'Apply watermark' })).not.toBeDisabled()

      fireEvent.click(within(quickBar).getByRole('button', { name: 'Mosaic' }))
      expect(within(quickBar).getByRole('button', { name: 'Mosaic' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('watermark-image-mobile-summary')).toHaveTextContent(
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
      expect(within(bottomBar).getByRole('button', { name: 'Apply watermark' })).toBeDisabled()
      expect(
        within(bottomBar).getByText('Upload a watermark image in Watermark settings.'),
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
      expect(within(bottomBar).getByRole('button', { name: 'Apply watermark' })).not.toBeDisabled()

      // Switching to Text and back to Image after a logo is uploaded does not reopen the sheet
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Text' }))
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Image' }))
      expect(within(quickBar).getByRole('button', { name: 'Image' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(screen.queryByRole('dialog', { name: 'Watermark settings' })).not.toBeInTheDocument()

      // Clearing watermark text in Text mode shows text-entry hint in mobile bottom bar
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Text' }))
      fireEvent.click(settingsBtn)
      const textDialog = screen.getByRole('dialog', { name: 'Watermark settings' })
      fireEvent.change(within(textDialog).getByLabelText('Watermark text'), {
        target: { value: '' },
      })
      fireEvent.keyDown(textDialog, { key: 'Escape' })
      expect(within(bottomBar).getByRole('button', { name: 'Apply watermark' })).toBeDisabled()
      expect(
        within(bottomBar).getByText('Enter watermark text in Watermark settings.'),
      ).toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })
})
