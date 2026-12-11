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
}))

import ToolShell from '../ToolShell'

type Mode = 'idle' | 'submitting' | 'done' | 'error'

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

  it('announces busy, done, and moves focus to the completion heading and back on Start over', async () => {
    render(<ToolShellHarness />)

    // Persistent live regions exist in DOM before any job starts.
    expect(screen.getByRole('status')).toHaveTextContent('')
    expect(screen.getByRole('alert')).toHaveTextContent('')

    // Submit starts -> polite announcement + focus moves off BODY.
    fireEvent.click(screen.getByRole('button', { name: 'Compress PDF' }))

    await waitFor(() => {
      const statuses = screen.getAllByRole('status')
      expect(statuses.some((el) => el.textContent?.includes('Compressing PDF...'))).toBe(true)
    })
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body)
    })

    // Job finishes -> polite announcement + focus moves to completion heading (tabIndex=-1).
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Done' }))

    const heading = await screen.findByRole('heading', { name: 'PDF Compressed!' })
    expect(heading).toHaveAttribute('tabindex', '-1')
    await waitFor(() => {
      expect(document.activeElement).toBe(heading)
    })
    expect(screen.getByRole('status')).toHaveTextContent('Compress PDF: PDF Compressed!')

    // Start over -> focus moves to dropzone container, not BODY.
    fireEvent.click(screen.getByRole('button', { name: /Start over/i }))

    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
    })
  })

  it('announces errors assertively, focuses error heading, and restores focus to workspace on Try again', async () => {
    render(<ToolShellHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Submit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Error' }))

    const errorHeading = await screen.findByRole('heading', { name: 'Compression Failed' })
    expect(errorHeading).toHaveAttribute('tabindex', '-1')
    expect(errorHeading).not.toHaveAttribute('role', 'alert')

    await waitFor(() => {
      expect(document.activeElement).toBe(errorHeading)
    })
    expect(errorHeading).toHaveAccessibleDescription('Server rejected the PDF.')
    expect(screen.getByRole('alert')).toHaveTextContent('Compress PDF: Compression Failed')

    // Try again keeps the file and restores focus to the workspace container.
    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Compress PDF' })).toBeInTheDocument()
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
    })
  })

  it('focuses the custom doneContent wrapper when doneContent replaces the default card', async () => {
    render(<ToolShellHarness useCustomDone />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Submit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Done' }))

    const customText = await screen.findByText('Custom result panel')
    await waitFor(() => {
      expect(document.activeElement).toBe(customText.parentElement)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
    })
  })
})
