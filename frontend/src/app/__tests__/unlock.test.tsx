import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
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

  it('shows ReturnOriginBanner on arrival with returnTo=%2Fcompress and resets state when Change file is clicked', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    render(<UnlockPage />)
    upload()

    expect(
      await screen.findByText(/Sent from Compress PDF after a password-protected PDF error/i),
    ).toBeInTheDocument()

    const passwordInput = screen.getByLabelText('Enter current password')
    fireEvent.change(passwordInput, { target: { value: 'secret' } })
    expect(passwordInput).toHaveValue('secret')

    fireEvent.click(screen.getByRole('button', { name: 'Change file' }))
    expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(screen.queryByLabelText('Enter current password')).not.toBeInTheDocument()
  })

  it('omits ReturnOriginBanner on standalone /unlock visits', async () => {
    render(<UnlockPage />)
    upload()

    await screen.findByRole('button', { name: /Unlock PDF/ })
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Sent from/i)).not.toBeInTheDocument()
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

    await screen.findByRole('button', { name: /Unlock PDF/ })
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    const submitButton = screen.getByRole('button', { name: /Unlock PDF/ })
    fireEvent.click(submitButton)

    expect(await screen.findByRole('heading', { name: 'PDF Unlocked!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
  })

  it('toggles password visibility and resets visibility on file replacement and reset', async () => {
    render(<UnlockPage />)
    upload()

    const passwordInput = await screen.findByLabelText('Enter current password')
    const toggle = screen.getByRole('button', { name: 'Show password' })

    expect(passwordInput).toHaveAttribute('type', 'password')
    expect(toggle).toHaveAttribute('title', 'Show password')

    fireEvent.click(toggle)
    expect(passwordInput).toHaveAttribute('type', 'text')
    expect(toggle).toHaveAttribute('aria-label', 'Hide password')
    expect(toggle).toHaveAttribute('title', 'Hide password')

    // Replace file while settings stay mounted
    const replaceButton = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceButton.nextElementSibling as HTMLInputElement
    const replacement = new File(['%PDF-1.4'], 'other.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })

    expect(screen.getByLabelText('Enter current password')).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Show password' })).toHaveAttribute(
      'title',
      'Show password',
    )

    // Reveal again, then remove file and re-upload
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(screen.getByLabelText('Enter current password')).toHaveAttribute('type', 'text')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    upload()

    expect(await screen.findByLabelText('Enter current password')).toHaveAttribute(
      'type',
      'password',
    )
  })

  it('clears returnTo, handoff entry, banner, and Continue button after clicking Change file', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress&keep=1#top')
    render(<UnlockPage />)
    upload()

    expect(
      await screen.findByText(/Sent from Compress PDF after a password-protected PDF error/i),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change file' }))

    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(window.location.search).toBe('?keep=1')
    expect(window.location.hash).toBe('#top')
    expect(mocks.clearHandoff).toHaveBeenCalledWith('/unlock')

    upload()
    const submitButton = await screen.findByRole('button', { name: /Unlock PDF/ })
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    fireEvent.click(submitButton)
    expect(await screen.findByRole('heading', { name: 'PDF Unlocked!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
  })

  it('clears return context when replacing an active file via Replace button or clipboard paste', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    render(<UnlockPage />)
    upload()

    expect(
      await screen.findByText(/Sent from Compress PDF after a password-protected PDF error/i),
    ).toBeInTheDocument()
    expect(window.location.search).toBe('?returnTo=%2Fcompress')

    // Replace via file-bar Replace button
    const replaceButton = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceButton.nextElementSibling as HTMLInputElement
    const replacement = new File(['%PDF-1.4'], 'other.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/ }))
    expect(await screen.findByRole('heading', { name: 'PDF Unlocked!' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in/i })).toBeNull()
  })

  it('clears return context when replacing an active file via clipboard paste', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    render(<UnlockPage />)
    upload()

    expect(
      await screen.findByText(/Sent from Compress PDF after a password-protected PDF error/i),
    ).toBeInTheDocument()

    const pasted = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' })
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { files: [pasted], items: [] },
    })
    act(() => {
      window.dispatchEvent(pasteEvent)
    })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()
  })

  it('clears return context when escalating to batch mode via Add more files', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    render(<UnlockPage />)
    upload()

    expect(
      await screen.findByText(/Sent from Compress PDF after a password-protected PDF error/i),
    ).toBeInTheDocument()

    const addMoreButton = screen.getByRole('button', { name: 'Add more files' })
    const addMoreInput = addMoreButton.nextElementSibling as HTMLInputElement
    const secondFile = new File(['%PDF-1.4\nsecond'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(addMoreInput, { target: { files: [secondFile] } })

    await waitFor(() => expect(window.location.search).toBe(''))
    expect(screen.queryByRole('button', { name: 'Change file' })).not.toBeInTheDocument()
  })

  it('clears stale return handoff error on retry via Adjust settings', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    mocks.stashFile.mockRejectedValueOnce(new Error('quota exceeded'))

    render(<UnlockPage />)
    upload()

    fireEvent.click(await screen.findByRole('button', { name: /Unlock PDF/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Continue in Compress PDF/i }))

    const errorMessage =
      'Could not prepare this file for Compress PDF — download it and open it there manually.'
    expect(await screen.findByText(errorMessage)).toBeInTheDocument()

    // Retrying via Adjust settings resets the job and clears the stale return error
    fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
    fireEvent.click(await screen.findByRole('button', { name: /Unlock PDF/ }))

    const continueBtn = await screen.findByRole('button', { name: /Continue in Compress PDF/i })
    expect(screen.queryByText(errorMessage)).not.toBeInTheDocument()

    fireEvent.click(continueBtn)
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/compress'))
  })
})
