import { act, renderHook } from '@testing-library/react'
import type { DragEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { useDragReorder } from '../useDragReorder'

function fakeDragEvent(data: Record<string, string> = {}) {
  const store = { ...data }
  return {
    preventDefault: vi.fn(),
    dataTransfer: {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn((type: string, value: string) => {
        store[type] = value
      }),
      getData: vi.fn((type: string) => store[type] ?? ''),
    },
  } as unknown as DragEvent<HTMLElement>
}

describe('useDragReorder', () => {
  it('cancels dragStart and prevents default when canDragStart returns false', () => {
    const onMove = vi.fn()
    const canDragStart = vi.fn(() => false)
    const { result } = renderHook(() => useDragReorder(onMove, { canDragStart }))

    const event = fakeDragEvent()
    act(() => result.current.handleDragStart(1, event))

    expect(canDragStart).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(event.dataTransfer.setData).not.toHaveBeenCalled()
    expect(result.current.dragIndex).toBeNull()
  })

  it('reports draggable=false for disabled items', () => {
    const { result } = renderHook(() => useDragReorder(vi.fn()))

    expect(result.current.getItemProps(0).draggable).toBe(true)
    expect(result.current.getItemProps(0, { disabled: true }).draggable).toBe(false)
  })

  it('moves the item on drop using the dragStart index', () => {
    const onMove = vi.fn()
    const { result } = renderHook(() => useDragReorder(onMove))

    const startEvent = fakeDragEvent()
    act(() => result.current.handleDragStart(0, startEvent))
    expect(result.current.dragIndex).toBe(0)
    expect(startEvent.dataTransfer.setData).toHaveBeenCalledWith('text/plain', '0')

    const overEvent = fakeDragEvent({ 'text/plain': '0' })
    act(() => result.current.handleDragOver(2, overEvent))
    expect(result.current.dragOverIndex).toBe(2)
    expect(overEvent.preventDefault).toHaveBeenCalledTimes(1)

    const dropEvent = fakeDragEvent({ 'text/plain': '0' })
    act(() => result.current.handleDrop(2, dropEvent))
    expect(onMove).toHaveBeenCalledWith(0, 2)
    expect(result.current.dragIndex).toBeNull()
    // dragOverIndex clears on dragEnd, not on drop (asserted in the dragEnd test below).
  })

  it('does not move on drop onto the same index or with an unparseable payload', () => {
    const onMove = vi.fn()
    const { result } = renderHook(() => useDragReorder(onMove))

    act(() => result.current.handleDragStart(1, fakeDragEvent()))
    act(() => result.current.handleDrop(1, fakeDragEvent({ 'text/plain': '1' })))
    expect(onMove).not.toHaveBeenCalled()

    act(() => result.current.handleDrop(0, fakeDragEvent({ 'text/plain': 'nope' })))
    expect(onMove).not.toHaveBeenCalled()
  })

  it('clears drag state on dragEnd', () => {
    const { result } = renderHook(() => useDragReorder(vi.fn()))

    act(() => result.current.handleDragStart(0, fakeDragEvent()))
    act(() => result.current.handleDragOver(1, fakeDragEvent()))
    expect(result.current.dragIndex).toBe(0)
    expect(result.current.dragOverIndex).toBe(1)

    act(() => result.current.handleDragEnd())
    expect(result.current.dragIndex).toBeNull()
    expect(result.current.dragOverIndex).toBeNull()
  })
})
