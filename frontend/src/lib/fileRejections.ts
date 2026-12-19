import type { RejectedFile } from '@/components/DropZone'
import { MAX_FILE_SIZE_MB } from '@/lib/limits'

export type AcceptMap = Record<string, readonly string[]>

const DEFAULT_PDF_ACCEPT: AcceptMap = { 'application/pdf': ['.pdf'] }

export function formatAcceptedExtensions(accept?: AcceptMap): string {
  const values = Object.values(accept ?? DEFAULT_PDF_ACCEPT).flat()
  const extensions = values.filter((value) => value.startsWith('.'))
  return (extensions.length ? extensions : values).join(', ').toUpperCase()
}

export interface FormatFileRejectionOptions {
  accept?: AcceptMap
  maxSizeMb?: number
}

/**
 * Formats one or more rejected uploads into a single user-facing notice so
 * `ToolShell` and Custom Workflows stay consistent across single and batch drops.
 */
export function formatFileRejectionNotice(
  rejections: readonly RejectedFile[],
  options: FormatFileRejectionOptions = {},
): string | null {
  if (rejections.length === 0) return null

  const maxSizeMb = options.maxSizeMb ?? MAX_FILE_SIZE_MB
  const acceptedExtensions = formatAcceptedExtensions(options.accept)
  const tooLarge = rejections.filter((item) => item.reason === 'too-large')
  const invalidType = rejections.filter((item) => item.reason === 'invalid-type')
  const other = rejections.filter((item) => item.reason === 'other')
  const parts: string[] = []

  if (tooLarge.length > 0) {
    const name = tooLarge[0].file.name
    parts.push(
      `${tooLarge.length} file${tooLarge.length === 1 ? '' : 's'} not added${
        tooLarge.length === 1 ? ` (${name})` : ''
      } — ${tooLarge.length === 1 ? 'it exceeds' : 'they exceed'} the ${maxSizeMb} MB limit.`,
    )
  }
  if (invalidType.length > 0) {
    const name = invalidType[0].file.name
    parts.push(
      `${invalidType.length} file${invalidType.length === 1 ? '' : 's'} not added${
        invalidType.length === 1 ? ` (${name})` : ''
      } — only ${acceptedExtensions} files are supported.`,
    )
  }
  if (other.length > 0) {
    const name = other[0].file.name
    parts.push(
      `${other.length} file${other.length === 1 ? '' : 's'} not added${
        other.length === 1 ? ` (${name})` : ''
      } — ${other.length === 1 ? 'it' : 'they'} could not be uploaded.`,
    )
  }

  return parts.length > 0 ? parts.join(' ') : null
}
