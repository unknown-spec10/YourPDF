import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CanvasPositionControls,
  MIN_RECT_SIZE,
  clampNormalizedRect,
  createCenteredNormalizedRect,
  moveNormalizedRect,
  resizeNormalizedRect,
  resizeNormalizedRectCorner,
  useCanvasKeyboardMovement,
  useCanvasLiveAnnouncement,
} from '../CanvasPositionControls'

function KeyboardHarness({
  onMove,
  onResize,
  onScale,
  onHorizontalEdge,
  onDelete,
}: {
  onMove: (dx: number, dy: number) => void
  onResize?: (dw: number, dh: number) => void
  onScale?: (delta: number) => void
  onHorizontalEdge?: (edge: 'start' | 'end') => void
  onDelete?: () => void
}) {
  const onKeyDown = useCanvasKeyboardMovement({
    step: 1,
    shiftStep: 5,
    onMove,
    onResize,
    onScale,
    onHorizontalEdge,
    onDelete,
  })
  return (
    <div tabIndex={0} role="group" aria-label="Canvas target" onKeyDown={onKeyDown}>
      <input aria-label="Nested input" />
      <select aria-label="Nested select">
        <option value="a">A</option>
      </select>
    </div>
  )
}

function LiveRegionHarness() {
  const { announcement, announce } = useCanvasLiveAnnouncement(250)
  return (
    <div>
      <button type="button" onClick={() => announce('First')}>
        announce-1
      </button>
      <button type="button" onClick={() => announce('Second')}>
        announce-2
      </button>
      <div role="status" aria-live="polite">
        {announcement}
      </div>
    </div>
  )
}

describe('CanvasPositionControls utilities', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('clamps normalized rects to 0..1 with minimum size 0.004', () => {
    expect(clampNormalizedRect({ x0: -0.2, y0: -0.1, x1: -0.1, y1: 0.001 })).toEqual({
      x0: 0,
      y0: 0,
      x1: MIN_RECT_SIZE,
      y1: MIN_RECT_SIZE,
    })

    expect(clampNormalizedRect({ x0: 0.999, y0: 0.999, x1: 1.5, y1: 1.5 })).toEqual({
      x0: 1 - MIN_RECT_SIZE,
      y0: 1 - MIN_RECT_SIZE,
      x1: 1,
      y1: 1,
    })
  })

  it('moves normalized rects while preserving width and height at edges', () => {
    const moved = moveNormalizedRect({ x0: 0.8, y0: 0.85, x1: 0.95, y1: 0.95 }, 0.2, 0.2)
    expect(moved).toEqual({ x0: 0.85, y0: 0.9, x1: 1, y1: 1 })
  })

  it('resizes normalized rects with minimum dimension clamping', () => {
    const shrunk = resizeNormalizedRect({ x0: 0.2, y0: 0.2, x1: 0.21, y1: 0.21 }, -0.1, -0.1)
    expect(shrunk).toEqual({ x0: 0.2, y0: 0.2, x1: 0.204, y1: 0.204 })
  })

  it('resizes any of the four corners while anchoring opposite edges and clamping to [0, 1] and MIN_RECT_SIZE', () => {
    const base = { x0: 0.2, y0: 0.3, x1: 0.6, y1: 0.7 }

    expect(resizeNormalizedRectCorner(base, 'nw', -0.05, 0.05)).toEqual({
      x0: 0.15,
      y0: 0.35,
      x1: 0.6,
      y1: 0.7,
    })
    expect(resizeNormalizedRectCorner(base, 'ne', 0.1, -0.1)).toEqual({
      x0: 0.2,
      y0: 0.2,
      x1: 0.7,
      y1: 0.7,
    })
    expect(resizeNormalizedRectCorner(base, 'sw', 0.05, 0.1)).toEqual({
      x0: 0.25,
      y0: 0.3,
      x1: 0.6,
      y1: 0.8,
    })
    expect(resizeNormalizedRectCorner(base, 'se', -0.1, -0.05)).toEqual({
      x0: 0.2,
      y0: 0.3,
      x1: 0.5,
      y1: 0.65,
    })

    // Clamping past page bounds and past opposite edge (MIN_RECT_SIZE)
    expect(resizeNormalizedRectCorner(base, 'nw', -0.5, 0.9)).toEqual({
      x0: 0,
      y0: 0.7 - MIN_RECT_SIZE,
      x1: 0.6,
      y1: 0.7,
    })
    expect(resizeNormalizedRectCorner(base, 'se', 0.9, -0.9)).toEqual({
      x0: 0.2,
      y0: 0.3,
      x1: 1,
      y1: 0.3 + MIN_RECT_SIZE,
    })
  })

  it('creates centered rects clamped within page bounds', () => {
    expect(createCenteredNormalizedRect(0.5, 0.5, 0.25, 0.1)).toEqual({
      x0: 0.375,
      y0: 0.45,
      x1: 0.625,
      y1: 0.55,
    })
    expect(createCenteredNormalizedRect(0.02, 0.99, 0.25, 0.1)).toEqual({
      x0: 0,
      y0: 0.9,
      x1: 0.25,
      y1: 1,
    })
  })
})

describe('CanvasPositionControls component', () => {
  it('renders labeled coordinate inputs, clamps values, and triggers directional nudges', () => {
    const onChangeX = vi.fn()
    const onChangeY = vi.fn()
    const onChangeWidth = vi.fn()
    const onChangeHeight = vi.fn()
    const onChangePage = vi.fn()
    const onNudge = vi.fn()

    render(
      <CanvasPositionControls
        idPrefix="box"
        targetLabel="redaction box"
        page={1}
        pageCount={3}
        onChangePage={onChangePage}
        x={20}
        y={30}
        width={25}
        height={10}
        onChangeX={onChangeX}
        onChangeY={onChangeY}
        onChangeWidth={onChangeWidth}
        onChangeHeight={onChangeHeight}
        onNudge={onNudge}
      />,
    )

    fireEvent.change(screen.getByLabelText('X (%)'), { target: { value: '150' } })
    expect(onChangeX).toHaveBeenCalledWith(100)

    fireEvent.change(screen.getByLabelText('Y (%)'), { target: { value: '-5' } })
    expect(onChangeY).toHaveBeenCalledWith(0)

    fireEvent.change(screen.getByLabelText('Width (%)'), { target: { value: '0' } })
    expect(onChangeWidth).toHaveBeenCalledWith(0.4)

    fireEvent.change(screen.getByLabelText('Height (%)'), { target: { value: '40' } })
    expect(onChangeHeight).toHaveBeenCalledWith(40)

    fireEvent.change(screen.getByLabelText('Page'), { target: { value: '5' } })
    expect(onChangePage).toHaveBeenCalledWith(3)

    fireEvent.click(screen.getByRole('button', { name: 'Move redaction box left' }))
    expect(onNudge).toHaveBeenLastCalledWith(-1, 0)

    fireEvent.click(screen.getByRole('button', { name: 'Move redaction box down' }), { shiftKey: true })
    expect(onNudge).toHaveBeenLastCalledWith(0, 5)
  })

  it('preserves intermediate typing text instead of snapping back to the prop value', () => {
    const onChangeX = vi.fn()
    render(
      <CanvasPositionControls
        idPrefix="box"
        targetLabel="redaction box"
        x={70}
        y={30}
        onChangeX={onChangeX}
        onChangeY={vi.fn()}
        onNudge={vi.fn()}
      />,
    )

    const xInput = screen.getByLabelText('X (%)') as HTMLInputElement
    // Controlled inputs used to snap back here: clearing re-rendered "70", so
    // typing 42 over 70 produced "2" then "24".
    fireEvent.focus(xInput)
    fireEvent.change(xInput, { target: { value: '' } })
    expect(xInput.value).toBe('')
    expect(onChangeX).not.toHaveBeenCalled()

    fireEvent.change(xInput, { target: { value: '4' } })
    expect(xInput.value).toBe('4')
    expect(onChangeX).toHaveBeenLastCalledWith(4)

    fireEvent.change(xInput, { target: { value: '42' } })
    expect(xInput.value).toBe('42')
    expect(onChangeX).toHaveBeenLastCalledWith(42)

    // Blur with unparseable text restores the formatted prop value.
    fireEvent.change(xInput, { target: { value: '' } })
    fireEvent.blur(xInput)
    expect(xInput.value).toBe('70')
  })
})

describe('useCanvasKeyboardMovement', () => {
  it('handles arrows, Shift+arrows, Alt+arrows, Home/End, +/-, and Delete while ignoring inputs', () => {
    const onMove = vi.fn()
    const onResize = vi.fn()
    const onScale = vi.fn()
    const onHorizontalEdge = vi.fn()
    const onDelete = vi.fn()

    render(
      <KeyboardHarness
        onMove={onMove}
        onResize={onResize}
        onScale={onScale}
        onHorizontalEdge={onHorizontalEdge}
        onDelete={onDelete}
      />,
    )

    const target = screen.getByRole('group', { name: 'Canvas target' })
    fireEvent.keyDown(target, { key: 'ArrowRight' })
    expect(onMove).toHaveBeenLastCalledWith(1, 0)

    fireEvent.keyDown(target, { key: 'ArrowUp', shiftKey: true })
    expect(onMove).toHaveBeenLastCalledWith(0, -5)

    fireEvent.keyDown(target, { key: 'ArrowRight', altKey: true })
    expect(onResize).toHaveBeenLastCalledWith(1, 0)

    fireEvent.keyDown(target, { key: 'Home' })
    expect(onHorizontalEdge).toHaveBeenLastCalledWith('start')

    fireEvent.keyDown(target, { key: 'End' })
    expect(onHorizontalEdge).toHaveBeenLastCalledWith('end')

    fireEvent.keyDown(target, { key: '+' })
    expect(onScale).toHaveBeenLastCalledWith(1)

    fireEvent.keyDown(target, { key: '-' })
    expect(onScale).toHaveBeenLastCalledWith(-1)

    fireEvent.keyDown(target, { key: 'Delete' })
    expect(onDelete).toHaveBeenCalledTimes(1)

    // Shortcuts inside input/select or with Ctrl are ignored.
    fireEvent.keyDown(screen.getByLabelText('Nested input'), { key: 'ArrowLeft' })
    fireEvent.keyDown(screen.getByLabelText('Nested select'), { key: 'Delete' })
    fireEvent.keyDown(target, { key: 'ArrowLeft', ctrlKey: true })
    expect(onMove).toHaveBeenCalledTimes(2)
    expect(onDelete).toHaveBeenCalledTimes(1)
  })
})

describe('useCanvasLiveAnnouncement', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces rapid announcements', () => {
    vi.useFakeTimers()
    render(<LiveRegionHarness />)

    fireEvent.click(screen.getByRole('button', { name: 'announce-1' }))
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('status')).toHaveTextContent('')

    fireEvent.click(screen.getByRole('button', { name: 'announce-2' }))
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(screen.getByRole('status')).toHaveTextContent('Second')
  })
})
