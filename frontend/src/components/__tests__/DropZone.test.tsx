import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import DropZone from '../DropZone'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: 'Drop your PDF here' })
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
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Invalid file type. Only .PDF files are supported.')
    expect(screen.getByRole('button', { name: 'Drop your PDF here' })).toHaveAttribute(
      'aria-describedby',
      alert.id,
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

    const heading = screen.getByRole('heading', { level: 3 })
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
