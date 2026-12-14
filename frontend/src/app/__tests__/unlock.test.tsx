import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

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

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/unlock',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))

import UnlockPage from '../unlock/page'

describe('unlock page', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/unlock')
    URL.createObjectURL = vi.fn(() => 'blob:unlocked-result')
    URL.revokeObjectURL = vi.fn()
    mocks.push.mockReset()
    mocks.stashFile.mockReset()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.takeFile.mockReset()
    mocks.takeFile.mockResolvedValue(null)
    mocks.clearHandoff.mockReset()
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.submitJob.mockReset()
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/pdf'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="unlocked_doc.pdf"'
              : null,
      },
      blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
      json: async () => ({}),
    })
  })

  function upload() {
    const file = new File(['%PDF-1.4'], 'restricted.pdf', { type: 'application/pdf' })
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  }

  it('submits restriction-only PDFs even when no password is typed', async () => {
    render(<UnlockPage />)
    upload()

    const button = await screen.findByRole('button', { name: /Unlock PDF/ })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/unlock')
    // An empty password is dropped by multipart, which is what the backend now expects
    // for an owner-only file - the page must not block the submit locally.
    expect(form.get('file')).toBeInstanceOf(File)
    expect(form.get('password')).toBe('')
  })

  it('shows Continue in Compress PDF when returnTo=%2Fcompress and hands off the unlocked file back', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    render(<UnlockPage />)
    upload()

    const submitButton = await screen.findByRole('button', { name: /Unlock PDF/ })
    fireEvent.click(submitButton)

    const continueButton = await screen.findByRole('button', {
      name: /Continue in Compress PDF/i,
    })
    fireEvent.click(continueButton)

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    expect(mocks.stashFile.mock.calls[0][0]).toBe('/compress')
    expect(mocks.stashFile.mock.calls[0][1]).toBeInstanceOf(File)
    expect(mocks.push).toHaveBeenCalledWith('/compress')
  })

  it('ignores external or invalid returnTo values and keeps the standard success screen', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=https%3A%2F%2Fevil.example')
    render(<UnlockPage />)
    upload()

    const submitButton = await screen.findByRole('button', { name: /Unlock PDF/ })
    fireEvent.click(submitButton)

    expect(await screen.findByRole('heading', { name: 'PDF Unlocked!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
  })
})
