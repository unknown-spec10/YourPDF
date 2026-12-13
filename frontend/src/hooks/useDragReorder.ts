'use client'

import { type DragEvent, useCallback, useState } from 'react'

export interface UseDragReorderOptions {
  /** Optional guard called before starting a drag; returning false cancels dragStart. */
  canDragStart?: (index: number, event: DragEvent<HTMLElement>) => boolean
}

export interface DragReorderItemProps {
  draggable: boolean
  onDragStart: (event: DragEvent<HTMLElement>) => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDrop: (event: DragEvent<HTMLElement>) => void
  onDragEnd: () => void
}

export interface UseDragReorderResult {
  dragIndex: number | null
  dragOverIndex: number | null
  handleDragStart: (index: number, event: DragEvent<HTMLElement>) => void
  handleDragOver: (index: number, event: DragEvent<HTMLElement>) => void
  handleDrop: (targetIndex: number, event: DragEvent<HTMLElement>) => void
  handleDragEnd: () => void
  getItemProps: (index: number, options?: { disabled?: boolean }) => DragReorderItemProps
}

/**
 * Shared HTML5 drag-and-drop reorder state and handlers wired to an ordered list's
 * `move(fromIndex, toIndex)` callback.
 */
export function useDragReorder(
  onMove: (fromIndex: number, toIndex: number) => void,
  options?: UseDragReorderOptions,
): UseDragReorderResult {
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const canDragStart = options?.canDragStart

  const handleDragStart = useCallback(
    (index: number, event: DragEvent<HTMLElement>) => {
      if (canDragStart && !canDragStart(index, event)) {
        event.preventDefault()
        return
      }
      setDragIndex(index)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', String(index))
    },
    [canDragStart],
  )

  const handleDragOver = useCallback((index: number, event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDragOverIndex(index)
  }, [])

  const handleDrop = useCallback(
    (targetIndex: number, event: DragEvent<HTMLElement>) => {
      event.preventDefault()
      const raw = event.dataTransfer?.getData('text/plain')
      const from = dragIndex ?? (raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN)
      if (Number.isInteger(from) && from !== targetIndex) {
        onMove(from, targetIndex)
      }
      setDragIndex(null)
      setDragOverIndex(null)
    },
    [dragIndex, onMove],
  )

  const handleDragEnd = useCallback(() => {
    setDragIndex(null)
    setDragOverIndex(null)
  }, [])

  const getItemProps = useCallback(
    (index: number, itemOptions?: { disabled?: boolean }): DragReorderItemProps => ({
      draggable: !itemOptions?.disabled,
      onDragStart: (event) => handleDragStart(index, event),
      onDragOver: (event) => handleDragOver(index, event),
      onDrop: (event) => handleDrop(index, event),
      onDragEnd: handleDragEnd,
    }),
    [handleDragEnd, handleDragOver, handleDragStart, handleDrop],
  )

  return {
    dragIndex,
    dragOverIndex,
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd,
    getItemProps,
  }
}

export default useDragReorder
