import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/compress',
}))

vi.mock('@/lib/handoff', () => ({
  takeFile: vi.fn().mockResolvedValue(null),
  stashFile: vi.fn().mockResolvedValue(undefined),
  clearHandoff: vi.fn().mockResolvedValue(undefined),
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
}))

import ToolShell from '../ToolShell'

type Mode = 'idle' | 'submitting' | 'done' | 'error'

function getLiveRegionsContaining(container: HTMLElement, text: string): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>('[role="status"], [role="alert"], [aria-live]'),
  )
  return candidates.filter((el) => el.textContent?.includes(text))
}

function ToolShellHarness({
  initialFile = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' }),
  useCustomDone = false,
}: {
  initialFile?: File | null
  useCustomDone?: boolean
}) {
  const [file, setFile] = useState<File | null>(initialFile)
  const [mode, setMode] = useState<Mode>('idle')

  return (
    <div>
      <button type="button" data-testid="external-nav">
        External Nav
      </button>
      <button type="button" onClick={() => setMode('submitting')}>
        Trigger Submit
      </button>
      <button type="button" onClick={() => setMode('done')}>
        Trigger Done
      </button>
      <button type="button" onClick={() => setMode('error')}>
        Trigger Error
      </button>
      <ToolShell
        icon={<span aria-hidden="true">PDF</span>}
        title="Compress PDF"
        subtitle="Reduce file size"
        file={file}
        onFileAccepted={setFile}
        onReset={() => {
          setFile(null)
          setMode('idle')
        }}
        onRetry={() => setMode('idle')}
        job={{
          isSubmitting: mode === 'submitting',
          isDone: mode === 'done',
          isError: mode === 'error',
          submitError: mode === 'error' ? 'Server rejected the PDF.' : null,
          downloadUrl: mode === 'done' ? 'blob:compressed' : null,
          fileName: mode === 'done' ? 'compressed_sample.pdf' : null,
        }}
        onSubmit={() => setMode('submitting')}
        submitLabel="Compress PDF"
        busyMessage="Compressing PDF..."
        doneTitle="PDF Compressed!"
        doneBody="Your compressed PDF is ready."
        doneContent={
          useCustomDone && mode === 'done' ? <div>Custom result panel</div> : undefined
        }
        downloadLabel="Download PDF"
        errorTitle="Compression Failed"
      />
    </div>
  )
}

describe('ToolShell accessibility (LiveStatusRegion + useJobFocus)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('announces busy and done in exactly one live region per transition and moves focus to completion heading', async () => {
    const { container } = render(<ToolShellHarness />)

    // Persistent live regions exist in DOM before any job starts.
    expect(screen.getByRole('status')).toHaveTextContent('')
    expect(screen.getByRole('alert')).toHaveTextContent('')

    // Submit starts -> exactly ONE live region carries busyMessage (ProgressBar does not duplicate it).
    fireEvent.click(screen.getByRole('button', { name: 'Compress PDF' }))

    await waitFor(() => {
      const matching = getLiveRegionsContaining(container, 'Compressing PDF...')
      expect(matching).toHaveLength(1)
      expect(matching[0]).toHaveAttribute('role', 'status')
      expect(matching[0]).toHaveAttribute('aria-live', 'polite')
    })

    // Job finishes -> exactly ONE live region carries doneTitle, and focus moves to completion heading.
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Done' }))

    const heading = await screen.findByRole('heading', { name: 'PDF Compressed!' })
    expect(heading).toHaveAttribute('tabindex', '-1')
    await waitFor(() => {
      expect(document.activeElement).toBe(heading)
    })
    const doneRegions = getLiveRegionsContaining(container, 'Compress PDF: PDF Compressed!')
    expect(doneRegions).toHaveLength(1)
    expect(doneRegions[0]).toHaveAttribute('role', 'status')
    expect(doneRegions[0]).toHaveAttribute('aria-live', 'polite')

    // Start over -> focus moves to labelled dropzone region, not BODY.
    fireEvent.click(screen.getByRole('button', { name: /Start over/i }))

    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
      expect(document.activeElement).toHaveAttribute('aria-label', 'Compress PDF upload')
    })
  })

  it('announces the actual error detail once assertively without triple-signaling via aria-describedby', async () => {
    const { container } = render(<ToolShellHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Submit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Error' }))

    const errorHeading = await screen.findByRole('heading', { name: 'Compression Failed' })
    expect(errorHeading).toHaveAttribute('tabindex', '-1')
    expect(errorHeading).not.toHaveAttribute('role', 'alert')
    expect(errorHeading).not.toHaveAttribute('aria-describedby')

    await waitFor(() => {
      expect(document.activeElement).toBe(errorHeading)
    })

    const errorRegions = getLiveRegionsContaining(container, 'Server rejected the PDF.')
    expect(errorRegions).toHaveLength(1)
    expect(errorRegions[0]).toHaveAttribute('role', 'alert')
    expect(errorRegions[0]).toHaveAttribute('aria-live', 'assertive')
    expect(errorRegions[0]).toHaveTextContent('Compression Failed')
    expect(errorRegions[0]).toHaveTextContent('Server rejected the PDF.')

    // Try again keeps the file and restores focus to the labelled workspace region.
    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Compress PDF' })).toBeInTheDocument()
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toHaveAttribute('aria-label', 'Compress PDF workspace')
    })
  })

  it('does not steal focus when the user has tabbed outside ToolShell while submitting', async () => {
    render(<ToolShellHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Submit' }))

    const externalNav = screen.getByTestId('external-nav')
    externalNav.focus()
    expect(document.activeElement).toBe(externalNav)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Done' }))
    await screen.findByRole('heading', { name: 'PDF Compressed!' })

    // Give rAF a chance to run and verify focus stays on the external button.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(document.activeElement).toBe(externalNav)
  })

  it('focuses the labelled custom doneContent region when doneContent replaces the default card', async () => {
    render(<ToolShellHarness useCustomDone />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Submit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Done' }))

    const customText = await screen.findByText('Custom result panel')
    await waitFor(() => {
      expect(document.activeElement).toBe(customText.parentElement)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
      expect(document.activeElement).toHaveAttribute('aria-label', 'Compress PDF: PDF Compressed!')
    })
  })
})
