import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import MobileQuickBar, { MobileQuickPill } from '@/components/tool/MobileQuickBar'

describe('MobileQuickBar', () => {
  it('renders labeled quick pills with pressed state and summary, and omits pressed on plain actions', () => {
    const onToggle = vi.fn()
    const onReset = vi.fn()
    render(
      <MobileQuickBar
        testId="quick-bar"
        groupLabel="Quick controls"
        summary="Active · 50%"
        summaryTestId="quick-summary"
      >
        <MobileQuickPill pressed onClick={onToggle}>
          Active
        </MobileQuickPill>
        <MobileQuickPill pressed={false} onClick={vi.fn()}>
          Inactive
        </MobileQuickPill>
        <MobileQuickPill onClick={vi.fn()}>Step</MobileQuickPill>
        <MobileQuickPill variant="outline" disabled onClick={onReset}>
          Reset
        </MobileQuickPill>
      </MobileQuickBar>,
    )

    const bar = screen.getByTestId('quick-bar')
    const group = within(bar).getByRole('group', { name: 'Quick controls' })
    const active = within(group).getByRole('button', { name: 'Active' })
    const inactive = within(group).getByRole('button', { name: 'Inactive' })
    const step = within(group).getByRole('button', { name: 'Step' })
    const reset = within(group).getByRole('button', { name: 'Reset' })

    expect(active).toHaveAttribute('aria-pressed', 'true')
    expect(inactive).toHaveAttribute('aria-pressed', 'false')
    expect(step).not.toHaveAttribute('aria-pressed')
    expect(reset).toBeDisabled()
    expect(within(bar).getByTestId('quick-summary')).toHaveTextContent('Active · 50%')

    fireEvent.click(active)
    expect(onToggle).toHaveBeenCalledTimes(1)
    fireEvent.click(reset)
    expect(onReset).not.toHaveBeenCalled()
  })
})
