import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Crop, PercentCrop, PixelCrop } from 'react-image-crop'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  latestOnChange: null as ((pixelCrop: PixelCrop, percentCrop?: PercentCrop) => void) | null,
  latestCrop: undefined as Crop | undefined,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/crop-image',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('react-image-crop', () => ({
  default: ({
    crop,
    onChange,
    children,
  }: {
    crop?: Crop
    onChange: (pixelCrop: PixelCrop, percentCrop?: PercentCrop) => void
    children?: React.ReactNode
  }) => {
    mocks.latestCrop = crop
    mocks.latestOnChange = onChange
    return <div data-testid="react-crop">{children}</div>
  },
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
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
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
    expect(endpoint).toBe('/api/image/crop')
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
    expect(endpoint).toBe('/api/image/crop')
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
