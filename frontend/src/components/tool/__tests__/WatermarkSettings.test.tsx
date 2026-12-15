import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WatermarkSettings from '@/components/tool/WatermarkSettings'
import { useWatermarkSettings } from '@/hooks/useWatermarkSettings'

const COLOR_OPTIONS = [
  { value: 'gray', label: 'Gray', hex: '#888888' },
  { value: 'black', label: 'Black', hex: '#000000' },
]

function WatermarkSettingsHarness() {
  const settings = useWatermarkSettings()
  return (
    <WatermarkSettings
      settings={settings}
      headerLabel="Watermark"
      colorOptions={COLOR_OPTIONS}
      textPlaceholder="Enter watermark text"
    />
  )
}

describe('WatermarkSettings logo preview lifecycle', () => {
  beforeEach(() => {
    let seq = 0
    URL.createObjectURL = vi.fn(() => `blob:watermark-logo-${++seq}`)
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the logo card and Remove button visible during server fallback loading, failure, and retry', async () => {
    let resolveFirst!: (value: Response) => void
    const firstFetch = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => firstFetch)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: async () => new Blob(['jpeg-logo'], { type: 'image/jpeg' }),
      } as unknown as Response)

    render(<WatermarkSettingsHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Image' }))

    const input = screen.getByLabelText('Upload watermark image') as HTMLInputElement
    const heicLogo = new File([new Uint8Array([0, 0, 0, 24])], 'company-logo.heic', {
      type: 'image/heic',
    })
    fireEvent.change(input, { target: { files: [heicLogo] } })

    const img = screen.getByAltText('company-logo.heic')
    expect(screen.getByText('company-logo.heic')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()

    // Trigger native decode failure -> enters loading-server; card + Remove stay visible
    fireEvent.error(img)

    expect(screen.getByText('company-logo.heic')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
    expect(screen.getByTestId('watermark-logo-loading')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

    // Server preview fails -> format badge + Retry + Remove all visible
    resolveFirst({
      ok: false,
      status: 500,
      headers: new Headers(),
    } as unknown as Response)

    expect(await screen.findByTestId('watermark-logo-format-badge')).toHaveTextContent('HEIC')
    expect(screen.getByText('company-logo.heic')).toBeInTheDocument()
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()

    // Click Retry -> recovers and renders server preview thumbnail
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const recoveredImg = await screen.findByAltText('company-logo.heic')
    expect(recoveredImg).toHaveAttribute('src', 'blob:watermark-logo-2')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

    // Remove button clears logo back to upload dropzone button
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.queryByText('company-logo.heic')).toBeNull()
    expect(screen.getByText('Upload watermark image')).toBeInTheDocument()
  })
})
