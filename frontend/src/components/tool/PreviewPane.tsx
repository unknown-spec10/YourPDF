'use client'

import { forwardRef, useCallback, useEffect, useRef, useState } from 'react'
import type { HTMLAttributes } from 'react'

/**
 * The inline preview pane: one scroll region for a first-page preview plus its caption.
 *
 * This class was copy-pasted into 20 tool pages and drifted (different `min-h`, different
 * `max-h`, one copy added `flex flex-col items-center`). Kept here so the height policy is a
 * single decision.
 *
 * The old copy combined `min-h-[520px]` with `max-h-[68vh]`: below a ~765 px viewport the
 * minimum won, so the pane grew past its own cap and pushed the primary action out of the
 * workspace scrollport. A cap with no minimum cannot do that — the frame inside already has
 * `aspect-[3/4]`, so the pane is never empty.
 */
export const PREVIEW_PANE_CLASS = 'max-h-[52vh] lg:max-h-[68vh] overflow-y-auto overflow-x-hidden'

/**
 * The image-tool variant of the preview pane: the same height cap, with no minimum height.
 *
 * The old copies combined `min-h-[520px]` with this cap, so below a ~765 px viewport the
 * minimum beat the cap and pushed the primary action out of the workspace scrollport. There
 * is no minimum here on purpose: the pane centres an `<img>` that sizes itself, and an
 * empty pane is a plain bordered box, so a floor buys nothing and reintroduces that bug.
 * `overflow-auto` (both axes) rather than `overflow-y-auto` because an oversized source
 * image must scroll horizontally inside the frame instead of clipping.
 */
export const IMAGE_PREVIEW_PANE_CLASS = 'max-h-[52vh] lg:max-h-[68vh] overflow-auto'

export type ScrollableRegionVariant = 'pdf' | 'image' | 'custom'

type AccessibleRegionLabel =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-labelledby': string; 'aria-label'?: string }

export type ScrollableRegionProps = HTMLAttributes<HTMLDivElement> &
  AccessibleRegionLabel & {
    variant?: ScrollableRegionVariant
  }

const VARIANT_CLASSES: Record<ScrollableRegionVariant, string> = {
  pdf: PREVIEW_PANE_CLASS,
  image: IMAGE_PREVIEW_PANE_CLASS,
  custom: '',
}

const FOCUS_RING_CLASS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/**
 * Keyboard-focusable scrollable region, but only while it actually overflows.
 *
 * Chromium and WebKit require a focusable element to scroll overflow containers with arrow
 * keys / Page Up / Page Down, whereas Firefox scrolls them automatically. Wrapping scrollable
 * preview panes and viewers in this component keeps keyboard scrolling consistent across
 * browsers and satisfies WCAG 2.1.1 and axe-core's `scrollable-region-focusable` rule.
 *
 * When the content does not overflow, the region is neither a landmark nor a tab
 * stop: dozens of non-overflowing panes would otherwise flood landmark navigation
 * with an extra stop each. Overflow is re-measured on mount, container/content
 * resize, window resize, and image load. Environments without layout metrics
 * (jsdom: all zeros) fall back to the legacy always-focusable behavior.
 */
export const ScrollableRegion = forwardRef<HTMLDivElement, ScrollableRegionProps>(
  function ScrollableRegion(
    {
      variant = 'pdf',
      className = '',
      tabIndex,
      role,
      onLoadCapture,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      ...rest
    },
    ref,
  ) {
    const variantClass = VARIANT_CLASSES[variant]
    const mergedClassName = [variantClass, FOCUS_RING_CLASS, className].filter(Boolean).join(' ')
    const innerRef = useRef<HTMLDivElement | null>(null)
    const [scrollable, setScrollable] = useState(true)

    const measure = useCallback((node: HTMLDivElement | null) => {
      if (!node) return
      const canMeasure =
        node.scrollHeight > 0 || node.clientHeight > 0 || node.scrollWidth > 0 || node.clientWidth > 0
      if (!canMeasure) {
        setScrollable(true)
        return
      }
      setScrollable(node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)
    }, [])

    const setRefs = useCallback(
      (node: HTMLDivElement | null) => {
        innerRef.current = node
        if (typeof ref === 'function') {
          ref(node)
        } else if (ref) {
          ;(ref as { current: HTMLDivElement | null }).current = node
        }
      },
      [ref],
    )

    useEffect(() => {
      const node = innerRef.current
      if (!node) return
      measure(node)
      let observer: ResizeObserver | undefined
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => measure(node))
        observer.observe(node)
        if (node.firstElementChild) observer.observe(node.firstElementChild)
      }
      const onResize = () => measure(node)
      window.addEventListener('resize', onResize)
      return () => {
        observer?.disconnect()
        window.removeEventListener('resize', onResize)
      }
    }, [measure])

    const handleLoadCapture = (event: React.SyntheticEvent<HTMLDivElement>) => {
      measure(innerRef.current)
      onLoadCapture?.(event)
    }

    const effectiveTabIndex = tabIndex ?? (scrollable ? 0 : -1)
    const effectiveRole = role ?? (scrollable ? 'region' : undefined)

    return (
      <div
        ref={setRefs}
        role={effectiveRole}
        aria-label={effectiveRole ? ariaLabel : undefined}
        aria-labelledby={effectiveRole ? ariaLabelledBy : undefined}
        tabIndex={effectiveTabIndex}
        onLoadCapture={handleLoadCapture}
        className={mergedClassName}
        {...rest}
      />
    )
  },
)

/**
 * How many page tiles a preview grid may mount at once.
 *
 * Every tile renders one page of the same PDF with PDF.js, so "split every page" on a 100-page
 * document is a capped grid rather than 100 mounted viewers; `loading="lazy"` does not help when
 * they all sit in one scroll container near the viewport. Grids render the first
 * `PREVIEW_TILE_LIMIT` tiles and close with a `PreviewOverflowTile`, so the count stays honest.
 * This caps the *preview only*; the request still asks the server for every page.
 */
export const PREVIEW_TILE_LIMIT = 12

/**
 * The tile that closes a capped preview grid. Deliberately not an iframe: its job is to show
 * how many tiles the cap hid without mounting another PDF viewer.
 */
export function PreviewOverflowTile({ count, label }: { count: number; label: string }) {
  return (
    <div className="relative aspect-[3/4] min-w-0 p-2 rounded-lg border border-dashed border-border bg-background flex flex-col items-center justify-center text-center gap-1">
      <span className="text-lg font-bold text-foreground">+{count}</span>
      <span className="text-[10px] font-semibold text-muted leading-snug px-1">{label}</span>
    </div>
  )
}
