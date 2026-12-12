import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import SegmentedControl from '../SegmentedControl'

describe('SegmentedControl', () => {
  it('renders a labeled group with aria-labelledby and toggles aria-pressed states', () => {
    const onChange = vi.fn()
    const options = [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ] as const

    const { rerender } = render(
      <SegmentedControl
        label="Compression Level"
        options={options}
        value="medium"
        onChange={onChange}
      />,
    )

    const group = screen.getByRole('group', { name: 'Compression Level' })
    expect(group).toBeInTheDocument()

    const lowBtn = screen.getByRole('button', { name: 'Low' })
    const mediumBtn = screen.getByRole('button', { name: 'Medium' })
    const highBtn = screen.getByRole('button', { name: 'High' })

    expect(lowBtn).toHaveAttribute('type', 'button')
    expect(lowBtn).toHaveAttribute('aria-pressed', 'false')
    expect(mediumBtn).toHaveAttribute('aria-pressed', 'true')
    expect(highBtn).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(highBtn)
    expect(onChange).toHaveBeenCalledWith('high')

    rerender(
      <SegmentedControl
        label="Compression Level"
        options={options}
        value="high"
        onChange={onChange}
      />,
    )

    expect(mediumBtn).toHaveAttribute('aria-pressed', 'false')
    expect(highBtn).toHaveAttribute('aria-pressed', 'true')
  })

  it('supports ariaLabel when no visible group heading is rendered', () => {
    render(
      <SegmentedControl
        ariaLabel="Merge mode"
        options={[
          { value: 'simple', label: 'Simple Merge', description: 'Append each file whole' },
          { value: 'custom', label: 'Custom Sequence', description: 'Pick pages per file' },
        ]}
        value="simple"
        onChange={() => {}}
      />,
    )

    expect(screen.getByRole('group', { name: 'Merge mode' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Simple Merge/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Custom Sequence/ })).toHaveAttribute('aria-pressed', 'false')
  })
})
