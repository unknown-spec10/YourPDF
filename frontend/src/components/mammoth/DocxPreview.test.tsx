import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const convertToHtml = vi.hoisted(() => vi.fn())

vi.mock('mammoth', () => ({
  default: { convertToHtml },
}))

import DocxPreview from './DocxPreview'

function makeDocxFile(name = 'sample.docx', content = 'docx-bytes', lastModified = 1000) {
  const file = new File([content], name, {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    lastModified,
  })
  if (typeof file.arrayBuffer !== 'function') {
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(content).buffer,
    })
  }
  return file
}

describe('DocxPreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders default variant loading state, sanitized HTML, and caption', async () => {
    let resolveConvert!: (value: { value: string }) => void
    convertToHtml.mockReturnValue(
      new Promise<{ value: string }>((resolve) => {
        resolveConvert = resolve
      }),
    )

    const { container } = render(
      <DocxPreview
        source={makeDocxFile()}
        className="mt-3"
        loadingLabel="Rendering document preview…"
        unavailableText="Preview unavailable."
        caption="Live preview caption."
      />,
    )

    const loadingRegion = container.querySelector('[aria-live="polite"]')
    expect(loadingRegion).toBeInTheDocument()
    expect(loadingRegion).toHaveClass('rounded-lg', 'bg-background', 'p-4', 'mt-3')
    expect(screen.getByText('Rendering document preview…')).toBeInTheDocument()

    resolveConvert({
      value:
        '<h1>Report</h1><p>Safe text</p><script>alert(1)</script><img src="data:image/png;base64,AAAA" onerror="alert(2)" />',
    })

    expect(await screen.findByRole('heading', { level: 1, name: 'Report' })).toBeInTheDocument()
    expect(screen.getByText('Safe text')).toBeInTheDocument()
    expect(screen.getByText('Live preview caption.')).toBeInTheDocument()

    expect(container.querySelector('script')).toBeNull()
    const img = container.querySelector('img')
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAAA')
    expect(img).not.toHaveAttribute('onerror')

    const scrollBox = container.querySelector('.max-h-\\[480px\\]')
    expect(scrollBox).toBeInTheDocument()
    expect(scrollBox).toHaveClass('rounded-lg', 'bg-background', 'p-4', 'text-left')
  })

  it('renders compact variant styles and omits caption when undefined or empty', async () => {
    let resolveConvert!: (value: { value: string }) => void
    convertToHtml.mockReturnValue(
      new Promise<{ value: string }>((resolve) => {
        resolveConvert = resolve
      }),
    )

    const { container, rerender } = render(
      <DocxPreview
        source={makeDocxFile('card.docx')}
        variant="compact"
        loadingLabel="Rendering preview…"
        unavailableText="Live preview unavailable for this file."
      />,
    )

    const loadingRegion = container.querySelector('[aria-live="polite"]')
    expect(loadingRegion).toBeInTheDocument()
    expect(loadingRegion).toHaveClass('rounded-md', 'bg-surface', 'p-3')
    expect(screen.getByText('Rendering preview…')).toBeInTheDocument()
    expect(container.querySelector('.h-3.w-3')).toBeInTheDocument()
    expect(container.querySelectorAll('.h-2\\.5')).toHaveLength(3)

    resolveConvert({ value: '<p>Compact card body</p>' })

    expect(await screen.findByText('Compact card body')).toBeInTheDocument()
    const scrollBox = container.querySelector('.max-h-\\[240px\\]')
    expect(scrollBox).toBeInTheDocument()
    expect(scrollBox).toHaveClass('rounded-md', 'bg-surface', 'p-3')
    expect(container.querySelectorAll('p')).toHaveLength(1)

    rerender(
      <DocxPreview
        source={makeDocxFile('card.docx')}
        variant="compact"
        loadingLabel="Rendering preview…"
        unavailableText="Live preview unavailable for this file."
        caption=""
      />,
    )
    expect(container.querySelectorAll('p')).toHaveLength(1)
  })

  it('renders error fallback with matching text size in default and compact variants', async () => {
    convertToHtml.mockRejectedValue(new Error('Invalid zip'))

    const { rerender } = render(
      <DocxPreview
        source={makeDocxFile('broken.docx')}
        className="mt-3"
        unavailableText="Default fallback message."
      />,
    )

    const defaultFallback = await screen.findByText('Default fallback message.')
    expect(defaultFallback).toHaveClass('text-xs', 'mt-3')

    rerender(
      <DocxPreview
        source={makeDocxFile('broken-compact.docx')}
        variant="compact"
        unavailableText="Compact fallback message."
      />,
    )

    const compactFallback = await screen.findByText('Compact fallback message.')
    expect(compactFallback).toHaveClass('text-[11px]')
  })

  it('shows unavailable fallback when mammoth returns empty HTML', async () => {
    convertToHtml.mockResolvedValue({ value: '' })

    render(
      <DocxPreview
        source={makeDocxFile('empty.docx')}
        variant="compact"
        unavailableText="Live preview unavailable for this file."
      />,
    )

    expect(await screen.findByText('Live preview unavailable for this file.')).toBeInTheDocument()
  })

  it('updates rendered content when source changes', async () => {
    convertToHtml
      .mockResolvedValueOnce({ value: '<p>First document</p>' })
      .mockResolvedValueOnce({ value: '<p>Second document</p>' })

    const { rerender } = render(
      <DocxPreview
        source={makeDocxFile('first.docx', 'one', 1000)}
        variant="compact"
        unavailableText="Unavailable."
      />,
    )

    expect(await screen.findByText('First document')).toBeInTheDocument()

    rerender(
      <DocxPreview
        source={makeDocxFile('second.docx', 'two', 2000)}
        variant="compact"
        unavailableText="Unavailable."
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Second document')).toBeInTheDocument()
    })
  })
})
