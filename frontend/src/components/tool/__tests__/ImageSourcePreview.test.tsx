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

  it('shows a loading state while server fallback is in flight, renders one tool-agnostic fallback card on failure, and resets on a new file', async () => {
    let urlSeq = 0
    URL.createObjectURL = vi.fn(() => `blob:source-preview-${++urlSeq}`)

    let resolveFetch!: (value: Response) => void
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingFetch)

    const tiffFile = new File(['II*\0tiff-bytes'], 'scan.tiff', { type: 'image/tiff' })
    const { rerender } = render(<ImageSourcePreview file={tiffFile} />)

    const img = screen.getByAltText('Source image preview')
    fireEvent.error(img)

    // While /api/v1/image/preview is in flight: loading indicator only, never an error flash
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.queryByTestId('image-preview-fallback')).toBeNull()
    expect(screen.getByTestId('image-preview-loading')).toHaveTextContent('Loading preview…')

    resolveFetch({
      ok: false,
      status: 400,
      headers: new Headers(),
    } as unknown as Response)

    const fallback = await screen.findByTestId('image-preview-fallback')
    expect(fallback).toHaveTextContent('Preview unavailable')
    expect(fallback).toHaveTextContent(/ready to process/i)
    expect(fallback).not.toHaveTextContent(/ready to convert/i)
    expect(fallback).toHaveTextContent('TIFF')
    expect(fallback).toHaveTextContent(/scan\.tiff/i)
    expect(screen.getByRole('button', { name: /Retry preview/i })).toBeInTheDocument()

    const pngFile = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    rerender(<ImageSourcePreview file={pngFile} />)

    expect(screen.queryByTestId('image-preview-fallback')).toBeNull()
    const nextImg = screen.getByAltText('Source image preview')
    expect(nextImg).toHaveAttribute('src', 'blob:source-preview-2')
  })

  it('sizes a rotated landscape image inside the container bounding box at 90 and 270 degrees', () => {
    const file = new File(['image-bytes'], 'wide.jpg', { type: 'image/jpeg' })
    const { rerender } = render(
      <ImageSourcePreview file={file} ariaLabel="Rotated image preview" alt="Rotation preview" rotation={90} />,
    )

    const region = screen.getByRole('region', { name: 'Rotated image preview' })
    Object.defineProperty(region, 'clientWidth', { configurable: true, value: 624 })
    Object.defineProperty(region, 'clientHeight', { configurable: true, value: 424 })
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === region) {
        return {
          ...originalGetComputedStyle(el, pseudo),
          paddingLeft: '12px',
          paddingRight: '12px',
          paddingTop: '12px',
          paddingBottom: '12px',
          maxHeight: '524px',
        } as CSSStyleDeclaration
      }
      return originalGetComputedStyle(el, pseudo)
    })

    fireEvent(window, new Event('resize'))

    const img = screen.getByAltText('Rotation preview') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1600 })
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 900 })
    fireEvent.load(img)

    const frame = screen.getByTestId('rotated-image-frame')
    // Available box: 600 x 500. For 90° rotation of 1600x900: scale = min(500/1600, 600/900, 1) = 0.3125
    // imgWidth = 500, imgHeight = 281 -> visual frame width = 281, height = 500 (<= 500 available height).
    expect(frame.style.width).toBe('281px')
    expect(frame.style.height).toBe('500px')
    expect(screen.getByAltText('Rotation preview')).toHaveStyle({
      transform: 'rotate(90deg)',
      width: '500px',
      height: '281px',
    })

    rerender(
      <ImageSourcePreview file={file} ariaLabel="Rotated image preview" alt="Rotation preview" rotation={270} />,
    )
    expect(screen.getByTestId('rotated-image-frame').style.height).toBe('500px')
    expect(screen.getByAltText('Rotation preview')).toHaveStyle({ transform: 'rotate(270deg)' })

    // Custom angle + flip: -7° with horizontal flip and white corner fill
    rerender(
      <ImageSourcePreview
        file={file}
        ariaLabel="Rotated image preview"
        alt="Rotation preview"
        rotation={-7}
        flipHorizontal
        cornerFill="white"
      />,
    )
    const customFrame = screen.getByTestId('rotated-image-frame')
    expect(Number.parseInt(customFrame.style.width, 10)).toBeLessThanOrEqual(600)
    expect(Number.parseInt(customFrame.style.height, 10)).toBeLessThanOrEqual(500)
    expect(customFrame).toHaveStyle({ backgroundColor: 'rgb(255, 255, 255)' })
    expect(screen.getByAltText('Rotation preview')).toHaveStyle({
      transform: 'rotate(-7deg) scale(-1, 1)',
    })

    // 45° diagonal angle fits inside 600x500 container without clipping
    rerender(
      <ImageSourcePreview
        file={file}
        ariaLabel="Rotated image preview"
        alt="Rotation preview"
        rotation={45}
        flipVertical
        cornerFill="black"
      />,
    )
    const diagFrame = screen.getByTestId('rotated-image-frame')
    expect(Number.parseInt(diagFrame.style.width, 10)).toBeLessThanOrEqual(600)
    expect(Number.parseInt(diagFrame.style.height, 10)).toBeLessThanOrEqual(500)
    expect(diagFrame).toHaveStyle({ backgroundColor: 'rgb(0, 0, 0)' })
    expect(screen.getByAltText('Rotation preview')).toHaveStyle({
      transform: 'rotate(45deg) scale(1, -1)',
    })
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

  it('shows the unavailable card when the server-preview image itself fails to load', async () => {
    let urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:mock-${++urlCounter}`)

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'X-Original-Width': '4032',
        'X-Original-Height': '3024',
      }),
      blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
    } as unknown as Response)

    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'IMG_2048.heic', {
      type: 'image/heic',
    })

    render(<ImageSourcePreview file={heicFile} />)

    const initialImg = await screen.findByAltText('Source image preview')
    fireEvent.error(initialImg)

    const fallbackImg = await screen.findByAltText('Source image preview')
    await waitFor(() => {
      expect(fallbackImg.getAttribute('src')).toBe('blob:mock-2')
    })

    // The server-rendered preview itself is undecodable -> unavailable state.
    fireEvent.error(fallbackImg)

    expect(await screen.findByTestId('image-preview-fallback')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('shows a non-broken fallback notice when server preview also fails and recovers on Retry preview', async () => {
    let urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:retry-preview-${++urlCounter}`)

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers(),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({
          'X-Original-Width': '3000',
          'X-Original-Height': '2000',
        }),
        blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
      } as unknown as Response)

    const onDimensionsLoad = vi.fn()
    const heicFile = new File([new Uint8Array([1, 2, 3])], 'broken.heic', {
      type: 'image/heic',
    })

    render(<ImageSourcePreview file={heicFile} onDimensionsLoad={onDimensionsLoad} />)

    const initialImg = await screen.findByAltText('Source image preview')
    fireEvent.error(initialImg)

    const fallback = await screen.findByTestId('image-preview-fallback')
    expect(fallback).toHaveTextContent('Preview unavailable')
    expect(fallback).toHaveTextContent('HEIC')
    expect(fallback).toHaveTextContent('broken.heic')
    expect(screen.queryByRole('img')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Retry preview/i }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    const recoveredImg = await screen.findByAltText('Source image preview')
    expect(recoveredImg).toHaveAttribute('src', 'blob:retry-preview-2')
    fireEvent.load(recoveredImg)
    expect(onDimensionsLoad).toHaveBeenCalledWith({ width: 3000, height: 2000 })
  })
})
