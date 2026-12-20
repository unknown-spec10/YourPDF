import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MAX_HISTORY_STEPS,
  createHistoryState,
  pushHistoryState,
  redoHistoryState,
  resetHistoryState,
  undoHistoryState,
  type HistoryState,
} from '@/lib/history'

describe('history state primitives', () => {
  it('creates an empty history state with null coalesceKey', () => {
    const state = createHistoryState('initial')
    expect(state).toEqual({
      past: [],
      present: 'initial',
      future: [],
      coalesceKey: null,
    })
  })

  it('pushes, undoes, redoes, and clears future on a new push', () => {
    let state = createHistoryState(0)
    state = pushHistoryState(state, 1)
    state = pushHistoryState(state, 2)
    expect(state.past).toEqual([0, 1])
    expect(state.present).toBe(2)
    expect(state.future).toEqual([])

    state = undoHistoryState(state)
    expect(state.past).toEqual([0])
    expect(state.present).toBe(1)
    expect(state.future).toEqual([2])

    state = undoHistoryState(state)
    expect(state.past).toEqual([])
    expect(state.present).toBe(0)
    expect(state.future).toEqual([1, 2])

    // No-op undo preserves referential identity
    expect(undoHistoryState(state)).toBe(state)

    state = redoHistoryState(state)
    expect(state.past).toEqual([0])
    expect(state.present).toBe(1)
    expect(state.future).toEqual([2])

    // Pushing a new branch clears future
    state = pushHistoryState(state, 99)
    expect(state.past).toEqual([0, 1])
    expect(state.present).toBe(99)
    expect(state.future).toEqual([])

    // No-op redo preserves referential identity
    expect(redoHistoryState(state)).toBe(state)
  })

  it('enforces maxSteps symmetrically on both past and future stacks', () => {
    let state = createHistoryState(0)
    for (let i = 1; i <= 5; i += 1) {
      state = pushHistoryState(state, i, { maxSteps: 3 })
    }
    expect(state.present).toBe(5)
    expect(state.past).toEqual([2, 3, 4])

    // Undo more times than a smaller future cap allows
    state = undoHistoryState(state, { maxSteps: 2 })
    expect(state.present).toBe(4)
    expect(state.future).toEqual([5])

    state = undoHistoryState(state, { maxSteps: 2 })
    expect(state.present).toBe(3)
    expect(state.future).toEqual([4, 5])

    state = undoHistoryState(state, { maxSteps: 2 })
    expect(state.present).toBe(2)
    expect(state.future).toEqual([3, 4])

    // Redo also respects maxSteps on past
    let redoState: HistoryState<number> = {
      past: [1, 2],
      present: 3,
      future: [4, 5],
      coalesceKey: null,
    }
    redoState = redoHistoryState(redoState, { maxSteps: 2 })
    expect(redoState.past).toEqual([2, 3])
    expect(redoState.present).toBe(4)
    expect(redoState.future).toEqual([5])
  })

  it('applies DEFAULT_MAX_HISTORY_STEPS when maxSteps is omitted and handles maxSteps = 0', () => {
    let state = createHistoryState(0)
    for (let i = 1; i <= DEFAULT_MAX_HISTORY_STEPS + 10; i += 1) {
      state = pushHistoryState(state, i)
    }
    expect(state.past).toHaveLength(DEFAULT_MAX_HISTORY_STEPS)
    expect(state.past[0]).toBe(10)

    const zeroCap = pushHistoryState(createHistoryState('a'), 'b', { maxSteps: 0 })
    expect(zeroCap.past).toEqual([])
    expect(zeroCap.present).toBe('b')
  })

  it('coalesces consecutive pushes with the same coalesceKey and breaks coalescing on key change, undo, or reset', () => {
    let state = createHistoryState('start')
    state = pushHistoryState(state, 'drag-1', { coalesceKey: 'drag:box-1' })
    state = pushHistoryState(state, 'drag-2', { coalesceKey: 'drag:box-1' })
    state = pushHistoryState(state, 'drag-3', { coalesceKey: 'drag:box-1' })

    expect(state.past).toEqual(['start'])
    expect(state.present).toBe('drag-3')
    expect(state.coalesceKey).toBe('drag:box-1')

    // Different coalesce key pushes a new past snapshot
    state = pushHistoryState(state, 'resize-1', { coalesceKey: 'resize:box-1' })
    expect(state.past).toEqual(['start', 'drag-3'])
    expect(state.present).toBe('resize-1')
    expect(state.coalesceKey).toBe('resize:box-1')

    // Undo clears coalesceKey so a subsequent push with the same key creates a fresh step
    state = undoHistoryState(state)
    expect(state.present).toBe('drag-3')
    expect(state.coalesceKey).toBeNull()

    state = pushHistoryState(state, 'drag-4', { coalesceKey: 'drag:box-1' })
    expect(state.past).toEqual(['start', 'drag-3'])
    expect(state.present).toBe('drag-4')

    // Reset clears stacks and coalesceKey
    state = resetHistoryState('fresh')
    expect(state).toEqual({
      past: [],
      present: 'fresh',
      future: [],
      coalesceKey: null,
    })
  })
})
