import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import DropZone from '../DropZone'

function dropFiles(files: File[]) {
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('DropZone mixed drops', () => {
  it('accepts supported files and reports the unsupported ones', async () => {
    const onFilesAccepted = vi.fn()
    const onFilesRejected = vi.fn()
    render(
      <DropZone
        onFileAccepted={vi.fn()}
        onFilesAccepted={onFilesAccepted}
        onFilesRejected={onFilesRejected}
        multiple
      />,
    )

    dropFiles([
      new File(['%PDF-1.4'], 'good.pdf', { type: 'application/pdf' }),
      new File(['notes'], 'notes.txt', { type: 'text/plain' }),
    ])

    await waitFor(() => expect(onFilesAccepted).toHaveBeenCalledTimes(1))
    expect(onFilesAccepted.mock.calls[0][0].map((file: File) => file.name)).toEqual(['good.pdf'])
    expect(onFilesRejected).toHaveBeenCalledTimes(1)
    expect(onFilesRejected.mock.calls[0][0].map((file: File) => file.name)).toEqual(['notes.txt'])
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid file type. Only .PDF files are supported.')
  })

  it('applies focus-visible outline styling to the focusable root instead of the inner card', () => {
    render(<DropZone onFileAccepted={vi.fn()} />)

    const root = document.querySelector('[role="presentation"]') as HTMLElement
    const innerCard = screen.getByRole('button')

    expect(root).toHaveAttribute('tabindex', '0')
    expect(root.className).toContain('outline-none')
    expect(root.className).toContain('focus-visible:outline-2')
    expect(root.className).toContain('focus-visible:outline-ring')
    expect(innerCard).toHaveAttribute('tabindex', '-1')
    expect(innerCard.className).not.toContain('focus-visible:outline-2')
  })
})
