import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { PREVIEW_ZOOM_OVERLAY_CLASS, PreviewTriggerButton } from '../PreviewTriggerButton'

describe('PreviewTriggerButton', () => {
  it('renders a native button with aria-label, focus ring, and group-focus-visible overlay support', () => {
    const onClick = vi.fn()
    const ref = createRef<HTMLButtonElement>()

    render(
      <PreviewTriggerButton ref={ref} aria-label="Zoom page 1" onClick={onClick}>
        <span>Page 1</span>
        <span className={PREVIEW_ZOOM_OVERLAY_CLASS}>Zoom</span>
      </PreviewTriggerButton>,
    )

    const button = screen.getByRole('button', { name: 'Zoom page 1' })
    expect(ref.current).toBe(button)
    expect(button).toHaveAttribute('type', 'button')
    expect(button.className).toContain('group')
    expect(button.className).toContain('focus-visible:ring-2')
    expect(button.className).toContain('focus-visible:ring-ring')
    expect(PREVIEW_ZOOM_OVERLAY_CLASS).toContain('group-focus-visible:opacity-100')

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('supports layout animation mode with motion.button and disabled state', () => {
    const onClick = vi.fn()

    render(
      <PreviewTriggerButton layout disabled aria-label="Zoom page 2" onClick={onClick}>
        <span>Page 2</span>
      </PreviewTriggerButton>,
    )

    const button = screen.getByRole('button', { name: 'Zoom page 2' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('type', 'button')

    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })
})
