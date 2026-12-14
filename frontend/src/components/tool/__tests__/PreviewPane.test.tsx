import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  IMAGE_PREVIEW_PANE_CLASS,
  PREVIEW_PANE_CLASS,
  ScrollableRegion,
} from '../PreviewPane'

describe('ScrollableRegion', () => {
  it('renders a keyboard-focusable region with aria-label and default pdf variant classes', () => {
    render(
      <ScrollableRegion aria-label="Document preview">
        <p>Page 1</p>
      </ScrollableRegion>,
    )

    const region = screen.getByRole('region', { name: 'Document preview' })
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region.className).toContain(PREVIEW_PANE_CLASS)
    expect(region.className).toContain('focus-visible:ring-2')
    expect(region.className).toContain('focus-visible:ring-ring')
  })

  it('supports image and custom variants and aria-labelledby', () => {
    render(
      <>
        <h2 id="img-heading">Image preview</h2>
        <ScrollableRegion variant="image" aria-labelledby="img-heading">
          <span>img</span>
        </ScrollableRegion>
        <ScrollableRegion variant="custom" aria-label="Extracted text" className="h-40 overflow-y-auto">
          <span>text</span>
        </ScrollableRegion>
      </>,
    )

    const imageRegion = screen.getByRole('region', { name: 'Image preview' })
    expect(imageRegion.className).toContain(IMAGE_PREVIEW_PANE_CLASS)

    const customRegion = screen.getByRole('region', { name: 'Extracted text' })
    expect(customRegion.className).not.toContain(PREVIEW_PANE_CLASS)
    expect(customRegion.className).not.toContain(IMAGE_PREVIEW_PANE_CLASS)
    expect(customRegion.className).toContain('h-40 overflow-y-auto')
  })

  it('drops landmark and tab stop when content does not overflow', () => {
    render(
      <ScrollableRegion aria-label="Document preview">
        <p>Page 1</p>
      </ScrollableRegion>,
    )

    const region = screen.getByRole('region', { name: 'Document preview' })
    // Simulate a real layout where the content fits without scrolling, then
    // trigger the window-resize re-measure.
    Object.defineProperties(region, {
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 500 },
      scrollWidth: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 500 },
    })
    fireEvent(window, new Event('resize'))

    expect(region).not.toHaveAttribute('role', 'region')
    expect(region).not.toHaveAttribute('aria-label')
    expect(region).toHaveAttribute('tabindex', '-1')
  })

  it('forwards refs and onScroll handlers', () => {
    const ref = createRef<HTMLDivElement>()
    const onScroll = vi.fn()

    render(
      <ScrollableRegion ref={ref} aria-label="Scrollable viewer" onScroll={onScroll}>
        <div>tall content</div>
      </ScrollableRegion>,
    )

    const region = screen.getByRole('region', { name: 'Scrollable viewer' })
    expect(ref.current).toBe(region)

    fireEvent.scroll(region)
    expect(onScroll).toHaveBeenCalledTimes(1)
  })

  it('forwards callback refs while keeping innerRef updated on mount and unmount', () => {
    const callbackRef = vi.fn()

    const { unmount } = render(
      <ScrollableRegion ref={callbackRef} aria-label="Callback ref viewer">
        <p>Page 1</p>
      </ScrollableRegion>,
    )

    const region = screen.getByRole('region', { name: 'Callback ref viewer' })
    expect(callbackRef).toHaveBeenCalledWith(region)

    // Verify innerRef was also updated by exercising resize measurement.
    Object.defineProperties(region, {
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 500 },
      scrollWidth: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 500 },
    })
    fireEvent(window, new Event('resize'))

    expect(region).not.toHaveAttribute('role', 'region')
    expect(region).toHaveAttribute('tabindex', '-1')

    unmount()
    expect(callbackRef).toHaveBeenLastCalledWith(null)
  })
})
