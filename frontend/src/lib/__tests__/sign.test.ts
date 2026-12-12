import { beforeEach, describe, expect, it } from 'vitest'
import {
  LIBRARY_STORAGE_KEY,
  MAX_SAVED_ASSETS,
  SignField,
  buildSignFormData,
  loadSavedLibrary,
  repeatFieldOnPages,
  saveSavedLibrary,
} from '../sign'

const SAMPLE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('sign library helpers', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('caps saved library to 10 items', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `a_${i}`,
      kind: i % 2 === 0 ? ('signature' as const) : ('initials' as const),
      label: `Item ${i}`,
      dataUrl: SAMPLE_PNG,
      aspect: 2.5,
      color: '#1E3A8A' as const,
    }))
    saveSavedLibrary(items)
    const loaded = loadSavedLibrary()
    expect(loaded).toHaveLength(MAX_SAVED_ASSETS)
    expect(loaded[0].label).toBe('Item 0')
    expect(localStorage.getItem(LIBRARY_STORAGE_KEY)).toBeTruthy()
  })

  it('rejects reversed page ranges like 5-2 in repeatFieldOnPages', () => {
    const field: SignField = {
      id: 'f1',
      type: 'initials',
      page: 1,
      cx: 80,
      cy: 85,
      width: 12,
      fontSize: 12,
      rotation: 0,
      color: '#1E3A8A',
      dataUrl: SAMPLE_PNG,
      aspect: 2,
    }
    const res = repeatFieldOnPages([field], field, '5-2', 5)
    expect(res.added).toBe(0)
    expect(res.error).toMatch(/start page exceeds end page/i)
    expect(res.fields).toHaveLength(1)
  })

  it('creates independent unlinked copies on valid repeat ranges', () => {
    const field: SignField = {
      id: 'f1',
      type: 'initials',
      page: 1,
      cx: 80,
      cy: 85,
      width: 12,
      fontSize: 12,
      rotation: 0,
      color: '#1E3A8A',
      dataUrl: SAMPLE_PNG,
      aspect: 2,
    }
    const res = repeatFieldOnPages([field], field, '1-4', 4)
    expect(res.error).toBeNull()
    expect(res.added).toBe(3)
    expect(res.fields).toHaveLength(4)
    expect(res.fields.map((f) => f.page)).toEqual([1, 2, 3, 4])
    // Mutating copy on page 4 does not shift pages 1-3
    res.fields[3].cx = 25
    expect(res.fields[0].cx).toBe(80)
    expect(res.fields[1].cx).toBe(80)
    expect(res.fields[2].cx).toBe(80)
  })

  it('deduplicates image assets in buildSignFormData', () => {
    const file = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })
    const fields: SignField[] = [
      {
        id: 's1',
        type: 'signature',
        page: 1,
        cx: 30,
        cy: 75,
        width: 24,
        fontSize: 12,
        rotation: 0,
        color: '#1E3A8A',
        dataUrl: SAMPLE_PNG,
        aspect: 3,
      },
      {
        id: 's2',
        type: 'signature',
        page: 2,
        cx: 40,
        cy: 80,
        width: 24,
        fontSize: 12,
        rotation: 0,
        color: '#1E3A8A',
        dataUrl: SAMPLE_PNG,
        aspect: 3,
      },
      {
        id: 'd1',
        type: 'date',
        page: 2,
        cx: 75,
        cy: 80,
        width: 20,
        fontSize: 12,
        rotation: 0,
        color: '#B91C1C',
        text: 'Dec 11, 2026',
      },
    ]

    const fd = buildSignFormData(file, fields)
    const assets = fd.getAll('assets')
    expect(assets).toHaveLength(1)
    const placements = JSON.parse(String(fd.get('placements')))
    expect(placements).toHaveLength(3)
    expect(placements[0].asset_index).toBe(0)
    expect(placements[1].asset_index).toBe(0)
    expect(placements[2].type).toBe('date')
    expect(placements[2].color).toBe('#B91C1C')
  })
})
