import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  lastPreviewProps: null as Record<string, unknown> | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/rotate-image',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/tool/ImageSourcePreview', () => ({
  default: (props: Record<string, unknown>) => {
    mocks.lastPreviewProps = props
    return <div data-testid="image-source-preview" />
  },
}))

import RotateImagePage from '../rotate-image/page'
import { useAppStore } from '@/lib/store'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeBinaryResponse(contentType: string, filename: string) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['rotated-bytes'], { type: contentType }),
  }
}

describe('RotateImagePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.lastPreviewProps = null
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    useAppStore.getState().clearDirtyWorkspace()
    URL.createObjectURL = vi.fn(() => 'blob:rotate-result')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    useAppStore.getState().clearDirtyWorkspace()
    vi.unstubAllGlobals()
  })

  it('enables submission at 0 degrees when Flip Vertical is toggled and sends flip_vertical=true', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makeBinaryResponse>>
    >(async () => makeBinaryResponse('image/png', 'rotated_photo.png'))
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])

    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Select a rotation or flip/i })).toBeDisabled()
    expect(screen.queryByRole('group', { name: 'Corner fill' })).toBeNull()

    const flipV = screen.getByRole('button', { name: /Flip vertical/i })
    fireEvent.click(flipV)
    expect(flipV).toHaveAttribute('aria-pressed', 'true')
    expect(mocks.lastPreviewProps).toMatchObject({
      rotation: 0,
      flipHorizontal: false,
      flipVertical: true,
    })

    const submitBtn = screen.getByRole('button', { name: 'Apply transform' })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain('/api/v1/image/rotate')
    const form = init?.body as FormData
    expect(form.get('angle')).toBe('0')
    expect(form.get('flip_horizontal')).toBe('false')
    expect(form.get('flip_vertical')).toBe('true')
  })

  it('updates live preview for custom angle + horizontal flip, shows conditional corner fill, and resets', async () => {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<ReturnType<typeof makeBinaryResponse>>
    >(async () => makeBinaryResponse('image/jpeg', 'rotated_horizon.jpg'))
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([new File(['jpg'], 'horizon.jpg', { type: 'image/jpeg' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()

    // Flip horizontal
    fireEvent.click(screen.getByRole('button', { name: /Flip horizontal/i }))

    // Adjust slider to -7
    const slider = screen.getByLabelText('Custom angle slider')
    fireEvent.change(slider, { target: { value: '-7' } })

    expect(screen.getByLabelText('Custom angle in degrees')).toHaveValue(-7)
    // Corner fill should now be visible and default to White for JPEG
    const whiteBtn = screen.getByRole('button', { name: 'White' })
    expect(whiteBtn).toHaveAttribute('aria-pressed', 'true')
    expect(mocks.lastPreviewProps).toMatchObject({
      rotation: -7,
      flipHorizontal: true,
      flipVertical: false,
      cornerFill: 'white',
    })

    // Switch corner fill to Black
    fireEvent.click(screen.getByRole('button', { name: 'Black' }))
    expect(mocks.lastPreviewProps).toMatchObject({ cornerFill: 'black' })

    // Submit and check FormData
    fireEvent.click(screen.getByRole('button', { name: 'Apply transform' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const form = fetchMock.mock.calls[0]?.[1]?.body as FormData
    expect(form.get('angle')).toBe('-7')
    expect(form.get('flip_horizontal')).toBe('true')
    expect(form.get('flip_vertical')).toBe('false')
    expect(form.get('background_color')).toBe('black')
  })

  it('resets angle and flip toggles when clicking Reset', async () => {
    render(<RotateImagePage />)
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Flip horizontal/i }))
    fireEvent.change(screen.getByLabelText('Custom angle in degrees'), { target: { value: '15' } })
    expect(screen.getByRole('button', { name: 'Transparent' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByLabelText('Custom angle in degrees')).toHaveValue(0)
    expect(screen.getByRole('button', { name: /Flip horizontal/i })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(screen.queryByRole('group', { name: 'Corner fill' })).toBeNull()
    expect(screen.getByRole('button', { name: /Select a rotation or flip/i })).toBeDisabled()
  })

  it('forwards angle, flip flags, and corner fill in batch mode', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('image/png', `rotated_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Flip horizontal/i }))
    fireEvent.change(screen.getByLabelText('Custom angle slider'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: 'Black' }))

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/image/rotate')
      const form = init?.body as FormData
      expect(form.get('angle')).toBe('12')
      expect(form.get('flip_horizontal')).toBe('true')
      expect(form.get('flip_vertical')).toBe('false')
      expect(form.get('background_color')).toBe('black')
    }
  })

  it('applies each file format default corner fill in batch mode until the user chooses one', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse(
        file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
        `rotated_${file.name}`,
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([
      new File(['j'], 'opaque.jpg', { type: 'image/jpeg' }),
      new File(['p'], 'alpha.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Custom angle slider'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    const colorsByFile = new Map<string, FormDataEntryValue | null>()
    for (const [, init] of fetchMock.mock.calls) {
      const form = init?.body as FormData
      const file = form.get('file') as File
      colorsByFile.set(file.name, form.get('background_color'))
    }
    expect(colorsByFile.get('opaque.jpg')).toBe('white')
    expect(colorsByFile.get('alpha.png')).toBe('transparent')
  })

  it('registers dirty state on transform edits, guards reset, and clears on reset or completion', async () => {
    const fetchMock = vi.fn(async () =>
      makeBinaryResponse('image/png', 'rotated_photo.png'),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()

    // Clean defaults: not dirty and Remove file works without confirmation
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Apply rotation -> dirty workspace registered
    fireEvent.click(screen.getByRole('button', { name: /Rotate right/i }))
    expect(useAppStore.getState().dirtyWorkspace).toMatchObject({
      route: '/rotate-image',
      toolTitle: 'Rotate Image',
      reason: 'edits',
      fileName: 'photo.png',
    })

    // Resetting transform back to defaults clears dirty state
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Re-apply flip -> Remove file opens discard dialog; confirming clears dirty state
    fireEvent.click(screen.getByRole('button', { name: /Flip horizontal/i }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/rotate-image')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/rotate-image')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Re-load, edit, and complete job -> dirty state clears when done
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Rotate left/i }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/rotate-image')

    fireEvent.click(screen.getByRole('button', { name: 'Apply transform' }))
    expect(await screen.findByText('Transform complete')).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
  })

  it('resets the edited transform and clears dirty state when replacing a file', async () => {
    render(<RotateImagePage />)
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Rotate right/i }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/rotate-image')

    const replaceInput = screen.getByRole('button', { name: 'Replace' })
      .nextElementSibling as HTMLInputElement
    fireEvent.change(replaceInput, {
      target: { files: [new File(['png'], 'next.png', { type: 'image/png' })] },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and replace' }))

    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()
    expect(screen.getByLabelText('Custom angle in degrees')).toHaveValue(0)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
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
      render(<RotateImagePage />)
      dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])

      const quickBar = await screen.findByTestId('rotate-image-mobile-quick-bar')
      expect(screen.getByTestId('image-source-preview')).toBeInTheDocument()
      expect(screen.queryByLabelText('Custom angle in degrees')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Transform settings' })
      expect(settingsBtn).toBeInTheDocument()

      const resetBtn = within(quickBar).getByRole('button', { name: 'Reset' })
      expect(resetBtn).toBeDisabled()
      expect(within(quickBar).getByTestId('rotate-image-mobile-summary')).toHaveTextContent('0°')

      fireEvent.click(within(quickBar).getByRole('button', { name: '+90°' }))
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Flip H' }))
      expect(within(quickBar).getByRole('button', { name: 'Flip H' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('rotate-image-mobile-summary')).toHaveTextContent(
        'Flipped H · 90°',
      )
      expect(resetBtn).toBeEnabled()
      expect(within(bottomBar).getByRole('button', { name: 'Apply transform' })).toBeEnabled()

      // Open MobileSettingsSheet and verify shared state is synced
      fireEvent.click(settingsBtn)
      const dialog = screen.getByRole('dialog', { name: 'Transform settings' })
      expect(within(dialog).getByLabelText('Custom angle in degrees')).toHaveValue(90)
      expect(within(dialog).getByRole('button', { name: /Flip horizontal/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      )

      // Escape dismisses MobileSettingsSheet
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'Transform settings' })).not.toBeInTheDocument()

      // Reset from quick bar returns to 0°
      fireEvent.click(resetBtn)
      expect(within(quickBar).getByTestId('rotate-image-mobile-summary')).toHaveTextContent('0°')
      expect(resetBtn).toBeDisabled()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

})
