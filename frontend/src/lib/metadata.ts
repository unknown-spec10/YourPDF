/**
 * Shared PDF metadata catalogs, reserved Info dictionary keys, and validation bounds.
 *
 * Used by both the standalone `/metadata` page and Custom Workflows so labels and
 * client-side validation rules stay in sync.
 */

export type MetadataMode = 'edit' | 'scrub'

export type MetadataStandardFieldKey =
  | 'title'
  | 'author'
  | 'subject'
  | 'keywords'
  | 'creator'
  | 'producer'
  | 'creation_date'
  | 'mod_date'

export const METADATA_MODE_OPTIONS: ReadonlyArray<{ value: MetadataMode; label: string }> = [
  { value: 'edit', label: 'Edit fields' },
  { value: 'scrub', label: 'Scrub all' },
]

export const METADATA_STANDARD_FIELDS: readonly {
  key: MetadataStandardFieldKey
  label: string
}[] = [
  { key: 'title', label: 'Title' },
  { key: 'author', label: 'Author' },
  { key: 'subject', label: 'Subject' },
  { key: 'keywords', label: 'Keywords' },
  { key: 'creator', label: 'Creator' },
  { key: 'producer', label: 'Producer' },
  { key: 'creation_date', label: 'Creation date' },
  { key: 'mod_date', label: 'Modification date' },
]

export const METADATA_STANDARD_FIELD_KEYS: readonly MetadataStandardFieldKey[] =
  METADATA_STANDARD_FIELDS.map((field) => field.key)

export const METADATA_STANDARD_FIELD_LABELS: Record<MetadataStandardFieldKey, string> =
  Object.fromEntries(
    METADATA_STANDARD_FIELDS.map((field) => [field.key, field.label]),
  ) as Record<MetadataStandardFieldKey, string>

export const METADATA_RESERVED_INFO_KEYS: ReadonlySet<string> = new Set([
  'title',
  'author',
  'subject',
  'keywords',
  'creator',
  'producer',
  'creationdate',
  'moddate',
  'trapped',
])

export const INVALID_PDF_NAME_RE = /[\x00-\x20\x7f-\xff()<>[\]{}/%#]/

export const MAX_CUSTOM_METADATA_ENTRIES = 50
export const MAX_CUSTOM_METADATA_KEY_LENGTH = 128
export const MAX_CUSTOM_METADATA_VALUE_LENGTH = 1000
