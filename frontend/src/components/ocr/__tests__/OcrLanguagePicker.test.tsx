import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import OcrLanguagePicker from '../OcrLanguagePicker'

const SAMPLE_LANGUAGES = [
  { code: 'eng', label: 'English' },
  { code: 'ara', label: 'Arabic' },
  { code: 'ben', label: 'Bengali' },
  { code: 'deu', label: 'German' },
] as const

function ControlledPicker({
  initial = ['eng'],
  maxLanguages = 3,
}: {
  initial?: string[]
  maxLanguages?: number
}) {
  const [selected, setSelected] = useState<string[]>(initial)
  return (
    <OcrLanguagePicker
      languages={SAMPLE_LANGUAGES}
      selected={selected}
      onChange={setSelected}
      maxLanguages={maxLanguages}
      ariaLabel="Document language"
    />
  )
}

describe('OcrLanguagePicker accessibility and behavior', () => {
  it('omits aria-controls when closed and binds it only while the listbox is mounted', () => {
    render(<ControlledPicker />)

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    expect(combobox).toHaveAttribute('aria-expanded', 'false')
    expect(combobox).not.toHaveAttribute('aria-controls')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    fireEvent.focus(combobox)
    expect(combobox).toHaveAttribute('aria-expanded', 'true')
    expect(combobox).toHaveAttribute('aria-controls', 'ocr-language-search-listbox')
    const listbox = screen.getByRole('listbox', { name: 'Available OCR languages' })
    expect(listbox).toHaveAttribute('id', 'ocr-language-search-listbox')

    fireEvent.keyDown(combobox, { key: 'Escape' })
    expect(combobox).toHaveAttribute('aria-expanded', 'false')
    expect(combobox).not.toHaveAttribute('aria-controls')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('renders options directly as role="option" with zero nested interactive controls', () => {
    render(<ControlledPicker />)

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    fireEvent.focus(combobox)

    const listbox = screen.getByRole('listbox', { name: 'Available OCR languages' })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(listbox.children).toHaveLength(3)

    for (const child of Array.from(listbox.children)) {
      expect(child).toHaveAttribute('role', 'option')
      expect(
        child.querySelector('button, a, input, select, textarea, [tabindex]'),
      ).toBeNull()
    }
  })

  it('announces empty searches via role="status" outside any listbox and removes aria-controls', () => {
    render(<ControlledPicker />)

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    fireEvent.focus(combobox)
    fireEvent.change(combobox, { target: { value: 'zzzzz' } })

    expect(combobox).toHaveAttribute('aria-expanded', 'false')
    expect(combobox).not.toHaveAttribute('aria-controls')
    expect(combobox).not.toHaveAttribute('aria-activedescendant')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('No matching languages')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status.closest('[role="listbox"]')).toBeNull()
  })

  it('gives chip remove buttons at least a 24x24 target size and hides decorative icons', () => {
    render(<ControlledPicker initial={['eng', 'deu']} />)

    const removeEnglish = screen.getByRole('button', { name: 'Remove English' })
    expect(removeEnglish).toHaveClass('inline-flex', 'min-h-6', 'min-w-6', 'items-center', 'justify-center')
    const icon = removeEnglish.querySelector('svg')
    expect(icon).toHaveAttribute('aria-hidden', 'true')
  })

  it('selects an option on click, preserves focus on mousedown, and supports Backspace removal', () => {
    const onChange = vi.fn()
    render(
      <OcrLanguagePicker
        languages={SAMPLE_LANGUAGES}
        selected={['eng']}
        onChange={onChange}
        ariaLabel="Document language"
      />,
    )

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    fireEvent.focus(combobox)

    const germanOption = screen.getByRole('option', { name: /German/ })
    const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    germanOption.dispatchEvent(mouseDownEvent)
    expect(mouseDownEvent.defaultPrevented).toBe(true)

    fireEvent.click(germanOption)
    expect(onChange).toHaveBeenCalledWith(['eng', 'deu'])

    fireEvent.keyDown(combobox, { key: 'Backspace' })
    expect(onChange).toHaveBeenLastCalledWith([])
  })
})
