import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ImageSourcePreview from '../ImageSourcePreview'
import { IMAGE_PREVIEW_PANE_CLASS } from '../PreviewPane'

const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:source-preview')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
  vi.restoreAllMocks()
})

describe('ImageSourcePreview', () => {
  it('renders the loaded image inside an image ScrollableRegion and revokes the URL on unmount', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    const { unmount } = render(<ImageSourcePreview file={file} />)

    const region = screen.getByRole('region', { name: 'Source image preview' })
    expect(region.className).toContain(IMAGE_PREVIEW_PANE_CLASS)
    expect(region.className).toContain('bg-background')
    expect(region.className).toContain('rounded-lg')
    expect(region.className).toContain('border-border')

    const img = screen.getByAltText('Source image preview')
    expect(img).toHaveAttribute('src', 'blob:source-preview')
    expect(img.className).toContain('w-auto')
    expect(img.className).toContain('max-w-full')
    expect(img.className).toContain('object-contain')
    expect(img.className).toContain('select-none')
    expect(img.className).toContain('max-h-[50vh]')
    expect(img.className).toContain('lg:max-h-[66vh]')
    expect(screen.queryByText('Loading preview…')).toBeNull()

    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:source-preview')
  })

  it('renders the loading fallback when file is null', () => {
    render(<ImageSourcePreview file={null} ariaLabel="Rotated image preview" />)

    expect(screen.getByRole('region', { name: 'Rotated image preview' })).toBeInTheDocument()
    expect(screen.getByText('Loading preview…')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('applies custom imgStyle and imgClassName to the preview image', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    render(
      <ImageSourcePreview
        file={file}
        ariaLabel="Rotated image preview"
        alt="Rotation preview"
        imgStyle={{ transform: 'rotate(90deg)' }}
        imgClassName="transition-transform duration-300 ease-out rounded-md shadow-sm"
      />,
    )

    const img = screen.getByAltText('Rotation preview')
    expect(img).toHaveStyle({ transform: 'rotate(90deg)' })
    expect(img.className).toContain('transition-transform')
    expect(img.className).toContain('rounded-md')
    expect(img.className).toContain('shadow-sm')
    expect(img.className).toContain('max-h-[50vh]')
  })

  it('wraps image and overlay in a relative inline-block container when overlay is provided', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    render(
      <ImageSourcePreview
        file={file}
        ariaLabel="Watermark image preview"
        alt="Watermark preview"
        overlay={<div data-testid="watermark-overlay">CONFIDENTIAL</div>}
      />,
    )

    const img = screen.getByAltText('Watermark preview')
    const overlay = screen.getByTestId('watermark-overlay')
    const wrapper = img.parentElement

    expect(wrapper).not.toBeNull()
    expect(wrapper).toContainElement(overlay)
    expect(wrapper?.className).toContain('relative')
    expect(wrapper?.className).toContain('inline-block')
    expect(wrapper?.className).toContain('max-w-full')
    expect(wrapper?.className).toContain('min-w-0')
  })

  it('does not wrap the image in an overlay container when overlay is omitted', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    render(<ImageSourcePreview file={file} />)

    const region = screen.getByRole('region', { name: 'Source image preview' })
    const img = screen.getByAltText('Source image preview')
    expect(img.parentElement).toBe(region)
  })

  it('calls onDimensionsLoad with naturalWidth and naturalHeight when both are positive', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    const onDimensionsLoad = vi.fn()
    render(<ImageSourcePreview file={file} onDimensionsLoad={onDimensionsLoad} />)

    const img = screen.getByAltText('Source image preview') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1200 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 800 })
    fireEvent.load(img)

    expect(onDimensionsLoad).toHaveBeenCalledTimes(1)
    expect(onDimensionsLoad).toHaveBeenCalledWith({ width: 1200, height: 800 })
  })

  it('does not call onDimensionsLoad when natural dimensions are zero', () => {
    const file = new File(['image-bytes'], 'photo.png', { type: 'image/png' })
    const onDimensionsLoad = vi.fn()
    render(<ImageSourcePreview file={file} onDimensionsLoad={onDimensionsLoad} />)

    const img = screen.getByAltText('Source image preview') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 0 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 0 })
    fireEvent.load(img)

    expect(onDimensionsLoad).not.toHaveBeenCalled()
  })

  it('falls back to /api/v1/image/preview when native img decode fails and reports original dimensions', async () => {
    let urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:mock-${++urlCounter}`)

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({
        'X-Original-Width': '4032',
        'X-Original-Height': '3024',
      }),
      blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
    } as unknown as Response)

    const onDimensionsLoad = vi.fn()
    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'IMG_1024.heic', {
      type: 'image/heic',
    })

    render(<ImageSourcePreview file={heicFile} onDimensionsLoad={onDimensionsLoad} />)

    const initialImg = await screen.findByAltText('Source image preview')
    expect(initialImg.getAttribute('src')).toBe('blob:mock-1')

    fireEvent.error(initialImg)

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/v1/image/preview')

    const fallbackImg = await screen.findByAltText('Source image preview')
    await waitFor(() => {
      expect(fallbackImg.getAttribute('src')).toBe('blob:mock-2')
    })

    fireEvent.load(fallbackImg)
    expect(onDimensionsLoad).toHaveBeenCalledWith({ width: 4032, height: 3024 })
  })

  it('shows a non-broken fallback notice when server preview also fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers(),
    } as unknown as Response)

    const heicFile = new File([new Uint8Array([1, 2, 3])], 'broken.heic', {
      type: 'image/heic',
    })

    render(<ImageSourcePreview file={heicFile} />)

    const initialImg = await screen.findByAltText('Source image preview')
    fireEvent.error(initialImg)

    expect(
      await screen.findByText(/Preview unavailable in this browser/i),
    ).toBeInTheDocument()
    expect(screen.getByText('HEIC')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
  })
})
