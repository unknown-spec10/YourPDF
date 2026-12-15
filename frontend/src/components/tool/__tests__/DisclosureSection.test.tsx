import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import DisclosureSection from '../DisclosureSection'

describe('DisclosureSection', () => {
  it('wires aria-expanded and aria-controls to the panel id and toggles cleanly', () => {
    const onToggle = vi.fn()

    const { rerender } = render(
      <DisclosureSection
        open={false}
        onToggle={onToggle}
        label="Advanced options"
        collapsedSummary={<p>Medium (150 DPI)</p>}
      >
        <p>Panel content</p>
      </DisclosureSection>,
    )

    const trigger = screen.getByRole('button', { name: 'Advanced options' })
    expect(trigger).toHaveAttribute('type', 'button')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    // Closed: panel is unmounted, so aria-controls must not dangle at its id.
    expect(trigger).not.toHaveAttribute('aria-controls')
    let panelId: string | null = null
    expect(screen.queryByText('Panel content')).not.toBeInTheDocument()
    expect(screen.getByText('Medium (150 DPI)')).toBeInTheDocument()

    fireEvent.click(trigger)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(
      <DisclosureSection
        open={true}
        onToggle={onToggle}
        label="Advanced options"
        collapsedSummary={<p>Medium (150 DPI)</p>}
      >
        <p>Panel content</p>
      </DisclosureSection>,
    )

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    panelId = trigger.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const content = screen.getByText('Panel content')
    expect(content.parentElement).toHaveAttribute('id', panelId!)
    expect(screen.queryByText('Medium (150 DPI)')).not.toBeInTheDocument()
  })

  it('renders an issue badge only when collapsed with errorCount > 0', () => {
    const onToggle = vi.fn()
    const { rerender } = render(
      <DisclosureSection open={false} onToggle={onToggle} label="Advanced options" errorCount={0}>
        <p>Panel content</p>
      </DisclosureSection>,
    )

    expect(screen.queryByText(/issue/i)).not.toBeInTheDocument()

    rerender(
      <DisclosureSection open={false} onToggle={onToggle} label="Advanced options" errorCount={1}>
        <p>Panel content</p>
      </DisclosureSection>,
    )
    expect(screen.getByText('1 issue')).toBeInTheDocument()

    rerender(
      <DisclosureSection open={false} onToggle={onToggle} label="Advanced options" errorCount={2}>
        <p>Panel content</p>
      </DisclosureSection>,
    )
    expect(screen.getByText('2 issues')).toBeInTheDocument()

    rerender(
      <DisclosureSection open={true} onToggle={onToggle} label="Advanced options" errorCount={2}>
        <p>Panel content</p>
      </DisclosureSection>,
    )
    expect(screen.queryByText('2 issues')).not.toBeInTheDocument()
  })
})
