import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/resize-image',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import ResizeImagePage from '../resize-image/page'
import { useAppStore } from '@/lib/store'

function imageResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'image/jpeg'
        if (lower === 'content-disposition') return 'attachment; filename="resized_photo.jpg"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['jpg-bytes'], { type: 'image/jpeg' }),
  }
}

async function uploadAndLoadImage(width = 1200, height = 800) {
  const file = new File(['jpg-bytes'], 'product-hero.jpg', { type: 'image/jpeg' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })

  const img = (await screen.findByAltText('Source image preview')) as HTMLImageElement
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width })
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height })
  fireEvent.load(img)
  return { file, img }
}

describe('ResizeImagePage', () => {
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    useAppStore.getState().clearDirtyWorkspace()
    URL.createObjectURL = vi.fn(() => 'blob:resize-preview')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    useAppStore.getState().clearDirtyWorkspace()
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    vi.unstubAllGlobals()
  })

  it('displays source dimensions, couples aspect-locked width and height, and updates live preview readout', async () => {
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1200, 800)

    expect(await screen.findAllByText('1200 × 800 px')).not.toHaveLength(0)

    const widthInput = screen.getByLabelText('Width (px)') as HTMLInputElement
    const heightInput = screen.getByLabelText('Height (px)') as HTMLInputElement

    fireEvent.change(widthInput, { target: { value: '600' } })
    expect(heightInput.value).toBe('400')
    expect(screen.getByText('1200 × 800 → 600 × 400 px')).toBeInTheDocument()

    // Editing height also updates width when locked
    fireEvent.change(heightInput, { target: { value: '200' } })
    expect(widthInput.value).toBe('300')
    expect(screen.getByText('1200 × 800 → 300 × 200 px')).toBeInTheDocument()

    // Unlocking aspect ratio decouples inputs
    const lockCheckbox = screen.getByLabelText('Lock aspect ratio') as HTMLInputElement
    fireEvent.click(lockCheckbox)
    expect(lockCheckbox.checked).toBe(false)

    fireEvent.change(widthInput, { target: { value: '500' } })
    expect(heightInput.value).toBe('200')
    expect(screen.getByText('1200 × 800 → 500 × 200 px')).toBeInTheDocument()
  })

  it('defaults Do not enlarge if smaller to checked and serializes do_not_enlarge on submit', async () => {
    mocks.submitJob.mockResolvedValue(imageResponse())
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1200, 800)

    const noEnlargeCheckbox = screen.getByLabelText('Do not enlarge if smaller') as HTMLInputElement
    expect(noEnlargeCheckbox.checked).toBe(true)

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '600' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resize image' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/image/resize')
    expect(formData.get('width')).toBe('600')
    expect(formData.get('height')).toBe('400')
    expect(formData.get('maintain_aspect')).toBe('true')
    expect(formData.get('do_not_enlarge')).toBe('true')
  })

  it('supports unchecking Do not enlarge if smaller and sends do_not_enlarge=false', async () => {
    mocks.submitJob.mockResolvedValue(imageResponse())
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1200, 800)

    const noEnlargeCheckbox = screen.getByLabelText('Do not enlarge if smaller') as HTMLInputElement
    fireEvent.click(noEnlargeCheckbox)
    expect(noEnlargeCheckbox.checked).toBe(false)

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '2400' } })
    expect(screen.getByText('1200 × 800 → 2400 × 1600 px')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Resize image' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(formData.get('do_not_enlarge')).toBe('false')
  })

  it('provides percentage slider up to 400%, presets up to 200%, synced numeric input up to 1000%, and validates MAX_IMAGE_DIMENSION', async () => {
    mocks.submitJob.mockResolvedValue(imageResponse())
    render(<ResizeImagePage />)
    await uploadAndLoadImage(2000, 1000)

    fireEvent.click(screen.getByRole('button', { name: /By percentage/i }))

    const slider = screen.getByLabelText('Scale') as HTMLInputElement
    expect(slider).toHaveAttribute('max', '400')

    for (const preset of ['25%', '50%', '75%', '100%', '150%', '200%']) {
      expect(screen.getByRole('button', { name: preset })).toBeInTheDocument()
    }

    // Selecting 200% preset updates numeric input and preview readout
    fireEvent.click(screen.getByRole('button', { name: '200%' }))
    const pctInput = screen.getByLabelText('Scale percentage') as HTMLInputElement
    expect(pctInput.value).toBe('200')
    expect(screen.getByText('2000 × 1000 → 4000 × 2000 px')).toBeInTheDocument()

    // Scaling past MAX_IMAGE_DIMENSION (2000 * 500% = 10000 > 8000) shows validation error and disables submit
    fireEvent.change(pctInput, { target: { value: '500' } })
    expect(screen.getByText(/between 1 and 8000 px/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resize image' })).toBeDisabled()

    // Exceeding 1000% shows percentage range validation error
    fireEvent.change(pctInput, { target: { value: '1200' } })
    expect(screen.getByText(/between 1 and 1000%/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resize image' })).toBeDisabled()

    // Valid upscaling percentage submits cleanly
    fireEvent.change(pctInput, { target: { value: '300' } })
    expect(screen.getByText('2000 × 1000 → 6000 × 3000 px')).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: 'Resize image' })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(formData.get('percentage')).toBe('300')
    expect(formData.get('do_not_enlarge')).toBeNull()
  })

  it('blocks pixel-mode targets whose derived dimension exceeds MAX_IMAGE_DIMENSION', async () => {
    mocks.submitJob.mockResolvedValue(imageResponse())
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1000, 2000)

    // Width 8000 is in range, but the aspect-locked height derives to 16000 > 8000.
    // (Uncheck the guard first: with it on, the preview clamps to the source dims instead.)
    fireEvent.click(screen.getByLabelText('Do not enlarge if smaller'))
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '8000' } })
    expect(screen.getByText(/between 1 and 8000 px/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resize image' })).toBeDisabled()
    expect(mocks.submitJob).not.toHaveBeenCalled()
  })

  it('registers dirty state on modified resize inputs, guards reset, and clears on reset or completion', async () => {
    mocks.submitJob.mockResolvedValue(imageResponse())
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1200, 800)

    // Clean default settings -> not dirty
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Modifying doNotEnlarge marks workspace dirty; restoring clears it
    const noEnlargeCheckbox = screen.getByLabelText('Do not enlarge if smaller')
    fireEvent.click(noEnlargeCheckbox)
    expect(useAppStore.getState().dirtyWorkspace).toMatchObject({
      route: '/resize-image',
      toolTitle: 'Resize Image',
      reason: 'edits',
      fileName: 'product-hero.jpg',
    })
    fireEvent.click(noEnlargeCheckbox)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Switching to percentage mode marks workspace dirty and guards Remove file
    fireEvent.click(screen.getByRole('button', { name: /By percentage/i }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/resize-image')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/resize-image')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Re-upload starts clean (mode reset to pixels), editing width marks dirty, completing clears it
    await uploadAndLoadImage(1200, 800)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '600' } })
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/resize-image')

    fireEvent.click(screen.getByRole('button', { name: 'Resize image' }))
    expect(await screen.findByText('Resizing complete')).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
  })

  it('resets edited dimensions and clears dirty state when replacing a file', async () => {
    render(<ResizeImagePage />)
    await uploadAndLoadImage(1200, 800)

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '600' } })
    fireEvent.click(screen.getByRole('button', { name: /By percentage/i }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/resize-image')

    const replaceInput = screen.getByRole('button', { name: 'Replace' })
      .nextElementSibling as HTMLInputElement
    fireEvent.change(replaceInput, {
      target: { files: [new File(['next'], 'next.jpg', { type: 'image/jpeg' })] },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and replace' }))

    expect(await screen.findByLabelText('Width (px)')).toHaveValue(null)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(null)
    expect(screen.getByRole('button', { name: /By pixels/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
  })

})
