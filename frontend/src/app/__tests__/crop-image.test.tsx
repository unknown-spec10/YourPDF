import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Crop, PercentCrop, PixelCrop } from 'react-image-crop'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  latestOnChange: null as ((pixelCrop: PixelCrop, percentCrop?: PercentCrop) => void) | null,
  latestCrop: undefined as Crop | undefined,
  latestAspect: undefined as number | undefined,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/crop-image',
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
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('react-image-crop', () => ({
  default: ({
    crop,
    aspect,
    onChange,
    children,
    className,
  }: {
    crop?: Crop
    aspect?: number
    onChange: (pixelCrop: PixelCrop, percentCrop?: PercentCrop) => void
    children?: React.ReactNode
    className?: string
  }) => {
    mocks.latestCrop = crop
    mocks.latestAspect = aspect
    mocks.latestOnChange = onChange
    return (
      <div data-testid="react-crop" className={`ReactCrop ${className ?? ''}`}>
        {children}
      </div>
    )
  },
}))

vi.mock('@/hooks/useObjectUrl', () => ({
  useObjectUrl: (file: File | null) => (file ? 'blob:mock-image' : null),
}))

import CropImagePage from '../crop-image/page'

function imageResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'image/png'
        if (lower === 'content-disposition') return 'attachment; filename="cropped_photo.png"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
  }
}

async function uploadAndLoadImage({
  naturalWidth,
  naturalHeight,
  renderedWidth,
  renderedHeight,
}: {
  naturalWidth: number
  naturalHeight: number
  renderedWidth: number
  renderedHeight: number
}) {
  const file = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })

  const img = (await screen.findByAltText('Source image to crop')) as HTMLImageElement
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: naturalWidth })
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: naturalHeight })
  Object.defineProperty(img, 'width', { configurable: true, value: renderedWidth })
  Object.defineProperty(img, 'height', { configurable: true, value: renderedHeight })
  Object.defineProperty(img, 'clientWidth', { configurable: true, value: renderedWidth })
  Object.defineProperty(img, 'clientHeight', { configurable: true, value: renderedHeight })
  img.getBoundingClientRect = vi.fn(
    () =>
      ({
        width: renderedWidth,
        height: renderedHeight,
        top: 0,
        left: 0,
        right: renderedWidth,
        bottom: renderedHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
  )

  fireEvent.load(img)
  await screen.findByText(`${naturalWidth} × ${naturalHeight} px source`)
  return { file, img }
}

describe('CropImagePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.latestOnChange = null
    mocks.latestCrop = undefined
    mocks.latestAspect = undefined
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(imageResponse())
    URL.createObjectURL = vi.fn(() => 'blob:photo')
    URL.revokeObjectURL = vi.fn()
  })

  it('preserves crop size across drags on a high-resolution scaled image using percentCrop', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 2400,
      naturalHeight: 1600,
      renderedWidth: 998,
      renderedHeight: 665,
    })

    // Initial selection is 80% x 80% => 1920 x 1280 px
    expect(screen.getByText('1920 × 1280 px')).toBeInTheDocument()

    // Simulate dragging 15 rendered CSS pixels right and down across multiple frames
    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: 115, y: 81.5, width: 798.4, height: 532 },
        { unit: '%', x: 11.5, y: 12.25, width: 80, height: 80 },
      )
    })
    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: 130, y: 96.5, width: 798.4, height: 532 },
        { unit: '%', x: 13, y: 14.5, width: 80, height: 80 },
      )
    })

    // Selection must remain 80% x 80% (1920 x 1280 px) instead of collapsing
    expect(mocks.latestCrop).toEqual({
      unit: '%',
      x: 13,
      y: 14.5,
      width: 80,
      height: 80,
    })
    expect(screen.getByText('1920 × 1280 px')).toBeInTheDocument()
  })

  it('normalizes pixel-unit fallback crops using rendered image dimensions', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 2400,
      naturalHeight: 1600,
      renderedWidth: 1000,
      renderedHeight: 500,
    })

    // Fallback: only pixelCrop is provided (no percentCrop)
    act(() => {
      mocks.latestOnChange?.({ unit: 'px', x: 100, y: 50, width: 500, height: 250 })
    })

    // Divided by rendered 1000x500 => 10%, 10%, 50%, 50% (not divided by natural 2400x1600)
    expect(mocks.latestCrop).toEqual({
      unit: '%',
      x: 10,
      y: 10,
      width: 50,
      height: 50,
    })
    expect(screen.getByText('1200 × 800 px')).toBeInTheDocument()
  })

  it('keeps previous crop state without NaN when rendered dimensions are zero during px fallback', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 2400,
      naturalHeight: 1600,
      renderedWidth: 0,
      renderedHeight: 0,
    })

    const previousCrop = { ...mocks.latestCrop }

    act(() => {
      mocks.latestOnChange?.({ unit: 'px', x: 100, y: 50, width: 500, height: 250 })
    })

    expect(mocks.latestCrop).toEqual(previousCrop)
    expect(Number.isNaN(mocks.latestCrop?.x)).toBe(false)
    expect(Number.isNaN(mocks.latestCrop?.width)).toBe(false)
  })

  it('clamps out-of-bounds percentage crops to 0..100', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 2400,
      naturalHeight: 1600,
      renderedWidth: 998,
      renderedHeight: 665,
    })

    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: -20, y: 400, width: 1200, height: 400 },
        { unit: '%', x: -5, y: 80, width: 120, height: 40 },
      )
    })

    expect(mocks.latestCrop).toEqual({
      unit: '%',
      x: 0,
      y: 60,
      width: 100,
      height: 40,
    })
  })

  it('submits natural-pixel coordinates to /api/image/crop', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 2400,
      naturalHeight: 1600,
      renderedWidth: 998,
      renderedHeight: 665,
    })

    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: 249.5, y: 166.25, width: 499, height: 332.5 },
        { unit: '%', x: 25, y: 25, width: 50, height: 50 },
      )
    })

    fireEvent.click(screen.getByRole('button', { name: 'Crop and save image' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/image/crop')
    expect((form as FormData).get('file')).toBeInstanceOf(File)
    expect((form as FormData).get('x')).toBe('600')
    expect((form as FormData).get('y')).toBe('400')
    expect((form as FormData).get('width')).toBe('1200')
    expect((form as FormData).get('height')).toBe('800')
  })

  it('clamps rounded natural-pixel bounds when crop.x + crop.width equals 100 on odd dimensions', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage({
      naturalWidth: 101,
      naturalHeight: 101,
      renderedWidth: 101,
      renderedHeight: 101,
    })

    // 50% of 101 rounds to 51; without clamping, 51 + 51 = 102 > 101 would abort submission
    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: 50.5, y: 50.5, width: 50.5, height: 50.5 },
        { unit: '%', x: 50, y: 50, width: 50, height: 50 },
      )
    })

    fireEvent.click(screen.getByRole('button', { name: 'Crop and save image' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/image/crop')
    const x = Number((form as FormData).get('x'))
    const y = Number((form as FormData).get('y'))
    const width = Number((form as FormData).get('width'))
    const height = Number((form as FormData).get('height'))
    expect(x).toBe(51)
    expect(y).toBe(51)
    expect(width).toBe(50)
    expect(height).toBe(50)
    expect(x + width).toBeLessThanOrEqual(101)
    expect(y + height).toBeLessThanOrEqual(101)
  })
})

describe('CropImagePage single-pointer controls', () => {
  beforeEach(() => {
    mocks.latestOnChange = null
    mocks.latestCrop = undefined
    mocks.latestAspect = undefined
    mocks.submitJob.mockReset()
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'image/png'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="cropped_photo.png"'
              : null,
      },
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
      json: async () => ({}),
    })
  })

  function uploadImage() {
    const file = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    // Drop on the hidden file input and let the event bubble to the DropZone
    // root (not [role="presentation"], which #8 removes from the root).
    const input = document.querySelector('input[type="file"]') as HTMLElement
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'] } })
  }

  async function uploadAndLoadImage(naturalWidth = 800, naturalHeight = 600) {
    uploadImage()
    const img = (await screen.findByAltText('Source image to crop')) as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: naturalWidth })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: naturalHeight })
    fireEvent.load(img)
    return img
  }

  it('disables crop controls until image dimensions load, then populates Center 80%', async () => {
    render(<CropImagePage />)
    uploadImage()

    const xInput = await screen.findByLabelText('X (px)')
    const fullPreset = screen.getByRole('button', { name: 'Full' })
    const incX = screen.getByRole('button', { name: 'Increase X by 10 pixels' })

    expect(xInput).toBeDisabled()
    expect(fullPreset).toBeDisabled()
    expect(incX).toBeDisabled()

    const img = screen.getByAltText('Source image to crop') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 800 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 600 })
    fireEvent.load(img)

    await waitFor(() => expect(xInput).not.toBeDisabled())
    expect(screen.getByLabelText('X (px)')).toHaveValue(80)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(60)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(640)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(480)
    expect(screen.getByRole('button', { name: 'Center 80%' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.ReactCrop.crop-image-surface')).toBeInTheDocument()
  })

  it('updates crop area via numeric inputs and submits exact pixel coordinates', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    fireEvent.change(screen.getByLabelText('X (px)'), { target: { value: '120' } })
    fireEvent.change(screen.getByLabelText('Y (px)'), { target: { value: '90' } })
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '400' } })
    fireEvent.change(screen.getByLabelText('Height (px)'), { target: { value: '300' } })

    expect(screen.getByLabelText('X (px)')).toHaveValue(120)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(90)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(400)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(300)

    fireEvent.click(screen.getByRole('button', { name: /Crop and save image/ }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/image/crop')
    expect(form.get('x')).toBe('120')
    expect(form.get('y')).toBe('90')
    expect(form.get('width')).toBe('400')
    expect(form.get('height')).toBe('300')
  })

  it('adjusts X, Y, Width, and Height by 10 pixels per click using step buttons', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    fireEvent.click(screen.getByRole('button', { name: 'Increase X by 10 pixels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Y by 10 pixels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Width by 10 pixels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Increase Height by 10 pixels' }))

    expect(screen.getByLabelText('X (px)')).toHaveValue(90)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(50)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(630)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(490)

    fireEvent.click(screen.getByRole('button', { name: /Crop and save image/ }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, form] = mocks.submitJob.mock.calls[0]
    expect(form.get('x')).toBe('90')
    expect(form.get('y')).toBe('50')
    expect(form.get('width')).toBe('630')
    expect(form.get('height')).toBe('490')
  })

  it('applies single-pointer presets and submits preset dimensions', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    fireEvent.click(screen.getByRole('button', { name: 'Full' }))
    expect(screen.getByLabelText('X (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(800)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(600)
    expect(screen.getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '1:1' }))
    expect(screen.getByLabelText('X (px)')).toHaveValue(100)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(600)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(600)

    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    expect(screen.getByLabelText('X (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(75)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(800)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(450)

    fireEvent.click(screen.getByRole('button', { name: '4:3' }))
    expect(screen.getByLabelText('X (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Y (px)')).toHaveValue(0)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(800)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(600)

    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    fireEvent.click(screen.getByRole('button', { name: /Crop and save image/ }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, form] = mocks.submitJob.mock.calls[0]
    expect(form.get('x')).toBe('0')
    expect(form.get('y')).toBe('75')
    expect(form.get('width')).toBe('800')
    expect(form.get('height')).toBe('450')
  })

  it('clamps out-of-bounds and zero pixel edits so submit always sends a valid payload', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    // Pushing X near the right edge shrinks Width to remain within naturalDimensions.width
    fireEvent.change(screen.getByLabelText('X (px)'), { target: { value: '750' } })
    expect(screen.getByLabelText('X (px)')).toHaveValue(750)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(50)

    // Trying to expand Width past remaining space clamps to 50
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '9999' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(50)

    // Negative/zero Height clamps to at least 1 pixel
    fireEvent.change(screen.getByLabelText('Height (px)'), { target: { value: '0' } })
    expect(screen.getByLabelText('Height (px)')).toHaveValue(1)

    // Out-of-bounds Y clamps to naturalDimensions.height - 1 (599) and Height stays 1
    fireEvent.change(screen.getByLabelText('Y (px)'), { target: { value: '9999' } })
    expect(screen.getByLabelText('Y (px)')).toHaveValue(599)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(1)

    fireEvent.click(screen.getByRole('button', { name: /Crop and save image/ }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/image/crop')
    expect(form.get('x')).toBe('750')
    expect(form.get('y')).toBe('599')
    expect(form.get('width')).toBe('50')
    expect(form.get('height')).toBe('1')
  })

  it('disables submit while a numeric field is cleared and restores the valid value on blur', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    const widthInput = screen.getByLabelText('Width (px)')
    const submitButton = screen.getByRole('button', { name: /Crop and save image/ })

    expect(submitButton).not.toBeDisabled()

    fireEvent.change(widthInput, { target: { value: '' } })
    expect(widthInput).toHaveValue(null)
    expect(submitButton).toBeDisabled()

    fireEvent.click(submitButton)
    expect(mocks.submitJob).not.toHaveBeenCalled()

    fireEvent.blur(widthInput)
    expect(widthInput).toHaveValue(640)
    expect(submitButton).not.toBeDisabled()
  })

  it('shows Dimensions unavailable and recovery actions when HEIC server preview fails, and recovers on Retry preview', async () => {
    let urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:crop-server-${++urlCounter}`)

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers(),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({
          'X-Original-Width': '4032',
          'X-Original-Height': '3024',
        }),
        blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
      } as unknown as Response)

    render(<CropImagePage />)
    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'IMG_4821.HEIC', {
      type: 'image/heic',
    })
    const input = document.querySelector('input[type="file"]') as HTMLElement
    fireEvent.drop(input, { dataTransfer: { files: [heicFile], types: ['Files'] } })

    const initialImg = await screen.findByAltText('Source image to crop')
    fireEvent.error(initialImg)

    const fallback = await screen.findByTestId('crop-preview-fallback')
    expect(fallback).toHaveTextContent('HEIC')
    expect(fallback).toHaveTextContent('Preview unavailable')
    expect(fallback).toHaveTextContent('IMG_4821.HEIC')
    expect(screen.queryByText('reading…')).toBeNull()
    expect(screen.queryByText('Reading dimensions…')).toBeNull()
    expect(screen.getAllByText(/Dimensions unavailable/i).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByRole('button', { name: /Retry preview/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Replace image/i })).toBeInTheDocument()

    // Click Retry preview -> recovers and loads server preview
    fireEvent.click(screen.getByRole('button', { name: /Retry preview/i }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    const recoveredImg = (await screen.findByAltText('Source image to crop')) as HTMLImageElement
    fireEvent.load(recoveredImg)

    await screen.findByText('4032 × 3024 px source')
    expect(screen.getByLabelText('X (px)')).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /Crop and save image/ })).not.toBeDisabled()
  })

  it('replaces the image from the recovery card Replace image button', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers(),
    } as unknown as Response)

    render(<CropImagePage />)
    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'broken.heic', {
      type: 'image/heic',
    })
    const dropInput = document.querySelector('input[type="file"]') as HTMLElement
    fireEvent.drop(dropInput, { dataTransfer: { files: [heicFile], types: ['Files'] } })

    const initialImg = await screen.findByAltText('Source image to crop')
    fireEvent.error(initialImg)

    const fallback = await screen.findByTestId('crop-preview-fallback')
    const replaceInput = fallback.querySelector('input[type="file"]') as HTMLInputElement
    expect(replaceInput).not.toBeNull()

    const replacementFile = new File(['png-bytes'], 'replacement.png', { type: 'image/png' })
    fireEvent.change(replaceInput, { target: { files: [replacementFile] } })

    expect(screen.queryByTestId('crop-preview-fallback')).toBeNull()
    expect(await screen.findByText('replacement.png')).toBeInTheDocument()
    const nextImg = (await screen.findByAltText('Source image to crop')) as HTMLImageElement
    Object.defineProperty(nextImg, 'naturalWidth', { configurable: true, value: 1000 })
    Object.defineProperty(nextImg, 'naturalHeight', { configurable: true, value: 500 })
    fireEvent.load(nextImg)

    await screen.findByText('1000 × 500 px source')
  })

  it('locks aspect ratio when selecting ratio presets and preserves preset across drags', async () => {
    render(<CropImagePage />)
    uploadImage()

    const lockCheckbox = await screen.findByLabelText(/Lock aspect ratio/)
    expect(lockCheckbox).toBeDisabled()
    expect(lockCheckbox).not.toBeChecked()
    expect(mocks.latestAspect).toBeUndefined()

    const img = screen.getByAltText('Source image to crop') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 2400 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 1600 })
    fireEvent.load(img)

    await waitFor(() => expect(lockCheckbox).not.toBeDisabled())
    expect(lockCheckbox).not.toBeChecked()
    expect(mocks.latestAspect).toBeUndefined()

    // Select 16:9 preset -> locks aspect, checks checkbox, shows ratio label
    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    expect(mocks.latestAspect).toBeCloseTo(16 / 9, 5)
    expect(lockCheckbox).toBeChecked()
    expect(screen.getByLabelText('Lock aspect ratio (16:9)')).toBe(lockCheckbox)
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'true')

    // Dragging via ReactCrop onChange keeps 16:9 preset active and aspect locked
    act(() => {
      mocks.latestOnChange?.(
        { unit: 'px', x: 100, y: 100, width: 480, height: 270 },
        { unit: '%', x: 10, y: 16.25, width: 80, height: 67.5 },
      )
    })
    expect(mocks.latestAspect).toBeCloseTo(16 / 9, 5)
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Lock aspect ratio (16:9)')).toBeChecked()

    // Selecting 1:1 updates locked aspect and label
    fireEvent.click(screen.getByRole('button', { name: '1:1' }))
    expect(mocks.latestAspect).toBe(1)
    expect(screen.getByLabelText('Lock aspect ratio (1:1)')).toBeChecked()

    // Selecting Full or Center 80% unlocks aspect ratio
    fireEvent.click(screen.getByRole('button', { name: 'Full' }))
    expect(mocks.latestAspect).toBeUndefined()
    expect(lockCheckbox).not.toBeChecked()
    expect(screen.getByLabelText('Lock aspect ratio')).toBe(lockCheckbox)

    fireEvent.click(screen.getByRole('button', { name: '4:3' }))
    expect(mocks.latestAspect).toBeCloseTo(4 / 3, 5)
    expect(screen.getByLabelText('Lock aspect ratio (4:3)')).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Center 80%' }))
    expect(mocks.latestAspect).toBeUndefined()
    expect(lockCheckbox).not.toBeChecked()
  })

  it('links Width and Height edits and step clicks while locked and unlocks via checkbox', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    expect(screen.getByLabelText('Width (px)')).toHaveValue(800)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(450)

    // Typing Width recalculates Height proportionally
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '320' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(320)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(180)
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'true')

    // Stepping Height recalculates Width proportionally
    fireEvent.click(screen.getByRole('button', { name: 'Increase Height by 10 pixels' }))
    expect(screen.getByLabelText('Height (px)')).toHaveValue(190)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(338)
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'true')

    // Unchecking Lock aspect ratio clears lockedAspect and clears active ratio preset
    const lockCheckbox = screen.getByLabelText('Lock aspect ratio (16:9)')
    fireEvent.click(lockCheckbox)
    expect(lockCheckbox).not.toBeChecked()
    expect(mocks.latestAspect).toBeUndefined()
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'false')

    // Edits are now independent again
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '400' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(400)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(190)

    // Re-checking manually locks to current custom ratio (400 / 190) without a preset label
    fireEvent.click(screen.getByLabelText('Lock aspect ratio'))
    expect(mocks.latestAspect).toBeCloseTo(400 / 190, 5)
    expect(screen.getByLabelText('Lock aspect ratio')).toBeChecked()

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '200' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(200)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(95)
  })

  it('clamps locked edits proportionally within bounds and preserves ratio on X/Y edge clamps', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(800, 600)

    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '320' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(320)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(180)

    // Pushing X past the right edge clamps X to 800 - 320 = 480 without shrinking Width or Height
    fireEvent.change(screen.getByLabelText('X (px)'), { target: { value: '750' } })
    expect(screen.getByLabelText('X (px)')).toHaveValue(480)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(320)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(180)

    // Pushing Y past the bottom edge clamps Y to 600 - 180 = 420 without shrinking Height or Width
    fireEvent.change(screen.getByLabelText('Y (px)'), { target: { value: '590' } })
    expect(screen.getByLabelText('Y (px)')).toHaveValue(420)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(320)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(180)

    // Expanding Width from (x=480, y=420) where availW=320, availH=180 scales both proportionally to fit
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '9999' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(320)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(180)

    // Move to (x=0, y=400) where availW=800, availH=200; requesting Width=600 (needs Height=338 > 200) scales both down together
    fireEvent.change(screen.getByLabelText('X (px)'), { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('Y (px)'), { target: { value: '400' } })
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '600' } })
    expect(screen.getByLabelText('Height (px)')).toHaveValue(200)
    expect(screen.getByLabelText('Width (px)')).toHaveValue(356)

    // Clearing a field while locked still disables submit until blur
    const widthInput = screen.getByLabelText('Width (px)')
    const submitButton = screen.getByRole('button', { name: /Crop and save image/ })
    fireEvent.change(widthInput, { target: { value: '' } })
    expect(submitButton).toBeDisabled()
    fireEvent.blur(widthInput)
    expect(widthInput).toHaveValue(356)
    expect(submitButton).not.toBeDisabled()
  })

  it('clamps locked dimensions to at least 1 px on very small narrow images', async () => {
    render(<CropImagePage />)
    await uploadAndLoadImage(10, 2)

    fireEvent.click(screen.getByRole('button', { name: '16:9' }))
    expect(screen.getByLabelText('Width (px)')).toHaveValue(4)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(2)

    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '0' } })
    expect(screen.getByLabelText('Width (px)')).toHaveValue(1)
    expect(screen.getByLabelText('Height (px)')).toHaveValue(1)
  })
})

describe('CropImagePage mobile quick bar', () => {
  const originalMatchMedia = window.matchMedia

  function stubMobileViewport(matches: boolean) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1023px') ? matches : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stubMobileViewport(true)
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(imageResponse())
    URL.createObjectURL = vi.fn(() => 'blob:photo')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    })
  })

  it('renders Crop settings trigger and mobileQuickBar presets disabled until image dimensions load', async () => {
    render(<CropImagePage />)
    const file = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    const input = document.querySelector('input[type="file"]') as HTMLElement
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'] } })

    const quickBar = await screen.findByTestId('crop-image-mobile-quick-bar')
    const bottomBar = screen.getByTestId('mobile-bottom-bar')
    expect(within(bottomBar).getByRole('button', { name: 'Crop settings' })).toBeInTheDocument()

    // Before dimensions load: all 5 preset pills are disabled and not pressed, dimensions show placeholder
    for (const label of ['Full', 'Center 80%', '1:1', '16:9', '4:3']) {
      const btn = within(quickBar).getByRole('button', { name: label })
      expect(btn).toBeDisabled()
      expect(btn).toHaveAttribute('aria-pressed', 'false')
    }
    expect(within(quickBar).getByTestId('crop-image-mobile-dimensions')).toHaveTextContent('—')

    // Load 800x600 image -> pills enable, Center 80% is active, dimensions update
    const img = (await screen.findByAltText('Source image to crop')) as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 800 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 600 })
    fireEvent.load(img)

    await waitFor(() =>
      expect(within(quickBar).getByRole('button', { name: 'Full' })).toBeEnabled(),
    )
    expect(within(quickBar).getByRole('button', { name: 'Center 80%' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(quickBar).getByTestId('crop-image-mobile-dimensions')).toHaveTextContent(
      '640 × 480 px',
    )

    // Tapping 1:1 updates aria-pressed and live pixel dimensions
    fireEvent.click(within(quickBar).getByRole('button', { name: '1:1' }))
    expect(within(quickBar).getByRole('button', { name: '1:1' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(quickBar).getByRole('button', { name: 'Center 80%' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(within(quickBar).getByTestId('crop-image-mobile-dimensions')).toHaveTextContent(
      '600 × 600 px',
    )

    // Tapping 16:9 updates to 800 x 450 px
    fireEvent.click(within(quickBar).getByRole('button', { name: '16:9' }))
    expect(within(quickBar).getByRole('button', { name: '16:9' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(quickBar).getByTestId('crop-image-mobile-dimensions')).toHaveTextContent(
      '800 × 450 px',
    )
  })
})
