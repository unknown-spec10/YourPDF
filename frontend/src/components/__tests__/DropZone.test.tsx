import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import DropZone, { type RejectedFile } from '../DropZone'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: 'Drop your PDF here' })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('DropZone mixed drops', () => {
  it('accepts supported files and reports structured rejection reasons for unsupported ones', async () => {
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
    const rejections = onFilesRejected.mock.calls[0][0] as RejectedFile[]
    expect(rejections.map((item) => ({ name: item.file.name, reason: item.reason }))).toEqual([
      { name: 'notes.txt', reason: 'invalid-type' },
    ])
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Invalid file type. Only .PDF files are supported.')
    expect(screen.getByRole('button', { name: 'Drop your PDF here' })).toHaveAttribute(
      'aria-describedby',
      alert.id,
    )
  })

  it('classifies oversized PDFs as too-large in mixed drops', async () => {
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

    const validPdf = new File(['%PDF-1.4'], 'valid.pdf', { type: 'application/pdf' })
    const oversizedPdf = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedPdf, 'size', { value: 31 * 1024 * 1024 })

    dropFiles([validPdf, oversizedPdf])

    await waitFor(() => expect(onFilesAccepted).toHaveBeenCalledTimes(1))
    expect(onFilesRejected).toHaveBeenCalledTimes(1)
    const rejections = onFilesRejected.mock.calls[0][0] as RejectedFile[]
    expect(rejections.map((item) => ({ name: item.file.name, reason: item.reason }))).toEqual([
      { name: 'huge.pdf', reason: 'too-large' },
    ])
  })

  it('clears the error alert when a valid PDF is dropped after a rejected file', async () => {
    const onFilesAccepted = vi.fn()
    render(
      <DropZone
        onFileAccepted={vi.fn()}
        onFilesAccepted={onFilesAccepted}
        multiple
      />,
    )

    dropFiles([new File(['notes'], 'notes.txt', { type: 'text/plain' })])
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invalid file type. Only .PDF files are supported.',
    )

    dropFiles([new File(['%PDF-1.4'], 'valid.pdf', { type: 'application/pdf' })])
    await waitFor(() => expect(onFilesAccepted).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Drop your PDF here' })).not.toHaveAttribute(
      'aria-describedby',
    )
  })
})

describe('DropZone accessibility', () => {
  it('exposes a labeled file input and a single focusable button root', () => {
    const { container } = render(
      <DropZone onFileAccepted={vi.fn()} placeholderText="Upload contract PDF" />,
    )

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    const button = buttons[0]
    expect(button).toHaveAttribute('aria-label', 'Upload contract PDF')
    expect(button).toHaveAttribute('tabindex', '0')
    expect(button).toHaveAttribute('aria-disabled', 'false')
    expect(button).not.toHaveAttribute('aria-describedby')
    expect(container.querySelector('[role="presentation"]')).toBeNull()

    const fileInput = container.querySelector('input[type="file"]')
    expect(fileInput).not.toBeNull()
    expect(fileInput).toHaveAttribute('aria-label', 'Upload contract PDF')
    // The root is the ONLY tab stop: the hidden input must stay out of tab order.
    expect(fileInput).toHaveAttribute('tabindex', '-1')
  })

  it('opens the file picker from the keyboard (Enter and Space)', () => {
    const { container } = render(<DropZone onFileAccepted={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Drop your PDF here' })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {})

    button.focus()
    expect(button).toHaveFocus()
    fireEvent.keyDown(button, { key: 'Enter' })
    expect(clickSpy).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(button, { key: ' ' })
    expect(clickSpy).toHaveBeenCalledTimes(2)
  })

  it('announces the rejection reason (not "Release to upload") during a rejected drag', async () => {
    render(<DropZone onFileAccepted={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Drop your PDF here' })

    fireEvent.dragEnter(button, {
      dataTransfer: {
        files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })],
        types: ['Files'],
      },
    })
    fireEvent.dragOver(button, {
      dataTransfer: {
        files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })],
        types: ['Files'],
      },
    })

    const heading = screen.getByRole('heading', { level: 2 })
    await waitFor(() => {
      expect(heading).toHaveTextContent('This file type is not supported')
    })
    expect(button).toHaveAttribute('aria-describedby', heading.id)
  })

  it('removes the dropzone from tab order and marks aria-disabled when disabled', () => {
    render(<DropZone onFileAccepted={vi.fn()} disabled />)

    const button = screen.getByRole('button', { name: 'Drop your PDF here' })
    expect(button).toHaveAttribute('tabindex', '-1')
    expect(button).toHaveAttribute('aria-disabled', 'true')
  })

  it('links error messages via aria-describedby while keeping aria-label stable', () => {
    render(
      <DropZone
        onFileAccepted={vi.fn()}
        placeholderText="Drop your PDF here"
        error="File exceeds maximum size."
      />,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('File exceeds maximum size.')
    const button = screen.getByRole('button', { name: 'Drop your PDF here' })
    expect(button).toHaveAttribute('aria-describedby', alert.id)
  })
})

describe('DropZone capacity footer', () => {
  it('shows per-request limit by default when batch mode is not enabled', () => {
    render(<DropZone onFileAccepted={vi.fn()} />)

    expect(screen.getByText('Maximum 30 MB per request')).toBeInTheDocument()
  })

  it('shows inline batch file count and per-file size limit while preserving custom prompt and error copy', async () => {
    const prompt = 'Drop your image here (JPG, PNG, WEBP, HEIC, or AVIF)'
    render(
      <DropZone
        onFileAccepted={vi.fn()}
        onFilesAccepted={vi.fn()}
        multiple
        batchEnabled
        placeholderText={prompt}
      />,
    )

    expect(screen.getByRole('heading', { level: 2, name: prompt })).toBeInTheDocument()
    const button = screen.getByRole('button', { name: prompt })
    expect(button).toHaveAttribute('aria-label', prompt)
    expect(screen.getByText('1 to 20 files · Maximum 30 MB per file')).toBeInTheDocument()

    const oversizedPdf = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedPdf, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.drop(button, { dataTransfer: { files: [oversizedPdf], types: ['Files'] } })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'File is too large. The limit is 30 MB per file.',
    )
  })
})
