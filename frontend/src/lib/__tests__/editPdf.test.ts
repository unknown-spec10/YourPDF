import { describe, expect, it } from 'vitest'

import {
  createInitialEditHistory,
  editHistoryReducer,
  getChangedFormUpdates,
  moveAnnotationBy,
  serializeAnnotations,
  type AcroFormField,
  type AnnotationItem,
} from '@/lib/editPdf'

describe('editPdf state and serialization', () => {
  it('supports adding, updating, removing, undoing, and redoing annotations and form edits', () => {
    let state = createInitialEditHistory()

    const note: AnnotationItem = {
      id: 'n1',
      type: 'sticky_note',
      page: 0,
      color: '#d46537',
      opacity: 1,
      strokeWidth: 2,
      x: 0.5,
      y: 0.4,
      text: 'Check clause',
    }
    state = editHistoryReducer(state, { type: 'add-annotation', annotation: note })
    expect(state.present.annotations).toHaveLength(1)
    expect(state.selectedId).toBe('n1')

    state = editHistoryReducer(state, {
      type: 'set-form-value',
      fieldName: 'client_name',
      value: 'Acme Corp',
    })
    expect(state.present.formValues.client_name).toBe('Acme Corp')

    // Undo form edit
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.present.formValues.client_name).toBeUndefined()
    expect(state.present.annotations).toHaveLength(1)

    // Undo annotation
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.present.annotations).toHaveLength(0)

    // Redo both
    state = editHistoryReducer(state, { type: 'redo' })
    expect(state.present.annotations).toHaveLength(1)
    state = editHistoryReducer(state, { type: 'redo' })
    expect(state.present.formValues.client_name).toBe('Acme Corp')
  })

  it('clamps moved annotations within normalized [0, 1] page bounds', () => {
    const rect: AnnotationItem = {
      id: 'r1',
      type: 'rect',
      page: 0,
      color: '#38bdf8',
      opacity: 1,
      strokeWidth: 2,
      x0: 0.8,
      y0: 0.85,
      x1: 0.95,
      y1: 0.95,
    }
    const moved = moveAnnotationBy(rect, 0.2, 0.2)
    expect(moved.type).toBe('rect')
    if (moved.type === 'rect') {
      expect(moved.x1).toBe(1)
      expect(moved.y1).toBe(1)
      expect(moved.x0).toBeCloseTo(0.85, 4)
      expect(moved.y0).toBeCloseTo(0.9, 4)
    }
  })

  it('serializes annotations and computes changed AcroForm updates only', () => {
    const serialized = serializeAnnotations([
      {
        id: 't1',
        type: 'textbox',
        page: 0,
        color: '#d46537',
        opacity: 1,
        strokeWidth: 2,
        x0: 0.1,
        y0: 0.2,
        x1: 0.4,
        y1: 0.3,
        text: '  Hello  ',
        fontSize: 14,
      },
      {
        id: 't-empty',
        type: 'textbox',
        page: 0,
        color: '#d46537',
        opacity: 1,
        strokeWidth: 2,
        x0: 0.1,
        y0: 0.2,
        x1: 0.4,
        y1: 0.3,
        text: '   ',
        fontSize: 14,
      },
    ])
    expect(serialized).toEqual([
      {
        type: 'textbox',
        page: 0,
        color: '#d46537',
        opacity: 1,
        stroke_width: 2,
        x0: 0.1,
        y0: 0.2,
        x1: 0.4,
        y1: 0.3,
        text: 'Hello',
        font_size: 14,
      },
    ])

    const fields: AcroFormField[] = [
      {
        id: 'f1',
        xref: 10,
        page: 0,
        field_name: 'client_name',
        field_label: 'Client Name',
        field_type: 'text',
        rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 },
        value: 'Old',
        on_state: '',
        options: [],
        multiline: false,
        read_only: false,
      },
      {
        id: 'f2',
        xref: 11,
        page: 0,
        field_name: 'locked',
        field_label: 'Locked',
        field_type: 'text',
        rect: { x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.25 },
        value: 'Fixed',
        on_state: '',
        options: [],
        multiline: false,
        read_only: true,
      },
    ]

    const updates = getChangedFormUpdates(
      fields,
      { client_name: 'Old', locked: 'Fixed' },
      { client_name: 'Acme Corp', locked: 'Changed' },
    )
    expect(updates).toEqual([{ field_name: 'client_name', page: 0, value: 'Acme Corp' }])
  })

  it('merges init-form-values into present, past, and future without clearing undo history or overwriting user edits', () => {
    let state = createInitialEditHistory()

    const firstNote: AnnotationItem = {
      id: 'n1',
      type: 'sticky_note',
      page: 0,
      color: '#f5c842',
      opacity: 1,
      strokeWidth: 2,
      x: 0.2,
      y: 0.2,
      text: 'First note',
    }
    const secondNote: AnnotationItem = {
      id: 'n2',
      type: 'sticky_note',
      page: 0,
      color: '#d46537',
      opacity: 1,
      strokeWidth: 2,
      x: 0.5,
      y: 0.5,
      text: 'Second note',
    }

    // Draw two annotations and undo the second so both past and future are populated.
    state = editHistoryReducer(state, { type: 'add-annotation', annotation: firstNote })
    state = editHistoryReducer(state, { type: 'add-annotation', annotation: secondNote })
    state = editHistoryReducer(state, { type: 'undo' })

    // Simulate a user already editing a field before background hydration arrives.
    state = editHistoryReducer(state, {
      type: 'set-form-value',
      fieldName: 'client_name',
      value: 'User Typed',
    })
    // Now undo once to keep a future snapshot as well.
    state = editHistoryReducer(state, { type: 'undo' })
    state = editHistoryReducer(state, { type: 'redo' })

    expect(state.past).toHaveLength(2)
    expect(state.present.annotations).toHaveLength(1)
    expect(state.present.formValues.client_name).toBe('User Typed')

    // Undo one step so future has the User Typed snapshot while past has the empty-annotations snapshot.
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.past).toHaveLength(1)
    expect(state.future).toHaveLength(1)

    // Background inspect-forms resolves with baseline values.
    state = editHistoryReducer(state, {
      type: 'init-form-values',
      values: { client_name: 'Default Name', agree: false },
    })

    // Past and future are preserved and hydrated with baseline defaults.
    expect(state.past).toHaveLength(1)
    expect(state.future).toHaveLength(1)
    expect(state.present.formValues).toEqual({ client_name: 'Default Name', agree: false })
    expect(state.past[0].formValues).toEqual({ client_name: 'Default Name', agree: false })
    // User-entered value in future snapshot is NOT overwritten by baseline default.
    expect(state.future[0].formValues).toEqual({ client_name: 'User Typed', agree: false })

    // Undoing still removes the first annotation cleanly while keeping hydrated defaults.
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.present.annotations).toHaveLength(0)
    expect(state.present.formValues).toEqual({ client_name: 'Default Name', agree: false })
  })
})
