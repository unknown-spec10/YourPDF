import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import ChainBar from '../ChainBar'

describe('ChainBar', () => {
  it('renders 4 quick actions and a More tools popover excluding the current route', () => {
    const onChain = vi.fn()
    render(<ChainBar route="/workflows" busyTarget={null} onChain={onChain} />)

    expect(screen.getByText('Continue with this file')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Compress' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Redact' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()

    // 26 PDF-accepting tools - 1 current (/workflows) - 4 quick actions = 21 more tools
    const moreBtn = screen.getByRole('button', { name: /More tools \(21\)/ })
    fireEvent.click(moreBtn)

    expect(screen.getByRole('dialog', { name: 'More PDF tools' })).toBeInTheDocument()
    expect(screen.getByText('Organize')).toBeInTheDocument()
    expect(screen.getByText('Convert')).toBeInTheDocument()
    expect(screen.getByText('Security')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Custom Workflows' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))
    expect(onChain).toHaveBeenCalledWith('/sign')
    expect(screen.queryByRole('dialog', { name: 'More PDF tools' })).toBeNull()
  })

  it('keeps 4 quick actions when current route is one of the default quick targets', () => {
    render(<ChainBar route="/compress" busyTarget={null} onChain={vi.fn()} />)

    expect(screen.queryByRole('button', { name: 'Compress' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Redact' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /More tools \(21\)/ })).toBeInTheDocument()
  })

  it('filters More tools by search query and closes on Escape', () => {
    render(<ChainBar route="/images-to-pdf" busyTarget={null} onChain={vi.fn()} />)

    // /images-to-pdf is not a PDF-accepting target, so all 26 targets are available: 4 quick + 22 more
    fireEvent.click(screen.getByRole('button', { name: /More tools \(22\)/ }))

    const search = screen.getByLabelText('Search PDF tools')
    fireEvent.change(search, { target: { value: 'markdown' } })

    expect(screen.getByRole('button', { name: 'PDF to Markdown' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign PDF' })).toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'More PDF tools' })).toBeNull()
  })

  it('renders Continue with all N files for unpacked ZIP PDFs and reports skipped entries', () => {
    const onChain = vi.fn()
    const files = [
      new File(['%PDF-1'], 'part-1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-2'], 'part-2.pdf', { type: 'application/pdf' }),
      new File(['%PDF-3'], 'part-3.pdf', { type: 'application/pdf' }),
      new File(['%PDF-4'], 'part-4.pdf', { type: 'application/pdf' }),
    ]

    render(
      <ChainBar
        route="/split"
        mimeType="application/zip"
        fileName="split_report.zip"
        zipChain={{ status: 'ready', files, skippedCount: 1 }}
        busyTarget={null}
        onChain={onChain}
      />,
    )

    expect(screen.getByText('Continue with all 4 files')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Compress' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()
    // Single-file-only Sign PDF is excluded from multi-file ZIP chaining
    expect(screen.queryByRole('button', { name: 'Sign' })).toBeNull()
    expect(screen.getByText(/1 non-chainable file skipped/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Compress' }))
    expect(onChain).toHaveBeenCalledWith('/compress')
  })

  it('renders a concise inline notice when ZIP chaining is unavailable', () => {
    render(
      <ChainBar
        route="/split"
        mimeType="application/zip"
        fileName="split_huge.zip"
        zipChain={{
          status: 'unavailable',
          reason: 'This ZIP archive exceeds the 50 MB in-browser unpacking limit.',
        }}
        busyTarget={null}
        onChain={vi.fn()}
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent(/50 MB in-browser unpacking limit/i)
    expect(screen.queryByRole('button', { name: 'Compress' })).toBeNull()
  })

  it('uses image-specific labels with zero PDF text and viewport-safe mobile positioning on image results', () => {
    render(
      <ChainBar
        route="/compress-image"
        mimeType="image/png"
        fileName="compressed_photo.png"
        busyTarget={null}
        onChain={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /More tools \(2\)/ }))

    const dialog = screen.getByRole('dialog', { name: 'More image tools' })
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveClass(
      'left-1/2',
      '-translate-x-1/2',
      'w-[min(20rem,calc(100vw-2rem))]',
      'sm:left-auto',
      'sm:right-0',
      'sm:w-80',
      'sm:translate-x-0',
    )

    const search = screen.getByLabelText('Search image tools')
    expect(search).toHaveAttribute('placeholder', 'Search image tools...')
    expect(dialog.textContent).not.toMatch(/PDF/)

    // Keyword filtering works inside ChainBar ("trim" is a keyword on Crop Image)
    fireEvent.change(search, { target: { value: 'trim' } })
    expect(screen.getByRole('button', { name: 'Crop Image' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rotate Image' })).toBeNull()

    // Empty state uses category-aware copy
    fireEvent.change(search, { target: { value: 'no-such-tool' } })
    expect(screen.getByText('No matching image tools.')).toBeInTheDocument()
  })

  it('matches tool keywords for PDF results including pipeline for Custom Workflows', () => {
    render(
      <ChainBar
        route="/compress"
        mimeType="application/pdf"
        fileName="compressed_report.pdf"
        busyTarget={null}
        onChain={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /More tools/ }))
    const search = screen.getByLabelText('Search PDF tools')
    fireEvent.change(search, { target: { value: 'pipeline' } })

    expect(screen.getByRole('button', { name: 'Custom Workflows' })).toBeInTheDocument()
  })
})
