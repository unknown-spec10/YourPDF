import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useInlinePdfUnlock } from '@/hooks/useInlinePdfUnlock'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/crop-pdf',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: vi.fn().mockResolvedValue(null),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: vi.fn().mockResolvedValue(undefined),
}))

import InlinePdfUnlockCard from '../InlinePdfUnlockCard'

function okPdfResponse(bytes = '%PDF-1.4 unlocked') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/pdf' : null,
    },
    blob: async () => new Blob([bytes], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

function errorResponse(status: number, detail: string) {
  return {
    ok: false,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => ({ detail }),
    blob: async () => new Blob(),
  }
}

describe('InlinePdfUnlockCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('toggles password visibility, submits via Enter/button with caller AbortSignal, calls onUnlocked, and clears password', async () => {
    let resolveFetch!: (value: unknown) => void
    mocks.submitJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )

    const lockedFile = new File(['%PDF-encrypted'], 'Q4-Board-Deck-Locked.pdf', {
      type: 'application/pdf',
    })
    const onUnlocked = vi.fn()
    const onChooseAnotherFile = vi.fn()

    render(
      <InlinePdfUnlockCard
        file={lockedFile}
        route="/crop-pdf"
        actionVerb="cropping"
        onUnlocked={onUnlocked}
        onChooseAnotherFile={onChooseAnotherFile}
      />,
    )

    expect(screen.getByText('This PDF is password-protected')).toBeInTheDocument()
    expect(
      screen.getByText('Enter the password to unlock and continue cropping in place.'),
    ).toBeInTheDocument()

    const input = screen.getByLabelText('PDF password') as HTMLInputElement
    expect(input.type).toBe('password')

    const toggle = screen.getByRole('button', { name: 'Show password' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    fireEvent.change(input, { target: { value: 'super-secret' } })
    fireEvent.submit(input.closest('form')!)

    // Loading state and caller-owned AbortSignal passed to submitJob.
    expect(await screen.findByText('Unlocking PDF...')).toBeInTheDocument()
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    const [endpoint, formData, signal] = mocks.submitJob.mock.calls[0] as [
      string,
      FormData,
      AbortSignal,
    ]
    expect(endpoint).toBe('/api/v1/unlock')
    expect(formData.get('file')).toBe(lockedFile)
    expect(formData.get('password')).toBe('super-secret')
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal.aborted).toBe(false)

    await act(async () => {
      resolveFetch(okPdfResponse())
    })

    await waitFor(() => {
      expect(onUnlocked).toHaveBeenCalledTimes(1)
    })
    const unlockedFile = onUnlocked.mock.calls[0][0] as File
    expect(unlockedFile).toBeInstanceOf(File)
    expect(unlockedFile).not.toBe(lockedFile)
    expect(unlockedFile.name).toBe('Q4-Board-Deck-Locked.pdf')
    expect(unlockedFile.type).toBe('application/pdf')

    // Password is cleared immediately and never written to storage.
    expect(input.value).toBe('')
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it('allows submitting an empty password for restriction-only PDFs', async () => {
    mocks.submitJob.mockResolvedValueOnce(okPdfResponse())
    const lockedFile = new File(['%PDF-restricted'], 'restricted.pdf', {
      type: 'application/pdf',
    })
    const onUnlocked = vi.fn()

    render(
      <InlinePdfUnlockCard
        file={lockedFile}
        route="/crop-pdf"
        onUnlocked={onUnlocked}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    await waitFor(() => {
      expect(onUnlocked).toHaveBeenCalledTimes(1)
    })
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/unlock')
    expect(formData.get('password')).toBeNull()
  })

  it('displays wrong-password and 429 rate-limit errors inline in role="alert" and keeps fallback handoff available', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(errorResponse(400, 'Incorrect password. Please try again.'))
      .mockResolvedValueOnce(
        errorResponse(429, 'Too many incorrect passwords. Wait a minute and try again.'),
      )

    const lockedFile = new File(['%PDF-encrypted'], 'locked.pdf', { type: 'application/pdf' })
    const onUnlocked = vi.fn()

    render(
      <InlinePdfUnlockCard
        file={lockedFile}
        route="/sign"
        actionVerb="signing"
        onUnlocked={onUnlocked}
      />,
    )

    const input = screen.getByLabelText('PDF password')
    fireEvent.change(input, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Incorrect password. Please try again.')
    expect(onUnlocked).not.toHaveBeenCalled()

    // Retry and hit HTTP 429 rate limit
    fireEvent.change(input, { target: { value: 'still-wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many incorrect passwords. Wait a minute and try again.',
    )

    // Fallback "Open Unlock PDF" uses useToolHandoffs
    fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))
    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fsign')
    })
  })

  it('keeps a newer file unlock busy when an aborted request finishes late', async () => {
    const fileA = new File(['%PDF-a'], 'a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-b'], 'b.pdf', { type: 'application/pdf' })
    const onUnlocked = vi.fn()
    let resolveA!: (value: unknown) => void
    let resolveB!: (value: unknown) => void
    mocks.submitJob
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve
          }),
      )

    const { result, rerender } = renderHook(
      ({ file }: { file: File }) => useInlinePdfUnlock({ file, onUnlocked }),
      { initialProps: { file: fileA } },
    )

    let firstPromise!: Promise<boolean>
    act(() => {
      firstPromise = result.current.unlock()
    })
    const firstSignal = mocks.submitJob.mock.calls[0][2] as AbortSignal
    expect(firstSignal.aborted).toBe(false)

    rerender({ file: fileB })
    expect(firstSignal.aborted).toBe(true)
    await waitFor(() => {
      expect(result.current.isUnlocking).toBe(false)
    })

    let secondPromise!: Promise<boolean>
    act(() => {
      secondPromise = result.current.unlock()
    })
    await waitFor(() => {
      expect(result.current.isUnlocking).toBe(true)
    })
    expect(mocks.submitJob).toHaveBeenCalledTimes(2)

    // The aborted request from file A settles while file B's unlock is in flight.
    await act(async () => {
      resolveA(okPdfResponse())
      await firstPromise
    })
    expect(onUnlocked).not.toHaveBeenCalled()
    expect(result.current.isUnlocking).toBe(true)

    // File B's busy guard must still reject a concurrent unlock.
    let concurrentResult: boolean | undefined
    await act(async () => {
      concurrentResult = await result.current.unlock()
    })
    expect(concurrentResult).toBe(false)
    expect(mocks.submitJob).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveB(okPdfResponse())
      await expect(secondPromise).resolves.toBe(true)
    })
    expect(onUnlocked).toHaveBeenCalledTimes(1)
    expect(onUnlocked.mock.calls[0][0]).toBeInstanceOf(File)
  })

  it('aborts the in-flight unlock request when unmounted', async () => {
    let capturedSignal: AbortSignal | undefined
    mocks.submitJob.mockImplementation((_endpoint, _fd, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise(() => {})
    })

    const lockedFile = new File(['%PDF-encrypted'], 'locked.pdf', { type: 'application/pdf' })
    const { unmount } = render(
      <InlinePdfUnlockCard file={lockedFile} route="/redact" onUnlocked={vi.fn()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))
    await waitFor(() => {
      expect(capturedSignal).toBeDefined()
    })
    expect(capturedSignal?.aborted).toBe(false)

    unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })
})
