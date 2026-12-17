import { describe, expect, it } from 'vitest'

import {
  COLOR_PRESETS,
  computeClampedPopoverPosition,
  createDefaultToolStyles,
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

  it('creates isolated per-tool default styles', () => {
    const styles = createDefaultToolStyles()
    expect(styles.highlight.color).toBe(COLOR_PRESETS[0].hex)
    expect(styles.highlight.opacity).toBe(45)
    expect(styles.sticky_note.color).toBe(COLOR_PRESETS[1].hex)
    expect(styles.sticky_note.opacity).toBe(100)
    expect(styles.textbox.color).toBe(COLOR_PRESETS[4].hex)
    expect(styles.textbox.fontSize).toBe(14)

    // Mutating one tool entry does not affect others
    styles.highlight.color = '#38bdf8'
    expect(styles.rect.color).toBe(COLOR_PRESETS[1].hex)
  })

  it('clamps sticky note popover coordinates inside desktop and mobile viewport bounds for all corners', () => {
    const popoverSize = { width: 240, height: 140 }
    const desktopViewport = { left: 0, top: 0, right: 1280, bottom: 800 }
    const mobileViewport = { left: 0, top: 0, right: 390, bottom: 844 }

    const desktopCorners = [
      { left: 10, top: 10, right: 34, bottom: 34 }, // top-left
      { left: 1240, top: 10, right: 1264, bottom: 34 }, // top-right
      { left: 10, top: 760, right: 34, bottom: 784 }, // bottom-left
      { left: 1240, top: 760, right: 1264, bottom: 784 }, // bottom-right
    ]

    for (const anchor of desktopCorners) {
      const pos = computeClampedPopoverPosition(anchor, popoverSize, desktopViewport)
      expect(pos.left).toBeGreaterThanOrEqual(16)
      expect(pos.left + popoverSize.width).toBeLessThanOrEqual(1280 - 16)
      expect(pos.top).toBeGreaterThanOrEqual(16)
      expect(pos.top + popoverSize.height).toBeLessThanOrEqual(800 - 16)
    }

    const mobileCorners = [
      { left: 8, top: 12, right: 32, bottom: 36 },
      { left: 356, top: 12, right: 380, bottom: 36 },
      { left: 8, top: 800, right: 32, bottom: 824 },
      { left: 356, top: 800, right: 380, bottom: 824 },
    ]

    for (const anchor of mobileCorners) {
      const pos = computeClampedPopoverPosition(anchor, popoverSize, mobileViewport)
      expect(pos.left).toBeGreaterThanOrEqual(16)
      expect(pos.left + popoverSize.width).toBeLessThanOrEqual(390 - 16)
      expect(pos.top).toBeGreaterThanOrEqual(16)
      expect(pos.top + popoverSize.height).toBeLessThanOrEqual(844 - 16)
    }
  })
})
