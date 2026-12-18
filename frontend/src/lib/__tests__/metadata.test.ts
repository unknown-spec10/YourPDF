import { describe, expect, it } from 'vitest'
import {
  INVALID_PDF_NAME_RE,
  MAX_CUSTOM_METADATA_ENTRIES,
  MAX_CUSTOM_METADATA_KEY_LENGTH,
  MAX_CUSTOM_METADATA_VALUE_LENGTH,
  METADATA_MODE_OPTIONS,
  METADATA_RESERVED_INFO_KEYS,
  METADATA_STANDARD_FIELD_KEYS,
  METADATA_STANDARD_FIELD_LABELS,
  METADATA_STANDARD_FIELDS,
} from '@/lib/metadata'

describe('metadata domain module', () => {
  it('exposes canonical mode options and standard field catalogs', () => {
    expect(METADATA_MODE_OPTIONS).toEqual([
      { value: 'edit', label: 'Edit fields' },
      { value: 'scrub', label: 'Scrub all' },
    ])

    expect(METADATA_STANDARD_FIELDS).toHaveLength(8)
    expect(METADATA_STANDARD_FIELD_KEYS).toEqual([
      'title',
      'author',
      'subject',
      'keywords',
      'creator',
      'producer',
      'creation_date',
      'mod_date',
    ])
    expect(METADATA_STANDARD_FIELD_LABELS.mod_date).toBe('Modification date')
    expect(METADATA_STANDARD_FIELDS.find((f) => f.key === 'mod_date')?.label).toBe(
      'Modification date',
    )
  })

  it('defines reserved PDF Info dictionary keys and invalid PDF name pattern', () => {
    for (const key of [
      'title',
      'author',
      'subject',
      'keywords',
      'creator',
      'producer',
      'creationdate',
      'moddate',
      'trapped',
    ]) {
      expect(METADATA_RESERVED_INFO_KEYS.has(key)).toBe(true)
    }
    expect(METADATA_RESERVED_INFO_KEYS.has('custom_tag')).toBe(false)

    expect(INVALID_PDF_NAME_RE.test('Valid_Key-1.0')).toBe(false)
    expect(INVALID_PDF_NAME_RE.test('has space')).toBe(true)
    expect(INVALID_PDF_NAME_RE.test('bad/slash')).toBe(true)
    expect(INVALID_PDF_NAME_RE.test('bad#hash')).toBe(true)
  })

  it('exports custom metadata validation bounds', () => {
    expect(MAX_CUSTOM_METADATA_ENTRIES).toBe(50)
    expect(MAX_CUSTOM_METADATA_KEY_LENGTH).toBe(128)
    expect(MAX_CUSTOM_METADATA_VALUE_LENGTH).toBe(1000)
  })
})
