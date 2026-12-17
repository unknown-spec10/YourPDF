'use client'

import { useRef, useState } from 'react'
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
  const handleRef = useRef<HTMLDivElement>(null)

  const positionFromClientX = (clientX: number): number | null => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return null
    return clamp(((clientX - rect.left) / rect.width) * 100)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Ignore secondary buttons on a mouse; touch and pen report button 0 anyway.
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (handleOnly && !handleRef.current?.contains(event.target as Node)) return
    const next = positionFromClientX(event.clientX)
    if (next === null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setDragging(true)
    setPosition(next)
    handleRef.current?.focus({ preventScroll: true })
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    const next = positionFromClientX(event.clientX)
    if (next !== null) setPosition(next)
  }

  const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    } catch {
      // The browser already released capture (pointercancel / lost capture); nothing to do.
    }
    setDragging(false)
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
    setPosition(clamp(next))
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
        onLostPointerCapture={() => setDragging(false)}
      >
        <div data-testid="after-layer" className="relative w-full">
          {after}
        </div>

        <div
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
            className={`pointer-events-auto touch-none absolute left-0 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border border-white/40 bg-black/55 text-white shadow-lg ring-2 ring-transparent backdrop-blur-md transition-[background-color,box-shadow] focus-visible:outline-none focus-visible:ring-ring ${
              dragging ? 'cursor-grabbing bg-black/70 ring-ring' : ''
            }`}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </div>
        </div>

        {beforeLabel && (
          <span
            className={`pointer-events-none absolute bottom-3 left-3 z-30 max-w-[45%] truncate rounded-md bg-black/55 px-2.5 py-1 text-xs font-medium text-white/95 backdrop-blur-md transition-opacity duration-200 ${
              showBeforeLabel ? 'opacity-100' : 'opacity-0'
            }`}
          >
            {beforeLabel}
          </span>
        )}
        {afterLabel && (
          <span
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
