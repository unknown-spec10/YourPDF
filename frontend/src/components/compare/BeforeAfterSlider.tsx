'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'

export interface BeforeAfterSliderProps {
  /** Left-hand layer, clipped to the divider position. */
  before: ReactNode
  /** Right-hand layer, always fully visible underneath. */
  after: ReactNode
  /** Floating label in the bottom-left corner, e.g. "Before • 4.2 MB". */
  beforeLabel?: string
  /** Floating label in the bottom-right corner, e.g. "After • 890 KB". */
  afterLabel?: string
  /** Divider position at mount, 0–100. */
  initialPosition?: number
  /** Optional bottom bar (page navigation, zoom, …). */
  footer?: ReactNode
  /**
   * When true, only presses on the handle (or its descendants) drag the divider, leaving the
   * track free for native touch panning and scrollbar dragging.
   */
  handleOnly?: boolean
  className?: string
  ariaLabel?: string
}

const clamp = (value: number) => Math.min(100, Math.max(0, value))

/**
 * The drag/keyboard comparison primitive.
 *
 * Only the `after` layer is in normal flow, so it defines the frame height; `before` is an
 * absolute overlay clipped with `clip-path`. That keeps the two sides pixel-aligned even when
 * their content has different intrinsic sizes, and means the divider never changes layout.
 *
 * The before layer is pointer-transparent on purpose: in a zoomed PDF view the wheel must reach
 * the scroll container underneath it. Dragging the track moves the divider by default; with
 * `handleOnly`, only dragging the handle moves it so the track stays free for panning and
 * scrollbar drags.
 */
export default function BeforeAfterSlider({
  before,
  after,
  beforeLabel,
  afterLabel,
  initialPosition = 50,
  footer,
  handleOnly = false,
  className = '',
  ariaLabel = 'Before and after comparison',
}: BeforeAfterSliderProps) {
  const [position, setPosition] = useState(() => clamp(initialPosition))
  const [dragging, setDragging] = useState(false)
  const trackRef = useRef<HTMLDivElement>(null)
  const beforeLayerRef = useRef<HTMLDivElement>(null)
  const dividerRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)
  const beforeLabelRef = useRef<HTMLSpanElement>(null)
  const afterLabelRef = useRef<HTMLSpanElement>(null)

  const draggingRef = useRef(false)
  const trackRectRef = useRef<{ left: number; width: number } | null>(null)
  const positionRef = useRef(position)

  const positionFromRect = (
    clientX: number,
    rect: { left: number; width: number } | null,
  ): number | null => {
    if (!rect || rect.width <= 0) return null
    return clamp(((clientX - rect.left) / rect.width) * 100)
  }

  const applyPositionToDom = (next: number) => {
    if (beforeLayerRef.current) {
      beforeLayerRef.current.style.clipPath = `inset(0 ${100 - next}% 0 0)`
    }
    if (dividerRef.current) {
      dividerRef.current.style.left = `${next}%`
    }
    if (handleRef.current) {
      handleRef.current.setAttribute('aria-valuenow', String(Math.round(next)))
    }
    if (beforeLabelRef.current) {
      const showBefore = next > 16
      beforeLabelRef.current.classList.toggle('opacity-100', showBefore)
      beforeLabelRef.current.classList.toggle('opacity-0', !showBefore)
    }
    if (afterLabelRef.current) {
      const showAfter = next < 84
      afterLabelRef.current.classList.toggle('opacity-100', showAfter)
      afterLabelRef.current.classList.toggle('opacity-0', !showAfter)
    }
  }

  // If a parent triggers a re-render while a drag is in progress, restore the live DOM position
  // before paint so React's last committed `position` state does not snap the divider back.
  useLayoutEffect(() => {
    if (draggingRef.current) {
      applyPositionToDom(positionRef.current)
    }
  })

  // Refresh the cached track bounds if the viewport resizes mid-drag so pointer coordinates
  // stay aligned with the track without reading layout on every pointermove.
  useEffect(() => {
    if (!dragging) return
    const onResize = () => {
      if (!draggingRef.current) return
      const rect = trackRef.current?.getBoundingClientRect()
      if (rect && rect.width > 0) {
        trackRectRef.current = { left: rect.left, width: rect.width }
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [dragging])

  const finishDrag = () => {
    if (!draggingRef.current) return
    draggingRef.current = false
    trackRectRef.current = null
    setPosition(positionRef.current)
    setDragging(false)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Ignore secondary buttons on a mouse; touch and pen report button 0 anyway.
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (handleOnly && !handleRef.current?.contains(event.target as Node)) return
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const cachedRect = { left: rect.left, width: rect.width }
    const next = positionFromRect(event.clientX, cachedRect)
    if (next === null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    trackRectRef.current = cachedRect
    draggingRef.current = true
    positionRef.current = next
    setDragging(true)
    setPosition(next)
    handleRef.current?.focus({ preventScroll: true })
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    const next = positionFromRect(event.clientX, trackRectRef.current)
    if (next === null) return
    positionRef.current = next
    applyPositionToDom(next)
  }

  const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    } catch {
      // The browser already released capture (pointercancel / lost capture); nothing to do.
    }
    finishDrag()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 2
    let next: number | null = null
    switch (event.key) {
      case 'ArrowLeft':
        next = position - step
        break
      case 'ArrowRight':
        next = position + step
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = 100
        break
      default:
        return
    }
    event.preventDefault()
    const clamped = clamp(next)
    positionRef.current = clamped
    setPosition(clamped)
  }

  // Labels sit under the handle at the extremes. Fading them out instead of letting them sit
  // under a thumb keeps the control legible without moving the divider.
  const showBeforeLabel = Boolean(beforeLabel) && position > 16
  const showAfterLabel = Boolean(afterLabel) && position < 84

  return (
    <div
      className={`flex w-full min-w-0 select-none flex-col overflow-hidden rounded-xl border border-border bg-surface ${className}`}
    >
      <div
        ref={trackRef}
        data-testid="slider-track"
        className={`relative isolate w-full overflow-hidden bg-surface-2${
          handleOnly ? '' : ' cursor-ew-resize touch-none'
        }`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={stopDragging}
        onPointerCancel={stopDragging}
        onLostPointerCapture={finishDrag}
      >
        <div data-testid="after-layer" className="relative w-full">
          {after}
        </div>

        <div
          ref={beforeLayerRef}
          data-testid="before-layer"
          className="pointer-events-none absolute inset-0"
          style={{
            clipPath: `inset(0 ${100 - position}% 0 0)`,
            transition: dragging ? 'none' : 'clip-path 160ms ease-out',
          }}
        >
          {before}
        </div>

        {/* Divider + handle */}
        <div
          ref={dividerRef}
          className="pointer-events-none absolute inset-y-0 z-20 w-0"
          style={{ left: `${position}%`, transition: dragging ? 'none' : 'left 160ms ease-out' }}
        >
          <div className="absolute inset-y-0 -translate-x-1/2 bg-white/90 shadow-[0_0_8px_rgba(0,0,0,0.45)]" style={{ width: '1.5px' }} />
          <div
            ref={handleRef}
            role="slider"
            aria-label={ariaLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(position)}
            aria-orientation="horizontal"
            tabIndex={0}
            onKeyDown={onKeyDown}
            className={`pointer-events-auto touch-none absolute left-0 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border border-white/40 bg-black/55 text-white shadow-lg ring-2 ring-transparent backdrop-blur-md transition-[background-color,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              dragging ? 'cursor-grabbing bg-black/70 ring-ring' : ''
            }`}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </div>
        </div>

        {beforeLabel && (
          <span
            ref={beforeLabelRef}
            className={`pointer-events-none absolute bottom-3 left-3 z-30 max-w-[45%] truncate rounded-md bg-black/55 px-2.5 py-1 text-xs font-medium text-white/95 backdrop-blur-md transition-opacity duration-200 ${
              showBeforeLabel ? 'opacity-100' : 'opacity-0'
            }`}
          >
            {beforeLabel}
          </span>
        )}
        {afterLabel && (
          <span
            ref={afterLabelRef}
            className={`pointer-events-none absolute bottom-3 right-3 z-30 max-w-[45%] truncate rounded-md bg-black/55 px-2.5 py-1 text-xs font-medium text-white/95 backdrop-blur-md transition-opacity duration-200 ${
              showAfterLabel ? 'opacity-100' : 'opacity-0'
            }`}
          >
            {afterLabel}
          </span>
        )}
      </div>

      {footer && <div className="border-t border-border bg-surface px-3 py-2">{footer}</div>}
    </div>
  )
}
