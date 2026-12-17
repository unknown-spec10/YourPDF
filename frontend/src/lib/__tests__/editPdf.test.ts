import { describe, expect, it } from 'vitest'

import {
  EMPTY_PAGE_OVERLAYS,
  buildEditPageOverlays,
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
})

describe('buildEditPageOverlays', () => {
  const makeField = (
    overrides: Partial<AcroFormField> & Pick<AcroFormField, 'id' | 'page' | 'field_name'>,
  ): AcroFormField => ({
    xref: 1,
    field_label: overrides.field_name,
    field_type: 'text',
    rect: { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.2 },
    value: '',
    on_state: '',
    options: [],
    multiline: false,
    read_only: false,
    ...overrides,
  })

  const makeNote = (id: string, page: number, text = 'Note'): AnnotationItem => ({
    id,
    type: 'sticky_note',
    page,
    color: '#d46537',
    opacity: 1,
    strokeWidth: 2,
    x: 0.3,
    y: 0.4,
    text,
  })

  it('reuses unchanged page payloads and updates shared-name form fields across all matching pages', () => {
    const formFields: AcroFormField[] = [
      makeField({ id: 'p0_radio', page: 0, field_name: 'plan', field_type: 'radio', on_state: 'A' }),
      makeField({ id: 'p1_radio', page: 1, field_name: 'plan', field_type: 'radio', on_state: 'B' }),
      makeField({ id: 'p2_notes', page: 2, field_name: 'notes', field_type: 'text' }),
    ]

    const initial = buildEditPageOverlays(EMPTY_PAGE_OVERLAYS, {
      annotations: [],
      formFields,
      formValues: { plan: 'A', notes: 'Original' },
      selectedId: null,
      openNoteId: null,
      pageCount: 3,
      interactiveOverlays: true,
    })

    expect(initial.get(0)?.formValues).toEqual({ plan: 'A' })
    expect(initial.get(1)?.formValues).toEqual({ plan: 'A' })
    expect(initial.get(2)?.formValues).toEqual({ notes: 'Original' })

    // Calling again with identical inputs returns the same Map reference.
    const same = buildEditPageOverlays(initial, {
      annotations: [],
      formFields,
      formValues: { plan: 'A', notes: 'Original' },
      selectedId: null,
      openNoteId: null,
      pageCount: 3,
      interactiveOverlays: true,
    })
    expect(same).toBe(initial)

    // Updating the shared radio group 'plan' updates pages 0 and 1, while page 2 keeps its reference.
    const afterRadioChange = buildEditPageOverlays(initial, {
      annotations: [],
      formFields,
      formValues: { plan: 'B', notes: 'Original' },
      selectedId: null,
      openNoteId: null,
      pageCount: 3,
      interactiveOverlays: true,
    })
    expect(afterRadioChange.get(0)).not.toBe(initial.get(0))
    expect(afterRadioChange.get(1)).not.toBe(initial.get(1))
    expect(afterRadioChange.get(0)?.formValues).toEqual({ plan: 'B' })
    expect(afterRadioChange.get(1)?.formValues).toEqual({ plan: 'B' })
    expect(afterRadioChange.get(2)).toBe(initial.get(2))
  })

  it('scopes selectedId and openNoteId to owning pages and updates both old and new pages on move', () => {
    const noteA = makeNote('note_a', 0, 'Page 1 note')
    const noteB = makeNote('note_b', 1, 'Page 2 note')
    const annotations: AnnotationItem[] = [noteA, noteB]

    const first = buildEditPageOverlays(EMPTY_PAGE_OVERLAYS, {
      annotations,
      formFields: [],
      formValues: {},
      selectedId: 'note_a',
      openNoteId: 'note_a',
      pageCount: 3,
      interactiveOverlays: false,
    })
    expect(first.get(0)?.selectedId).toBe('note_a')
    expect(first.get(0)?.openNoteId).toBe('note_a')
    expect(first.get(1)?.selectedId).toBeNull()
    expect(first.get(1)?.openNoteId).toBeNull()
    expect(first.get(2)?.selectedId).toBeNull()

    // Move selection and open note from page 0 to page 1: pages 0 and 1 update, page 2 is reused.
    const moved = buildEditPageOverlays(first, {
      annotations,
      formFields: [],
      formValues: {},
      selectedId: 'note_b',
      openNoteId: 'note_b',
      pageCount: 3,
      interactiveOverlays: false,
    })
    expect(moved.get(0)).not.toBe(first.get(0))
    expect(moved.get(0)?.selectedId).toBeNull()
    expect(moved.get(0)?.openNoteId).toBeNull()
    expect(moved.get(0)?.annotations).toBe(first.get(0)?.annotations)

    expect(moved.get(1)).not.toBe(first.get(1))
    expect(moved.get(1)?.selectedId).toBe('note_b')
    expect(moved.get(1)?.openNoteId).toBe('note_b')
    expect(moved.get(1)?.annotations).toBe(first.get(1)?.annotations)

    expect(moved.get(2)).toBe(first.get(2))
  })
})
