/**
 * Page-range grammar: `all`, `1,3,5`, closed ranges `1-3`, open-ended `3-` / `-3`.
 *
 * Mirrors the backend parser (`_parse_merge_pages_spec` and friends). Merge carried two
 * hand-written copies of this grammar — one to count pages, one to expand them — which is how
 * a tolerance change lands in one and not the other.
 *
 * One parse produces both answers, so the count and the expansion cannot disagree.
 */

export interface ParsedPageSpec {
  /** Pages in the order the user wrote them, duplicates included. */
  pages: number[]
  /** Empty spec or no usable parts. */
  valid: boolean
  error: string | null
}

const EMPTY: ParsedPageSpec = { pages: [], valid: false, error: null }

// Number()/parseInt() accept Unicode digits, a leading '+' and underscores. The backend
// parser accepts plain ASCII digits only; keep the UI preview in lockstep with it.
const ASCII_NUMBER = /^[0-9]+$/
function asciiNumber(text: string): number {
  return ASCII_NUMBER.test(text) ? Number(text) : Number.NaN
}

/**
 * Parse a page spec against a known page count.
 *
 * `total === undefined` means the count is still loading; the caller should treat that as
 * "unknown", not "invalid".
 */
export function parsePageSpec(spec: string, total: number | undefined): ParsedPageSpec {
  if (total === undefined) {
    return { pages: [], valid: false, error: 'Loading page count…' }
  }

  const trimmed = spec.trim()
  if (!trimmed) {
    return { pages: [], valid: false, error: 'Pages must not be empty.' }
  }
  if (trimmed.toLowerCase() === 'all') {
    return {
      pages: Array.from({ length: total }, (_, index) => index + 1),
      valid: true,
      error: null,
    }
  }

  const pages: number[] = []
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim()
    if (!part) continue

    if (part.includes('-')) {
      if (part.split('-').length !== 2) {
        return fail(`Could not parse range '${part}'. Use 1-3, 5, 3- or all.`)
      }
      const dash = part.indexOf('-')
      const startText = part.slice(0, dash).trim()
      const endText = part.slice(dash + 1).trim()
      if (!startText && !endText) {
        return fail(`Could not parse range '${part}'. Use 1-3, 5, 3- or all.`)
      }

      const start = startText === '' ? 1 : asciiNumber(startText)
      const end = endText === '' ? total : asciiNumber(endText)
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        return fail(`Could not parse range '${part}'. Use numbers like 1-3.`)
      }
      if (start < 1 || end < 1) {
        return fail(`Page numbers in '${part}' must be >= 1.`)
      }
      if (start > end) {
        return fail(`Start page exceeds end page in '${part}'.`)
      }
      if (start > total || end > total) {
        return fail(`Range '${part}' is out of range (file has ${total} pages).`)
      }
      for (let page = start; page <= end; page += 1) pages.push(page)
      continue
    }

    const page = asciiNumber(part)
    if (!Number.isInteger(page)) {
      return fail(`Could not parse '${part}'. Use numbers like 1-3, 5.`)
    }
    if (page < 1) {
      return fail(`Page numbers must be >= 1 (got '${part}').`)
    }
    if (page > total) {
      return fail(`Page ${page} is out of range (file has ${total} pages).`)
    }
    pages.push(page)
  }

  if (pages.length === 0) return fail('No pages selected.')
  return { pages, valid: true, error: null }
}

function fail(error: string): ParsedPageSpec {
  return { ...EMPTY, error }
}
