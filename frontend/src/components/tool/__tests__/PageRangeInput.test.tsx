import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { MAX_SOURCE_PAGES } from '@/lib/limits'
import PageRangeInput from '../PageRangeInput'

describe('PageRangeInput', () => {
  it('renders counting indicator while pages are being counted', () => {
    render(
      <PageRangeInput
        value="all"
        onChange={() => undefined}
        pageCount={null}
        countingPages={true}
        error={null}
      />,
    )

    expect(screen.getByText('counting…')).toBeInTheDocument()
    expect(screen.queryByText(`up to ${MAX_SOURCE_PAGES} per job`)).toBeNull()
  })

  it('renders formatted page count when pageCount is known', () => {
    const { rerender } = render(
      <PageRangeInput
        value="all"
        onChange={() => undefined}
        pageCount={12}
        countingPages={false}
        error={null}
      />,
    )

    expect(screen.getByText('12 pages')).toBeInTheDocument()

    rerender(
      <PageRangeInput
        value="1"
        onChange={() => undefined}
        pageCount={1}
        countingPages={false}
        error={null}
      />,
    )
    expect(screen.getByText('1 page')).toBeInTheDocument()
  })

  it('renders fallback limit text when pageCount is null and not counting', () => {
    const { rerender } = render(
      <PageRangeInput
        value="all"
        onChange={() => undefined}
        pageCount={null}
        countingPages={false}
        error={null}
      />,
    )

    expect(screen.getByText(`up to ${MAX_SOURCE_PAGES} per job`)).toBeInTheDocument()
    expect(screen.getByText(new RegExp(`Up to ${MAX_SOURCE_PAGES} pages per job\\.`))).toBeInTheDocument()

    rerender(
      <PageRangeInput
        value="all"
        onChange={() => undefined}
        pageCount={null}
        countingPages={false}
        error={null}
        maxPages={50}
      />,
    )

    expect(screen.getByText('up to 50 per job')).toBeInTheDocument()
    expect(screen.getByText(/Up to 50 pages per job\./)).toBeInTheDocument()
  })

  it('wires hint-only aria-describedby and non-error styling when valid', () => {
    const onChange = vi.fn()
    render(
      <PageRangeInput
        value="all"
        onChange={onChange}
        pageCount={10}
        countingPages={false}
        error={null}
      />,
    )

    const input = screen.getByLabelText(/Page range/i)
    const hint = screen.getByText(/Up to 300 pages per job\./)

    expect(input).toHaveValue('all')
    expect(input).toHaveAttribute('placeholder', 'all, or 1-3, 5')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(input).toHaveAttribute('aria-describedby', hint.id)
    expect(input).toHaveClass('border-input-border', 'focus:border-accent')
    expect(input).not.toHaveClass('border-danger')
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.change(input, { target: { value: '1-3, 5' } })
    expect(onChange).toHaveBeenCalledWith('1-3, 5')
  })

  it('wires aria-invalid, error+hint aria-describedby, error classes, and role="alert" when error is present', () => {
    render(
      <PageRangeInput
        value="1--3"
        onChange={() => undefined}
        pageCount={10}
        countingPages={false}
        error="Could not parse range '1--3'. Use 1-3, 5, 3- or all."
      />,
    )

    const input = screen.getByLabelText(/Page range/i)
    const alert = screen.getByRole('alert')
    const hint = screen.getByText(/Up to 300 pages per job\./)

    expect(alert).toHaveTextContent("Could not parse range '1--3'. Use 1-3, 5, 3- or all.")
    expect(alert.id).toBeTruthy()
    expect(hint.id).toBeTruthy()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', `${alert.id} ${hint.id}`)
    expect(input).toHaveClass('border-danger', 'focus:border-danger')
    expect(input).not.toHaveClass('border-input-border')
  })

  it('renders custom limitHint inside the hint span wired to aria-describedby', () => {
    render(
      <PageRangeInput
        value="all"
        onChange={() => undefined}
        pageCount={150}
        countingPages={false}
        error={null}
        maxPages={100}
        limitHint="Always OCR mode is limited to 100 pages per job."
      />,
    )

    const input = screen.getByLabelText(/Page range/i)
    const hint = screen.getByText(/Always OCR mode is limited to 100 pages per job\./)

    expect(hint).toBeInTheDocument()
    expect(screen.queryByText(/Up to 100 pages per job\./)).toBeNull()
    expect(input).toHaveAttribute('aria-describedby', hint.id)
  })
})
