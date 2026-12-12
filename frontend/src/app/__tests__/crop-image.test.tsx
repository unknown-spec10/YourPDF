import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ submitJob: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/crop-image',
}))

vi.mock('@/hooks/useObjectUrl', () => ({
  useObjectUrl: (file: File | null) => (file ? 'blob:mock-image' : null),
}))

import CropImagePage from '../crop-image/page'

describe('CropImagePage single-pointer controls', () => {
  beforeEach(() => {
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
})
