import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
}))

import { MAX_FILE_SIZE_BYTES } from '@/lib/limits'
import EncryptedPdfBanner from '../EncryptedPdfBanner'

describe('EncryptedPdfBanner', () => {
  beforeEach(() => {
    mocks.push.mockReset()
    mocks.stashFile.mockReset()
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('stashes the file and navigates to /unlock with returnTo on one click', async () => {
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const onReset = vi.fn()

    render(
      <EncryptedPdfBanner
        file={file}
        returnRoute="/crop-pdf"
        onReset={onReset}
        message="This PDF is password-protected. Unlock it first before cropping its pages."
      />,
    )

    expect(
      screen.getByText('This PDF is password-protected. Unlock it first before cropping its pages.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Your file opens in Unlock PDF and returns to Crop PDF once unlocked.'),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Unlock this PDF' }))

    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', file)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcrop-pdf')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Choose another file' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('shows a size-limit warning and fallback link when the file exceeds MAX_FILE_SIZE_BYTES', async () => {
    const bigFile = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(bigFile, 'size', { value: MAX_FILE_SIZE_BYTES + 1 })

    render(<EncryptedPdfBanner file={bigFile} returnRoute="/watermark" />)

    fireEvent.click(screen.getByRole('button', { name: 'Unlock this PDF' }))

    expect(await screen.findByText(/handoff limit/i)).toBeInTheDocument()
    const fallbackLink = screen.getByRole('link', { name: 'Open Unlock PDF' })
    expect(fallbackLink).toHaveAttribute('href', '/unlock?returnTo=%2Fwatermark')
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
})
