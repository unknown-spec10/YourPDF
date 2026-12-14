'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide-react'
import type { NormalizedRect } from './PdfCanvasViewer'

export const MIN_RECT_SIZE = 0.004
export const DEFAULT_BOX_WIDTH = 0.25
export const DEFAULT_BOX_HEIGHT = 0.1

export function clampValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function roundCoord(value: number, decimals = 4): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

export function clampNormalizedRect(
  rect: NormalizedRect,
  minSize: number = MIN_RECT_SIZE,
): NormalizedRect {
  const safeMin = clampValue(minSize, MIN_RECT_SIZE, 1)
  let x0 = clampValue(Math.min(rect.x0, rect.x1), 0, 1 - safeMin)
  let y0 = clampValue(Math.min(rect.y0, rect.y1), 0, 1 - safeMin)
  let x1 = clampValue(Math.max(rect.x0, rect.x1), x0 + safeMin, 1)
  let y1 = clampValue(Math.max(rect.y0, rect.y1), y0 + safeMin, 1)

  if (x1 - x0 < safeMin) {
    x0 = Math.max(0, x1 - safeMin)
    x1 = Math.min(1, x0 + safeMin)
  }
  if (y1 - y0 < safeMin) {
    y0 = Math.max(0, y1 - safeMin)
    y1 = Math.min(1, y0 + safeMin)
  }

  return {
    x0: roundCoord(x0),
    y0: roundCoord(y0),
    x1: roundCoord(x1),
    y1: roundCoord(y1),
  }
}

export function moveNormalizedRect(
  rect: NormalizedRect,
  dx: number,
  dy: number,
  minSize: number = MIN_RECT_SIZE,
): NormalizedRect {
  const clamped = clampNormalizedRect(rect, minSize)
  const width = clamped.x1 - clamped.x0
  const height = clamped.y1 - clamped.y0
  const x0 = clampValue(clamped.x0 + dx, 0, Math.max(0, 1 - width))
  const y0 = clampValue(clamped.y0 + dy, 0, Math.max(0, 1 - height))
  return {
    x0: roundCoord(x0),
    y0: roundCoord(y0),
    x1: roundCoord(x0 + width),
    y1: roundCoord(y0 + height),
  }
}

export function resizeNormalizedRect(
  rect: NormalizedRect,
  dw: number,
  dh: number,
  minSize: number = MIN_RECT_SIZE,
): NormalizedRect {
  const clamped = clampNormalizedRect(rect, minSize)
  const nextX1 = clampValue(clamped.x1 + dw, clamped.x0 + minSize, 1)
  const nextY1 = clampValue(clamped.y1 + dh, clamped.y0 + minSize, 1)
  return clampNormalizedRect(
    { x0: clamped.x0, y0: clamped.y0, x1: nextX1, y1: nextY1 },
    minSize,
  )
}

export type RectCorner = 'nw' | 'ne' | 'sw' | 'se'

export function resizeNormalizedRectCorner(
  rect: NormalizedRect,
  corner: RectCorner,
  dx: number,
  dy: number,
  minSize: number = MIN_RECT_SIZE,
): NormalizedRect {
  const safeMin = clampValue(minSize, MIN_RECT_SIZE, 1)
  const clamped = clampNormalizedRect(rect, safeMin)
  let { x0, y0, x1, y1 } = clamped

  if (corner === 'nw' || corner === 'sw') {
    x0 = clampValue(x0 + dx, 0, x1 - safeMin)
  } else {
    x1 = clampValue(x1 + dx, x0 + safeMin, 1)
  }

  if (corner === 'nw' || corner === 'ne') {
    y0 = clampValue(y0 + dy, 0, y1 - safeMin)
  } else {
    y1 = clampValue(y1 + dy, y0 + safeMin, 1)
  }

  return clampNormalizedRect({ x0, y0, x1, y1 }, safeMin)
}

export function createCenteredNormalizedRect(
  centerX = 0.5,
  centerY = 0.5,
  width: number = DEFAULT_BOX_WIDTH,
  height: number = DEFAULT_BOX_HEIGHT,
): NormalizedRect {
  const w = clampValue(width, MIN_RECT_SIZE, 1)
  const h = clampValue(height, MIN_RECT_SIZE, 1)
  const x0 = clampValue(centerX - w / 2, 0, 1 - w)
  const y0 = clampValue(centerY - h / 2, 0, 1 - h)
  return {
    x0: roundCoord(x0),
    y0: roundCoord(y0),
    x1: roundCoord(x0 + w),
    y1: roundCoord(y0 + h),
  }
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  )
}

export interface UseCanvasKeyboardMovementOptions {
  step?: number
  shiftStep?: number
  resizeStep?: number
  resizeShiftStep?: number
  scaleStep?: number
  onMove: (dx: number, dy: number) => void
  onResize?: (dw: number, dh: number) => void
  onScale?: (delta: number) => void
  onHorizontalEdge?: (edge: 'start' | 'end') => void
  onDelete?: () => void
  disabled?: boolean
}

export function useCanvasKeyboardMovement({
  step = 1,
  shiftStep = 5,
  resizeStep = step,
  resizeShiftStep = shiftStep,
  scaleStep = 1,
  onMove,
  onResize,
  onScale,
  onHorizontalEdge,
  onDelete,
  disabled = false,
}: UseCanvasKeyboardMovementOptions) {
  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (disabled) return
      if (isEditableElement(event.target)) return
      if (event.ctrlKey || event.metaKey) return

      const moveDelta = event.shiftKey ? shiftStep : step
      const sizeDelta = event.shiftKey ? resizeShiftStep : resizeStep

      switch (event.key) {
        case 'ArrowLeft':
          event.preventDefault()
          event.stopPropagation()
          if (event.altKey && onResize) {
            onResize(-sizeDelta, 0)
          } else {
            onMove(-moveDelta, 0)
          }
          return
        case 'ArrowRight':
          event.preventDefault()
          event.stopPropagation()
          if (event.altKey && onResize) {
            onResize(sizeDelta, 0)
          } else {
            onMove(moveDelta, 0)
          }
          return
        case 'ArrowUp':
          event.preventDefault()
          event.stopPropagation()
          if (event.altKey && onResize) {
            onResize(0, -sizeDelta)
          } else {
            onMove(0, -moveDelta)
          }
          return
        case 'ArrowDown':
          event.preventDefault()
          event.stopPropagation()
          if (event.altKey && onResize) {
            onResize(0, sizeDelta)
          } else {
            onMove(0, moveDelta)
          }
          return
        case 'Home':
          if (!onHorizontalEdge) return
          event.preventDefault()
          event.stopPropagation()
          onHorizontalEdge('start')
          return
        case 'End':
          if (!onHorizontalEdge) return
          event.preventDefault()
          event.stopPropagation()
          onHorizontalEdge('end')
          return
        case '+':
        case '=':
          if (!onScale) return
          event.preventDefault()
          event.stopPropagation()
          onScale(scaleStep)
          return
        case '-':
        case '_':
          if (!onScale) return
          event.preventDefault()
          event.stopPropagation()
          onScale(-scaleStep)
          return
        case 'Delete':
        case 'Backspace':
          if (!onDelete) return
          event.preventDefault()
          event.stopPropagation()
          onDelete()
          return
      }
    },
    [
      disabled,
      onDelete,
      onHorizontalEdge,
      onMove,
      onResize,
      onScale,
      resizeShiftStep,
      resizeStep,
      scaleStep,
      shiftStep,
      step,
    ],
  )
}

export function useCanvasLiveAnnouncement(delayMs = 250) {
  const [announcement, setAnnouncement] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const announce = useCallback(
    (message: string) => {
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        setAnnouncement(message)
        timerRef.current = null
      }, delayMs)
    },
    [delayMs],
  )

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    [],
  )

  return { announcement, announce }
}

export interface CanvasPositionControlsProps {
  idPrefix: string
  targetLabel: string
  x: number
  y: number
  onChangeX: (value: number) => void
  onChangeY: (value: number) => void
  onNudge: (dx: number, dy: number) => void
  step?: number
  shiftStep?: number
  xMin?: number
  xMax?: number
  yMin?: number
  yMax?: number
  width?: number
  height?: number
  onChangeWidth?: (value: number) => void
  onChangeHeight?: (value: number) => void
  minWidth?: number
  maxWidth?: number
  minHeight?: number
  maxHeight?: number
  page?: number
  pageCount?: number
  onChangePage?: (page: number) => void
  disabled?: boolean
}

function formatPercentInput(value: number): number {
  return Number(value.toFixed(1))
}

interface NumericInputProps {
  id: string
  value: number
  format: (value: number) => string
  parse: (text: string) => number | null
  min: number
  max: number
  step: number
  disabled?: boolean
  className?: string
  onCommit: (value: number) => void
}

/**
 * Number input with local text state. A purely controlled value snaps back on
 * intermediate typing states (clearing the field re-renders the old value, so
 * typing "42" over "70" produces "2" then "24"). While focused, the raw text
 * is preserved and parseable values still commit live; on blur the text is
 * clamped/reformatted, or restored to the prop value when unparseable.
 */
function NumericInput({
  id,
  value,
  format,
  parse,
  min,
  max,
  step,
  disabled = false,
  className,
  onCommit,
}: NumericInputProps) {
  const [text, setText] = useState(() => format(value))
  const focusedRef = useRef(false)

  useEffect(() => {
    if (!focusedRef.current) setText(format(value))
  }, [value, format])

  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      step={step}
      value={text}
      disabled={disabled}
      className={className}
      onFocus={() => {
        focusedRef.current = true
      }}
      onBlur={() => {
        focusedRef.current = false
        const parsed = parse(text)
        if (parsed === null) {
          setText(format(value))
        } else {
          const clamped = clampValue(parsed, min, max)
          onCommit(clamped)
          setText(format(clamped))
        }
      }}
      onChange={(event) => {
        setText(event.target.value)
        const parsed = parse(event.target.value)
        if (parsed !== null) onCommit(clampValue(parsed, min, max))
      }}
    />
  )
}

const formatPercentText = (value: number) => String(formatPercentInput(value))
const formatIntegerText = (value: number) => String(Math.round(value))
const parsePercentText = (text: string): number | null => {
  const parsed = parseFloat(text)
  return Number.isNaN(parsed) ? null : parsed
}
const parseIntegerText = (text: string): number | null => {
  const parsed = parseInt(text, 10)
  return Number.isNaN(parsed) ? null : parsed
}

export function CanvasPositionControls({
  idPrefix,
  targetLabel,
  x,
  y,
  onChangeX,
  onChangeY,
  onNudge,
  step = 1,
  shiftStep = 5,
  xMin = 0,
  xMax = 100,
  yMin = 0,
  yMax = 100,
  width,
  height,
  onChangeWidth,
  onChangeHeight,
  minWidth = 0.4,
  maxWidth = 100,
  minHeight = 0.4,
  maxHeight = 100,
  page,
  pageCount,
  onChangePage,
  disabled = false,
}: CanvasPositionControlsProps) {
  const nudgeStep = (shiftKey: boolean) => (shiftKey ? shiftStep : step)

  const inputClass =
    'h-9 w-full min-w-0 rounded-lg border border-border bg-surface px-2.5 text-xs font-mono tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50'
  const nudgeBtnClass =
    'inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40 cursor-pointer transition-colors'

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-background p-3">
      {typeof page === 'number' && onChangePage && (
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={`${idPrefix}-page`}
            className="text-[11px] font-bold uppercase tracking-wide text-muted"
          >
            Page
          </label>
          <NumericInput
            id={`${idPrefix}-page`}
            value={page}
            format={formatIntegerText}
            parse={parseIntegerText}
            min={1}
            max={Math.max(1, pageCount ?? page)}
            step={1}
            disabled={disabled}
            onCommit={(parsed) => onChangePage(parsed)}
            className={`${inputClass} w-20 text-center`}
          />
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <label
            htmlFor={`${idPrefix}-x`}
            className="text-[11px] font-bold uppercase tracking-wide text-muted"
          >
            X (%)
          </label>
          <NumericInput
            id={`${idPrefix}-x`}
            value={x}
            format={formatPercentText}
            parse={parsePercentText}
            min={xMin}
            max={xMax}
            step={step}
            disabled={disabled}
            onCommit={onChangeX}
            className={inputClass}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label
            htmlFor={`${idPrefix}-y`}
            className="text-[11px] font-bold uppercase tracking-wide text-muted"
          >
            Y (%)
          </label>
          <NumericInput
            id={`${idPrefix}-y`}
            value={y}
            format={formatPercentText}
            parse={parsePercentText}
            min={yMin}
            max={yMax}
            step={step}
            disabled={disabled}
            onCommit={onChangeY}
            className={inputClass}
          />
        </div>
      </div>

      {typeof width === 'number' && typeof height === 'number' && onChangeWidth && onChangeHeight && (
        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${idPrefix}-width`}
              className="text-[11px] font-bold uppercase tracking-wide text-muted"
            >
              Width (%)
            </label>
            <NumericInput
              id={`${idPrefix}-width`}
              value={width}
              format={formatPercentText}
              parse={parsePercentText}
              min={minWidth}
              max={maxWidth}
              step={step}
              disabled={disabled}
              onCommit={onChangeWidth}
              className={inputClass}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${idPrefix}-height`}
              className="text-[11px] font-bold uppercase tracking-wide text-muted"
            >
              Height (%)
            </label>
            <NumericInput
              id={`${idPrefix}-height`}
              value={height}
              format={formatPercentText}
              parse={parsePercentText}
              min={minHeight}
              max={maxHeight}
              step={step}
              disabled={disabled}
              onCommit={onChangeHeight}
              className={inputClass}
            />
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] font-bold uppercase tracking-wide text-muted">Nudge</span>
        <div className="flex items-center gap-1" role="group" aria-label={`Nudge ${targetLabel} position`}>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Move ${targetLabel} left`}
            onClick={(event) => onNudge(-nudgeStep(event.shiftKey), 0)}
            className={nudgeBtnClass}
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Move ${targetLabel} up`}
            onClick={(event) => onNudge(0, -nudgeStep(event.shiftKey))}
            className={nudgeBtnClass}
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Move ${targetLabel} down`}
            onClick={(event) => onNudge(0, nudgeStep(event.shiftKey))}
            className={nudgeBtnClass}
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Move ${targetLabel} right`}
            onClick={(event) => onNudge(nudgeStep(event.shiftKey), 0)}
            className={nudgeBtnClass}
          >
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
