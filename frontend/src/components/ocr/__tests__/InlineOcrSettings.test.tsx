import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { resetOcrLanguagesCache } from '@/lib/ocr'

const SERVER_LANGUAGES = [
  { code: 'eng', label: 'English' },
  { code: 'deu', label: 'German' },
  { code: 'fra', label: 'French' },
]

function InlineOcrSettingsHarness({
  languageInputId = 'test-inline-ocr-language-search',
  disabled = false,
  disabledReason,
}: {
  languageInputId?: string
  disabled?: boolean
  disabledReason?: string
}) {
  const ocr = useInlineOcrOptions()
  return (
    <InlineOcrSettings
      options={ocr}
      languageInputId={languageInputId}
      disabled={disabled}
      disabledReason={disabledReason}
    />
  )
}

describe('InlineOcrSettings', () => {
  beforeEach(() => {
    resetOcrLanguagesCache()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('renders OCR Mode buttons, binds languageInputId, and renders scan cleanup controls', async () => {
    render(<InlineOcrSettingsHarness languageInputId="pdf-to-docx-language-search" />)

    expect(await screen.findByText('3 languages installed on server')).toBeInTheDocument()

    const modeGroup = screen.getByRole('group', { name: 'OCR Mode' })
    expect(modeGroup).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Always OCR' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(screen.getByRole('button', { name: 'No OCR' })).toHaveAttribute('aria-pressed', 'false')

    const label = screen.getByText('Document Language')
    expect(label).toHaveAttribute('for', 'pdf-to-docx-language-search')

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    expect(combobox).toHaveAttribute('id', 'pdf-to-docx-language-search')
    expect(combobox).not.toBeDisabled()

    const checkbox = screen.getByLabelText('Clean up scans before OCR')
    expect(checkbox).toBeChecked()
    expect(checkbox).not.toBeDisabled()

    const tooltip = screen.getByRole('img', {
      name: 'Deskews scans and removes shadows. Digital pages stay untouched.',
    })
    expect(tooltip).toHaveAttribute(
      'title',
      'Deskews scans and removes shadows. Digital pages stay untouched.',
    )
    expect(
      screen.getByText('Deskews scans and removes shadows. Digital pages stay untouched.'),
    ).toBeInTheDocument()
  })

  it('keeps the language picker disabled while the server list is loading and enables it after resolution', async () => {
    let resolveFetch!: (value: unknown) => void
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
      ),
    )
    render(<InlineOcrSettingsHarness languageInputId="pending-language-search" />)

    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    expect(combobox).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Loading server languages...')

    await act(async () => {
      resolveFetch({ ok: true, json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }) })
    })

    await waitFor(() => expect(combobox).not.toBeDisabled())
    expect(screen.queryByText('Loading server languages...')).not.toBeInTheDocument()
  })

  it('suppresses the loading status while the OCR controls are disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(new Promise(() => {})),
    )
    render(
      <InlineOcrSettingsHarness
        languageInputId="disabled-loading-search"
        disabled
        disabledReason="OCR settings apply only to Editable text boxes mode."
      />,
    )

    expect(screen.queryByText('Loading server languages...')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Auto' })).toBeDisabled()
  })

  it('supports toggling scan cleanup, selecting languages, Always OCR, and No OCR modes', async () => {
    render(<InlineOcrSettingsHarness languageInputId="pdf-to-xlsx-language-search" />)

    await screen.findByText('3 languages installed on server')

    // Toggle scan cleanup off and back on in Auto mode
    const checkbox = screen.getByLabelText('Clean up scans before OCR')
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()

    // Select an additional language via OcrLanguagePicker
    const combobox = screen.getByRole('combobox', { name: 'Document language' })
    expect(combobox).toHaveAttribute('id', 'pdf-to-xlsx-language-search')
    fireEvent.focus(combobox)
    fireEvent.change(combobox, { target: { value: 'ger' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))
    expect(screen.getByRole('button', { name: 'Remove German' })).toBeInTheDocument()

    // Always OCR disables and unchecks scan cleanup while keeping language picker enabled
    fireEvent.click(screen.getByRole('button', { name: 'Always OCR' }))
    expect(screen.getByRole('button', { name: 'Always OCR' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'false')
    expect(checkbox).toBeDisabled()
    expect(checkbox).not.toBeChecked()
    expect(combobox).not.toBeDisabled()

    // No OCR disables both language picker and scan cleanup
    fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
    expect(screen.getByRole('button', { name: 'No OCR' })).toHaveAttribute('aria-pressed', 'true')
    expect(combobox).toBeDisabled()
    expect(checkbox).toBeDisabled()
    expect(checkbox).not.toBeChecked()
  })

  it('renders disabledReason as an accessible inline note only when disabled is true', async () => {
    const reason = 'OCR settings apply only to Editable text boxes mode.'
    const { rerender } = render(
      <InlineOcrSettingsHarness disabled={false} disabledReason={reason} />,
    )

    await screen.findByText('3 languages installed on server')
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    expect(screen.queryByText(reason)).not.toBeInTheDocument()

    rerender(<InlineOcrSettingsHarness disabled={true} disabledReason={reason} />)

    const note = screen.getByRole('note')
    expect(note).toHaveTextContent(reason)
    expect(screen.getByRole('button', { name: 'Auto' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Document language' })).toBeDisabled()
    expect(screen.getByLabelText('Clean up scans before OCR')).toBeDisabled()
  })
})
