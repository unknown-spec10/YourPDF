import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import LiveStatusRegion from '../LiveStatusRegion'

describe('LiveStatusRegion', () => {
  it('stays mounted in the DOM with polite status attributes before text arrives', () => {
    const { rerender } = render(<LiveStatusRegion message="" />)

    const region = screen.getByRole('status')
    expect(region).toBeInTheDocument()
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toHaveAttribute('aria-atomic', 'true')
    expect(region).toHaveClass('sr-only')
    expect(region).toHaveTextContent('')

    rerender(<LiveStatusRegion message="Compressing PDF..." />)
    expect(screen.getByRole('status')).toBe(region)
    expect(region).toHaveTextContent('Compressing PDF...')
  })

  it('uses role="alert" and aria-live="assertive" when politeness is assertive', () => {
    const { rerender } = render(<LiveStatusRegion politeness="assertive" message="" />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('aria-live', 'assertive')
    expect(alert).toHaveAttribute('aria-atomic', 'true')
    expect(alert).toHaveClass('sr-only')

    rerender(<LiveStatusRegion politeness="assertive" message="Compression failed." />)
    expect(screen.getByRole('alert')).toBe(alert)
    expect(alert).toHaveTextContent('Compression failed.')
  })

  it('supports visible rendering and custom children without duplicating text', () => {
    render(
      <LiveStatusRegion id="pages-error" politeness="assertive" visuallyHidden={false} className="text-danger">
        <p>Invalid page range.</p>
      </LiveStatusRegion>,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'pages-error')
    expect(alert).not.toHaveClass('sr-only')
    expect(alert).toHaveClass('text-danger')
    expect(alert).toHaveTextContent('Invalid page range.')
  })
})
