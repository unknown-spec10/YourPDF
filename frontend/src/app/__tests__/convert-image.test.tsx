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

function makeResponse(contentType: string, filename: string, byteLength: number) {
  const bytes = new Uint8Array(byteLength)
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
    expect(
      screen.getByText(/Browsers cannot preview TIFF; download it to inspect the result\./i),
    ).toBeInTheDocument()
  })
})
