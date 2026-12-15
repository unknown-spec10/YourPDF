import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useWatermarkSettings } from '@/hooks/useWatermarkSettings'
import { MAX_WATERMARK_IMAGE_BYTES } from '@/lib/watermark'

function makeFileChangeEvent(files: File[] | null) {
  const input = document.createElement('input')
  input.type = 'file'
  Object.defineProperty(input, 'files', { value: files })
  return { target: input } as unknown as React.ChangeEvent<HTMLInputElement>
}

describe('useWatermarkSettings', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:mock-logo-url')
    URL.revokeObjectURL = vi.fn()
  })

  it('initializes with explicit defaultText and defaultRotation', () => {
    const { result: imgHook } = renderHook(() =>
      useWatermarkSettings({ defaultText: 'Your Watermark', defaultRotation: 0 }),
    )
    expect(imgHook.current.mode).toBe('text')
    expect(imgHook.current.text).toBe('Your Watermark')
    expect(imgHook.current.rotation).toBe(0)
    expect(imgHook.current.color).toBe('gray')
    expect(imgHook.current.opacity).toBe(0.3)
    expect(imgHook.current.fontSize).toBe(48)
    expect(imgHook.current.imageScale).toBe(0.25)
    expect(imgHook.current.position).toBe('center')
    expect(imgHook.current.tile).toBe(false)
    expect(imgHook.current.hasWatermarkContent).toBe(true)
    expect(imgHook.current.isModified).toBe(false)

    const { result: pdfHook } = renderHook(() =>
      useWatermarkSettings({ defaultText: '', defaultRotation: 45 }),
    )
    expect(pdfHook.current.text).toBe('')
    expect(pdfHook.current.rotation).toBe(45)
    expect(pdfHook.current.hasWatermarkContent).toBe(false)
    expect(pdfHook.current.isModified).toBe(false)

    act(() => pdfHook.current.setRotation(46))
    expect(pdfHook.current.isModified).toBe(true)
  })

  it('validates logo uploads, clears errors, removes logo, and resets to defaults', () => {
    const { result } = renderHook(() =>
      useWatermarkSettings({ defaultText: 'Draft', defaultRotation: 45 }),
    )

    // Switch to image mode -> no content until valid logo picked
    act(() => result.current.setMode('image'))
    expect(result.current.hasWatermarkContent).toBe(false)

    // Empty file selection is ignored
    act(() => result.current.handleImageChange(makeFileChangeEvent([])))
    expect(result.current.imageFile).toBeNull()
    expect(result.current.imageError).toBeNull()

    // Unsupported type sets error
    const badFile = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' })
    act(() => result.current.handleImageChange(makeFileChangeEvent([badFile])))
    expect(result.current.imageFile).toBeNull()
    expect(result.current.imageError).toBe('Please select a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image.')

    // Oversized file sets error
    const hugeFile = new File([new Uint8Array(MAX_WATERMARK_IMAGE_BYTES + 1)], 'big.png', {
      type: 'image/png',
    })
    act(() => result.current.handleImageChange(makeFileChangeEvent([hugeFile])))
    expect(result.current.imageFile).toBeNull()
    expect(result.current.imageError).toBe('Watermark image must be 5 MB or smaller.')

    // Valid logo clears error and populates imageFile + imageUrl
    const validLogo = new File(['png'], 'logo.png', { type: 'image/png' })
    act(() => result.current.handleImageChange(makeFileChangeEvent([validLogo])))
    expect(result.current.imageFile).toBe(validLogo)
    expect(result.current.imageError).toBeNull()
    expect(result.current.imageUrl).toBe('blob:mock-logo-url')
    expect(result.current.hasWatermarkContent).toBe(true)
    expect(result.current.isModified).toBe(true)

    // Remove logo clears file and error
    act(() => result.current.handleRemoveImage())
    expect(result.current.imageFile).toBeNull()
    expect(result.current.hasWatermarkContent).toBe(false)

    // Mutate other settings and verify resetWatermark restores defaults
    act(() => {
      result.current.setText('  Custom  ')
      result.current.setColor('blue')
      result.current.setOpacity(0.8)
      result.current.setRotation(-30)
      result.current.setFontSize(72)
      result.current.setImageScale(0.5)
      result.current.setPosition('top-left')
      result.current.setTile(true)
    })
    expect(result.current.baseArgs.text).toBe('Custom')

    act(() => result.current.resetWatermark())
    expect(result.current.mode).toBe('text')
    expect(result.current.text).toBe('Draft')
    expect(result.current.color).toBe('gray')
    expect(result.current.opacity).toBe(0.3)
    expect(result.current.rotation).toBe(45)
    expect(result.current.fontSize).toBe(48)
    expect(result.current.imageScale).toBe(0.25)
    expect(result.current.position).toBe('center')
    expect(result.current.tile).toBe(false)
  })

  it('forwards logo preview loading, unavailable, formatLabel, and retry states', async () => {
    let urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:logo-${++urlCounter}`)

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
        headers: new Headers(),
        blob: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
      } as unknown as Response)

    const { result } = renderHook(() => useWatermarkSettings())
    const heicLogo = new File([new Uint8Array([0, 0, 0, 24])], 'brand.heic', {
      type: 'image/heic',
    })

    act(() => {
      result.current.setMode('image')
      result.current.handleImageChange(makeFileChangeEvent([heicLogo]))
    })

    expect(result.current.imagePreviewFormatLabel).toBe('HEIC')
    expect(result.current.imagePreviewStatus).toBe('ready')

    act(() => {
      result.current.handleImagePreviewError()
    })

    await vi.waitFor(() => {
      expect(result.current.isImagePreviewUnavailable).toBe(true)
    })
    expect(result.current.imagePreviewStatus).toBe('unavailable')
    expect(result.current.imageUrl).toBeNull()
    expect(result.current.hasWatermarkContent).toBe(true)

    act(() => {
      result.current.retryImagePreview()
    })

    await vi.waitFor(() => {
      expect(result.current.imagePreviewStatus).toBe('ready')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.current.imageUrl).toBe('blob:logo-2')
    expect(result.current.isImagePreviewUnavailable).toBe(false)
  })
})
