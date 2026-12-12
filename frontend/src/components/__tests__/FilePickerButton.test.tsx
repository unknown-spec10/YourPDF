import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import FilePickerButton from '../FilePickerButton'

describe('FilePickerButton', () => {
  it('renders a native button and a hidden non-focusable file input', () => {
    render(
      <FilePickerButton accept="application/pdf,.pdf" multiple onFilesSelected={vi.fn()}>
        Add files
      </FilePickerButton>,
    )

    const button = screen.getByRole('button', { name: 'Add files' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).not.toBeDisabled()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).toBeInTheDocument()
    expect(input).toHaveClass('hidden')
    expect(input).toHaveAttribute('tabindex', '-1')
    expect(input).toHaveAttribute('aria-hidden', 'true')
    expect(input).toHaveAttribute('accept', 'application/pdf,.pdf')
    expect(input).toHaveAttribute('multiple')
  })

  it('uses explicit ariaLabel for icon-only or slot-specific accessible names', () => {
    render(
      <FilePickerButton ariaLabel="Replace Original PDF" onFilesSelected={vi.fn()}>
        <span className="hidden sm:inline">Replace</span>
      </FilePickerButton>,
    )

    const button = screen.getByRole('button', { name: 'Replace Original PDF' })
    expect(button).toHaveAttribute('aria-label', 'Replace Original PDF')
  })

  it('triggers the hidden file input click when activated by click or keyboard', () => {
    render(
      <FilePickerButton onFilesSelected={vi.fn()}>
        Replace
      </FilePickerButton>,
    )

    const button = screen.getByRole('button', { name: 'Replace' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {})

    button.focus()
    expect(button).toHaveFocus()

    fireEvent.click(button)
    expect(clickSpy).toHaveBeenCalledTimes(1)
  })

  it('forwards selected files and resets input value so the same file can be re-selected', () => {
    const onFilesSelected = vi.fn()
    render(
      <FilePickerButton multiple onFilesSelected={onFilesSelected}>
        Add files
      </FilePickerButton>,
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const first = new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })
    const second = new File(['%PDF-1.4'], 'doc2.pdf', { type: 'application/pdf' })

    Object.defineProperty(input, 'value', {
      writable: true,
      value: 'C:\\fakepath\\doc.pdf',
    })

    fireEvent.change(input, { target: { files: [first, second] } })

    expect(onFilesSelected).toHaveBeenCalledTimes(1)
    expect(onFilesSelected).toHaveBeenCalledWith([first, second])
    expect(input.value).toBe('')
  })

  it('does not invoke onFilesSelected when no files are chosen and still resets value', () => {
    const onFilesSelected = vi.fn()
    render(
      <FilePickerButton onFilesSelected={onFilesSelected}>
        Replace
      </FilePickerButton>,
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    Object.defineProperty(input, 'value', {
      writable: true,
      value: 'C:\\fakepath\\doc.pdf',
    })

    fireEvent.change(input, { target: { files: [] } })

    expect(onFilesSelected).not.toHaveBeenCalled()
    expect(input.value).toBe('')
  })

  it('forwards disabled state to both button and input and blocks activation', () => {
    render(
      <FilePickerButton disabled onFilesSelected={vi.fn()}>
        Add more files
      </FilePickerButton>,
    )

    const button = screen.getByRole('button', { name: 'Add more files' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {})

    expect(button).toBeDisabled()
    expect(input).toBeDisabled()

    fireEvent.click(button)
    expect(clickSpy).not.toHaveBeenCalled()
  })
})
