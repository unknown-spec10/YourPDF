import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/convert-image',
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

import ConvertImagePage from '../convert-image/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeResponse(
  contentType: string,
  filename: string,
  byteLength: number,
  extraHeaders: Record<string, string> = {},
) {
  const bytes = new Uint8Array(byteLength)
  const headerMap: Record<string, string> = {
    'content-type': contentType,
    'content-disposition': `attachment; filename="${filename}"`,
    ...extraHeaders,
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => headerMap[name.toLowerCase()] ?? null,
    },
    json: async () => ({}),
    blob: async () => new Blob([bytes], { type: contentType }),
  }
}

describe('ConvertImagePage validation, preview fallback, and completion copy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    URL.createObjectURL = vi.fn(() => 'blob:convert-preview')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders a clean fallback card when a TIFF file fails browser decoding and server preview', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers(),
    } as unknown as Response)

    render(<ConvertImagePage />)
    dropFiles([new File(['II*\0tiff'], 'scan.tiff', { type: 'image/tiff' })])

    const img = await screen.findByAltText('Source image preview')
    fireEvent.error(img)

    expect(screen.queryByRole('img')).toBeNull()
    const fallback = await screen.findByTestId('image-preview-fallback')
    expect(fallback).toHaveTextContent(/Preview unavailable/i)
    expect(fallback).toHaveTextContent(/scan\.tiff/i)
    expect(screen.getByRole('button', { name: /Retry preview/i })).toBeInTheDocument()
  })

  it('hides Render width (px) when SVG target is selected and validates 64-8000 px inline', async () => {
    render(<ConvertImagePage />)
    dropFiles([new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })])

    const widthInput = await screen.findByLabelText('Render width (px)')
    const submitBtn = screen.getByRole('button', { name: 'Convert to PNG' })
    expect(submitBtn).not.toBeDisabled()

    // Below minimum (32 px)
    fireEvent.change(widthInput, { target: { value: '32' } })
    expect(widthInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/between 64 and 8000 px/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Above maximum (9000 px)
    fireEvent.change(widthInput, { target: { value: '9000' } })
    expect(widthInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/between 64 and 8000 px/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Switching output format to SVG hides Render width (px) and re-enables submit
    fireEvent.click(screen.getByRole('button', { name: /SVG/i }))
    expect(screen.queryByLabelText('Render width (px)')).toBeNull()
    expect(screen.getByRole('button', { name: 'Convert to SVG' })).not.toBeDisabled()

    // Switching back to PNG restores validation error until corrected
    fireEvent.click(screen.getByRole('button', { name: /PNG/i }))
    expect(screen.getByRole('button', { name: 'Convert to PNG' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Render width (px)'), { target: { value: '1200' } })
    expect(screen.queryByText(/between 64 and 8000 px/i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Convert to PNG' })).not.toBeDisabled()
  })

  it('disables batch submission when SVG render width is out of range', async () => {
    render(<ConvertImagePage />)
    dropFiles([
      new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }),
      new File(['<svg/>'], 'b.svg', { type: 'image/svg+xml' }),
    ])

    const widthInput = await screen.findByLabelText('Render width (px)')
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(processBtn).not.toBeDisabled()

    fireEvent.change(widthInput, { target: { value: '32' } })
    expect(processBtn).toBeDisabled()

    fireEvent.change(widthInput, { target: { value: '512' } })
    expect(processBtn).not.toBeDisabled()
  })

  it('shows Strip metadata checked by default, submits false when unchecked, and hides it for SVG conversions', async () => {
    mocks.submitJob.mockResolvedValue(makeResponse('image/png', 'converted_photo.png', 500))

    const first = render(<ConvertImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    const checkbox = await screen.findByRole('checkbox', { name: /Strip metadata/i })
    expect(checkbox).toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Convert to PNG' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(form.get('strip_metadata')).toBe('false')
    first.unmount()

    // SVG input: raster output cannot carry SVG metadata and SVG->SVG is a passthrough.
    mocks.submitJob.mockClear()
    const svgInput = render(<ConvertImagePage />)
    dropFiles([new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })])
    await screen.findByRole('button', { name: 'Convert to PNG' })
    expect(screen.queryByRole('checkbox', { name: /Strip metadata/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^SVG/ }))
    expect(screen.getByRole('button', { name: 'Convert to SVG' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Strip metadata/i })).toBeNull()
    svgInput.unmount()

    // SVG target from a raster input also hides the control.
    render(<ConvertImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    await screen.findByRole('checkbox', { name: /Strip metadata/i })
    fireEvent.click(screen.getByRole('button', { name: /^SVG/ }))
    expect(screen.getByRole('button', { name: 'Convert to SVG' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Strip metadata/i })).toBeNull()
  })

  it('never recommends PNG when output is already a larger PNG', async () => {
    mocks.submitJob.mockResolvedValue(makeResponse('image/png', 'converted_photo.png', 5000))
    render(<ConvertImagePage />)
    dropFiles([new File([new Uint8Array(1000)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Convert to PNG' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())

    expect(screen.getByText(/Try Compress Image if you need a smaller file/i)).toBeInTheDocument()
    expect(screen.queryByText(/Try PNG/i)).toBeNull()
  })

  it('always shows the TIFF browser-preview notice even when the TIFF output is larger', async () => {
    mocks.submitJob.mockResolvedValue(makeResponse('image/tiff', 'converted_photo.tiff', 5000))
    render(<ConvertImagePage />)
    dropFiles([new File([new Uint8Array(1000)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: /TIFF/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Convert to TIFF' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())

    expect(screen.getByText(/This file is larger than the original/i)).toBeInTheDocument()
    expect(screen.queryByText(/Try PNG/i)).toBeNull()
    expect(screen.getByText(/Try JPG, WEBP, or AVIF/i)).toBeInTheDocument()
    expect(
      screen.getByText(/Browsers cannot preview TIFF; download it to inspect the result\./i),
    ).toBeInTheDocument()
  })

  it('toggles Background color and Quality controls by target format and exposes GIF and ICO', async () => {
    render(<ConvertImagePage />)
    dropFiles([new File(['png'], 'brand-logo.png', { type: 'image/png' })])

    // Default format is PNG: neither Background color nor Quality is shown.
    await screen.findByRole('button', { name: 'Convert to PNG' })
    expect(screen.getByRole('button', { name: /GIF/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /ICO/i })).toBeInTheDocument()
    expect(screen.queryByLabelText('Background color')).toBeNull()
    expect(screen.queryByLabelText('Image quality')).toBeNull()

    // JPG shows both Background color and Quality (default 85%).
    fireEvent.click(screen.getByRole('button', { name: /JPG\/JPEG/i }))
    expect(screen.getByLabelText('Background color')).toHaveValue('#FFFFFF')
    expect(screen.getByLabelText('Image quality')).toHaveValue('85')
    expect(screen.getByText('85%')).toBeInTheDocument()

    // BMP shows Background color only (no Quality).
    fireEvent.click(screen.getByRole('button', { name: /BMP/i }))
    expect(screen.getByLabelText('Background color')).toBeInTheDocument()
    expect(screen.queryByLabelText('Image quality')).toBeNull()

    // WEBP and AVIF show Quality only (no Background color).
    fireEvent.click(screen.getByRole('button', { name: /WEBP/i }))
    expect(screen.queryByLabelText('Background color')).toBeNull()
    expect(screen.getByLabelText('Image quality')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /AVIF/i }))
    expect(screen.queryByLabelText('Background color')).toBeNull()
    expect(screen.getByLabelText('Image quality')).toBeInTheDocument()

    // GIF and ICO hide both Background color and Quality.
    fireEvent.click(screen.getByRole('button', { name: /GIF/i }))
    expect(screen.queryByLabelText('Background color')).toBeNull()
    expect(screen.queryByLabelText('Image quality')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /ICO/i }))
    expect(screen.queryByLabelText('Background color')).toBeNull()
    expect(screen.queryByLabelText('Image quality')).toBeNull()
  })

  it('sends quality and background_color on single-file submission and validates invalid hex', async () => {
    mocks.submitJob.mockResolvedValue(makeResponse('image/jpeg', 'converted_logo.jpg', 500))
    render(<ConvertImagePage />)
    dropFiles([new File(['png'], 'logo.png', { type: 'image/png' })])

    await screen.findByRole('button', { name: 'Convert to PNG' })
    fireEvent.click(screen.getByRole('button', { name: /JPG\/JPEG/i }))

    const hexInput = screen.getByLabelText('Background color')
    const submitBtn = screen.getByRole('button', { name: 'Convert to JPG' })

    // Invalid hex disables submit and shows an alert.
    fireEvent.change(hexInput, { target: { value: '#xyz' } })
    expect(hexInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/valid #RGB or #RRGGBB hex color/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Selecting Black swatch and High (90) preset enables submit and sends both fields.
    fireEvent.click(screen.getByRole('button', { name: 'Black' }))
    expect(hexInput).toHaveValue('#000000')
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'High (90)' }))
    expect(screen.getByText('90%')).toBeInTheDocument()

    fireEvent.click(submitBtn)
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))

    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/image/convert')
    expect(formData.get('target_format')).toBe('jpg')
    expect(formData.get('background_color')).toBe('#000000')
    expect(formData.get('quality')).toBe('90')
  })

  it('sends quality and background_color in batch requests when JPG is selected', async () => {
    const seen: Array<{
      name: string
      targetFormat: string | null
      quality: string | null
      backgroundColor: string | null
    }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const form = init?.body as FormData
        const file = form.get('file') as File
        seen.push({
          name: file.name,
          targetFormat: form.get('target_format') as string | null,
          quality: form.get('quality') as string | null,
          backgroundColor: form.get('background_color') as string | null,
        })
        return makeResponse('image/jpeg', `converted_${file.name}.jpg`, 400)
      }),
    )

    render(<ConvertImagePage />)
    dropFiles([
      new File(['a'], 'one.png', { type: 'image/png' }),
      new File(['b'], 'two.png', { type: 'image/png' }),
    ])

    await screen.findByRole('button', { name: 'Process 2 files' })
    fireEvent.click(screen.getByRole('button', { name: /JPG\/JPEG/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Light gray' }))
    fireEvent.click(screen.getByRole('button', { name: 'Normal (75)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(seen).toHaveLength(2))
    expect(seen).toContainEqual({
      name: 'one.png',
      targetFormat: 'jpg',
      quality: '75',
      backgroundColor: '#E5E5E5',
    })
    expect(seen).toContainEqual({
      name: 'two.png',
      targetFormat: 'jpg',
      quality: '75',
      backgroundColor: '#E5E5E5',
    })
  })

  it('renders MetadataStripBadge for raster conversions and hides it for SVG input or output', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      makeResponse('image/png', 'converted_photo.png', 500, { 'x-metadata-stripped': 'true' }),
    )
    const rasterStripped = render(<ConvertImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to PNG' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())
    expect(screen.getByText('Metadata stripped')).toBeInTheDocument()
    rasterStripped.unmount()

    mocks.submitJob.mockResolvedValueOnce(
      makeResponse('image/png', 'converted_photo.png', 500, { 'x-metadata-stripped': 'false' }),
    )
    const rasterPreserved = render(<ConvertImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to PNG' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())
    expect(screen.getByText('Metadata preserved')).toBeInTheDocument()
    rasterPreserved.unmount()

    mocks.submitJob.mockResolvedValueOnce(
      makeResponse('image/png', 'converted_logo.png', 500, { 'x-metadata-stripped': 'false' }),
    )
    const svgInput = render(<ConvertImagePage />)
    dropFiles([new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to PNG' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())
    expect(screen.queryByText('Metadata stripped')).toBeNull()
    expect(screen.queryByText('Metadata preserved')).toBeNull()
    svgInput.unmount()

    mocks.submitJob.mockResolvedValueOnce(
      makeResponse('image/svg+xml', 'converted_photo.svg', 500, { 'x-metadata-stripped': 'false' }),
    )
    render(<ConvertImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    fireEvent.click(await screen.findByRole('button', { name: /^SVG/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Convert to SVG' }))
    await waitFor(() => expect(screen.getByText('Conversion complete')).toBeInTheDocument())
    expect(screen.queryByText('Metadata stripped')).toBeNull()
    expect(screen.queryByText('Metadata preserved')).toBeNull()
  })
})
