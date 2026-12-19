import { describe, expect, it } from 'vitest'

import {
  COLOR_PRESETS,
  EMPTY_PAGE_OVERLAYS,
  buildEditPageOverlays,
  collectOrderedImageAssets,
  computeClampedPopoverPosition,
  createDefaultToolStyles,
  createEditPageOverlayCache,
  createInitialEditHistory,
  editHistoryReducer,
  getAnnotationBounds,
  getAnnotationLabel,
  getChangedFormUpdates,
  getExportableAnnotations,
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

  it('includes white in COLOR_PRESETS and supports image and whiteout annotations with undo/redo and serialization', () => {
    expect(COLOR_PRESETS.some((preset) => preset.hex === '#ffffff')).toBe(true)

    let state = createInitialEditHistory()
    const whiteout: AnnotationItem = {
      id: 'w1',
      type: 'rect',
      page: 0,
      color: '#ffffff',
      fillColor: '#ffffff',
      isWhiteout: true,
      opacity: 1,
      strokeWidth: 1,
      x0: 0.1,
      y0: 0.1,
      x1: 0.4,
      y1: 0.15,
    }
    const img: AnnotationItem = {
      id: 'i1',
      type: 'image',
      page: 0,
      color: '#ffffff',
      opacity: 1,
      strokeWidth: 1,
      x0: 0.6,
      y0: 0.05,
      x1: 0.85,
      y1: 0.2,
      assetId: 'asset-1',
      fileName: 'logo.png',
      previewUrl: 'blob:test-logo',
      naturalWidth: 200,
      naturalHeight: 100,
      lockAspectRatio: true,
    }

    expect(getAnnotationLabel(whiteout)).toBe('Whiteout')
    expect(getAnnotationLabel(img)).toBe('Image')

    state = editHistoryReducer(state, { type: 'add-annotation', annotation: whiteout })
    state = editHistoryReducer(state, { type: 'add-annotation', annotation: img })
    expect(state.present.annotations).toHaveLength(2)
    expect(state.selectedId).toBe('i1')

    const movedImg = moveAnnotationBy(img, 0.3, -0.2)
    expect(getAnnotationBounds(movedImg)).toEqual({
      x0: 0.75,
      y0: 0,
      x1: 1,
      y1: 0.15,
    })

    // Undo / redo / remove image
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.present.annotations).toHaveLength(1)
    state = editHistoryReducer(state, { type: 'redo' })
    expect(state.present.annotations).toHaveLength(2)
    state = editHistoryReducer(state, { type: 'remove-annotation', id: 'w1' })
    expect(state.present.annotations).toHaveLength(1)
    state = editHistoryReducer(state, { type: 'undo' })
    expect(state.present.annotations).toHaveLength(2)

    const logoFile = new File(['png-bytes'], 'logo.png', { type: 'image/png' })
    const assetMap = new Map<string, File>([['asset-1', logoFile]])
    const { assetIndexById, orderedFiles } = collectOrderedImageAssets(
      state.present.annotations,
      assetMap,
    )
    expect(orderedFiles).toEqual([logoFile])
    expect(assetIndexById.get('asset-1')).toBe(0)

    const serialized = serializeAnnotations(state.present.annotations, assetIndexById)
    expect(serialized).toEqual([
      {
        type: 'rect',
        page: 0,
        color: '#ffffff',
        fill_color: '#ffffff',
        opacity: 1,
        stroke_width: 1,
        x0: 0.1,
        y0: 0.1,
        x1: 0.4,
        y1: 0.15,
      },
      {
        type: 'image',
        page: 0,
        color: '#ffffff',
        opacity: 1,
        stroke_width: 1,
        x0: 0.6,
        y0: 0.05,
        x1: 0.85,
        y1: 0.2,
        asset_index: 0,
      },
    ])
  })

  it('never reuses another uploaded asset index when an image asset is missing from the map', () => {
    const makeImage = (id: string, assetId: string): AnnotationItem => ({
      id,
      type: 'image',
      page: 0,
      color: '#ffffff',
      opacity: 1,
      strokeWidth: 1,
      x0: 0.1,
      y0: 0.1,
      x1: 0.3,
      y1: 0.3,
      assetId,
      fileName: `${assetId}.png`,
      previewUrl: `blob:${assetId}`,
      naturalWidth: 20,
      naturalHeight: 20,
    })
    const mapped = makeImage('i1', 'asset-1')
    const missing = makeImage('i2', 'asset-missing')
    const serialized = serializeAnnotations([mapped, missing], new Map([['asset-1', 0]]))
    expect(serialized).toEqual([
      expect.objectContaining({ type: 'image', asset_index: 0 }),
      expect.objectContaining({ type: 'image', asset_index: 1 }),
    ])
  })

  it('creates isolated per-tool default styles', () => {
    const styles = createDefaultToolStyles()
    expect(styles.highlight.color).toBe(COLOR_PRESETS[0].hex)
    expect(styles.highlight.opacity).toBe(45)
    expect(styles.sticky_note.color).toBe(COLOR_PRESETS[1].hex)
    expect(styles.sticky_note.opacity).toBe(100)
    expect(styles.textbox.color).toBe(COLOR_PRESETS[4].hex)
    expect(styles.textbox.fontSize).toBe(14)
    expect(styles.whiteout.color).toBe(COLOR_PRESETS[5].hex)
    expect(styles.whiteout.strokeWidth).toBe(1)
    expect(styles.image.color).toBe(COLOR_PRESETS[5].hex)
    expect(styles.image.opacity).toBe(100)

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

  const makeTextbox = (id: string, page: number): AnnotationItem => ({
    id,
    type: 'textbox',
    page,
    color: '#27272a',
    opacity: 1,
    strokeWidth: 2,
    x0: 0.1,
    y0: 0.2,
    x1: 0.5,
    y1: 0.3,
    text: 'Hello',
    fontSize: 14,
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
      editingTextId: null,
      pageCount: 3,
      annotationsInteractive: true,
      formsInteractive: false,
    })

    expect(initial.get(0)?.formValues).toEqual({ plan: 'A' })
    expect(initial.get(1)?.formValues).toEqual({ plan: 'A' })
    expect(initial.get(2)?.formValues).toEqual({ notes: 'Original' })

    const same = buildEditPageOverlays(initial, {
      annotations: [],
      formFields,
      formValues: { plan: 'A', notes: 'Original' },
      selectedId: null,
      openNoteId: null,
      editingTextId: null,
      pageCount: 3,
      annotationsInteractive: true,
      formsInteractive: false,
    })
    expect(same).toBe(initial)

    const afterRadioChange = buildEditPageOverlays(initial, {
      annotations: [],
      formFields,
      formValues: { plan: 'B', notes: 'Original' },
      selectedId: null,
      openNoteId: null,
      editingTextId: null,
      pageCount: 3,
      annotationsInteractive: true,
      formsInteractive: false,
    })
    expect(afterRadioChange.get(0)).not.toBe(initial.get(0))
    expect(afterRadioChange.get(1)).not.toBe(initial.get(1))
    expect(afterRadioChange.get(0)?.formValues).toEqual({ plan: 'B' })
    expect(afterRadioChange.get(1)?.formValues).toEqual({ plan: 'B' })
    expect(afterRadioChange.get(2)).toBe(initial.get(2))
  })

  it('scopes selection, open-note, and editing ids to owning pages and reuses unchanged arrays', () => {
    const noteA = makeNote('note_a', 0, 'Page 1 note')
    const noteB = makeNote('note_b', 1, 'Page 2 note')
    const annotations: AnnotationItem[] = [noteA, noteB]

    const first = buildEditPageOverlays(EMPTY_PAGE_OVERLAYS, {
      annotations,
      formFields: [],
      formValues: {},
      selectedId: 'note_a',
      openNoteId: 'note_a',
      editingTextId: null,
      pageCount: 3,
      annotationsInteractive: false,
      formsInteractive: false,
    })
    expect(first.get(0)?.selectedId).toBe('note_a')
    expect(first.get(0)?.openNoteId).toBe('note_a')
    expect(first.get(1)?.selectedId).toBeNull()
    expect(first.get(1)?.openNoteId).toBeNull()
    expect(first.get(2)?.selectedId).toBeNull()

    const moved = buildEditPageOverlays(first, {
      annotations,
      formFields: [],
      formValues: {},
      selectedId: 'note_b',
      openNoteId: 'note_b',
      editingTextId: null,
      pageCount: 3,
      annotationsInteractive: false,
      formsInteractive: false,
    })
    expect(moved.get(0)).not.toBe(first.get(0))
    expect(moved.get(0)?.selectedId).toBeNull()
    expect(moved.get(0)?.openNoteId).toBeNull()
    expect(moved.get(0)?.annotations).toBe(first.get(0)?.annotations)
    expect(moved.get(1)).not.toBe(first.get(1))
    expect(moved.get(1)?.selectedId).toBe('note_b')
    expect(moved.get(1)?.openNoteId).toBe('note_b')
    expect(moved.get(1)?.annotations).toBe(first.get(1)?.annotations)
    expect(moved.get(1)?.annotationsInteractive).toBe(false)
    expect(moved.get(2)).toBe(first.get(2))

    const withTextbox = [...annotations, makeTextbox('tb_1', 2)]
    const editing = buildEditPageOverlays(moved, {
      annotations: withTextbox,
      formFields: [],
      formValues: {},
      selectedId: 'tb_1',
      openNoteId: null,
      editingTextId: 'tb_1',
      pageCount: 3,
      annotationsInteractive: true,
      formsInteractive: false,
    })
    expect(editing.get(2)?.editingTextId).toBe('tb_1')
    expect(editing.get(2)?.selectedId).toBe('tb_1')
    expect(editing.get(0)?.editingTextId).toBeNull()
    expect(editing.get(0)?.annotations).toBe(first.get(0)?.annotations)
    expect(editing.get(1)?.annotations).toBe(first.get(1)?.annotations)

    // An editing id that does not belong to a textbox is never exposed to a page.
    const invalidEditing = buildEditPageOverlays(editing, {
      annotations: withTextbox,
      formFields: [],
      formValues: {},
      selectedId: null,
      openNoteId: null,
      editingTextId: 'note_a',
      pageCount: 3,
      annotationsInteractive: true,
      formsInteractive: true,
    })
    expect(invalidEditing.get(0)?.editingTextId).toBeNull()
    expect(invalidEditing.get(1)?.formsInteractive).toBe(true)
    // Changing per-page interactivity flags updates payloads but reuses annotation arrays.
    expect(invalidEditing.get(0)?.annotations).toBe(editing.get(0)?.annotations)
    expect(invalidEditing.get(2)?.annotations).toBe(editing.get(2)?.annotations)
  })

  it('reuses unchanged page payloads synchronously via createEditPageOverlayCache', () => {
    const compute = createEditPageOverlayCache()
    const baseInput = {
      annotations: [
        {
          id: 'r0',
          type: 'rect' as const,
          page: 0,
          color: '#38bdf8',
          opacity: 1,
          strokeWidth: 2,
          x0: 0.1,
          y0: 0.1,
          x1: 0.3,
          y1: 0.2,
        },
        {
          id: 'r1',
          type: 'rect' as const,
          page: 1,
          color: '#38bdf8',
          opacity: 1,
          strokeWidth: 2,
          x0: 0.2,
          y0: 0.2,
          x1: 0.4,
          y1: 0.3,
        },
      ],
      formFields: [],
      formValues: {},
      selectedId: null,
      openNoteId: null,
      editingTextId: null,
      pageCount: 2,
      annotationsInteractive: true,
      formsInteractive: false,
    }

    const first = compute(baseInput)
    const repeat = compute(baseInput)
    expect(repeat).toBe(first)

    const updated = compute({
      ...baseInput,
      selectedId: 'r0',
    })
    expect(updated).not.toBe(first)
    expect(updated.get(0)).not.toBe(first.get(0))
    expect(updated.get(0)?.selectedId).toBe('r0')
    expect(updated.get(1)).toBe(first.get(1))
  })

  it('filters out empty or whitespace-only textboxes in getExportableAnnotations', () => {
    const items: AnnotationItem[] = [
      {
        id: 'tb-empty',
        type: 'textbox',
        page: 0,
        color: '#27272a',
        opacity: 1,
        strokeWidth: 2,
        x0: 0.1,
        y0: 0.1,
        x1: 0.4,
        y1: 0.2,
        text: '   ',
        fontSize: 14,
      },
      {
        id: 'tb-filled',
        type: 'textbox',
        page: 0,
        color: '#27272a',
        opacity: 1,
        strokeWidth: 2,
        x0: 0.1,
        y0: 0.3,
        x1: 0.4,
        y1: 0.4,
        text: 'Approved',
        fontSize: 14,
      },
      {
        id: 'r1',
        type: 'rect',
        page: 0,
        color: '#d46537',
        opacity: 1,
        strokeWidth: 2,
        x0: 0.2,
        y0: 0.2,
        x1: 0.5,
        y1: 0.3,
      },
    ]

    const exportable = getExportableAnnotations(items)
    expect(exportable.map((item) => item.id)).toEqual(['tb-filled', 'r1'])
    expect(serializeAnnotations(items)).toHaveLength(exportable.length)
  })
})
