/**
 * Page-range grammar: `all`, `1,3,5`, closed ranges `1-3`, open-ended `3-` / `-3`.
 *
 * Mirrors the backend parser (`_parse_merge_pages_spec` and friends). Merge carried two
 * hand-written copies of this grammar — one to count pages, one to expand them — which is how
 * a tolerance change lands in one and not the other.
 *
 * One parse produces both answers, so the count and the expansion cannot disagree.
 *
 * The backend has two grammars, not one: `parse_page_selection` (split's pages tab, organize)
 * rejects an open *start* (`-3`), while `_parse_merge_pages_spec` and `_parse_watermark_pages`
 * accept it. `allowOpenStart` follows the caller's endpoint, so the preview and the request
 * agree; it defaults to the stricter parser.
 */

export interface PageSpecOptions {
  /** Accept `-3` as "from page 1": only the endpoints that do (`parse_page_selection` does not). */
  allowOpenStart?: boolean
  /** Allow descending ranges like `10-1` (expanded in reverse order). Defaults to `false`. */
  allowDescending?: boolean
}

export interface ParsedPageSpec {
  /** Pages in the order the user wrote them, duplicates included. */
  pages: number[]
  /**
   * Number of explicitly counted pages. Equals `pages.length` when `total` is known;
   * when `total === null` (syntax-only), counts explicit single-page and closed-range tokens
   * (leaving `all` and open-ended ranges like `10-` uncounted).
   */
  count: number
  /** Empty spec or no usable parts. */
  valid: boolean
  error: string | null
}

const EMPTY: ParsedPageSpec = { pages: [], count: 0, valid: false, error: null }

// Number()/parseInt() accept Unicode digits, a leading '+' and underscores. The backend
// parser accepts plain ASCII digits only; keep the UI preview in lockstep with it.
const ASCII_NUMBER = /^[0-9]+$/
function asciiNumber(text: string): number {
  return ASCII_NUMBER.test(text) ? Number(text) : Number.NaN
}

/**
 * Parse a page spec against a known page count, or validate syntax only when `total === null`.
 *
 * - `total === undefined` means the count is still loading; the caller should treat that as
 *   "unknown", not "invalid".
 * - `total === null` means the document has no client-side page count (e.g. DOCX/PPTX or
 *   multi-file batch mode); syntax is validated without upper-bound checks or array expansion,
 *   while `count` still sums explicit single-page and closed-range tokens.
 */
export function parsePageSpec(
  spec: string,
  total: number | null | undefined,
  options?: PageSpecOptions,
): ParsedPageSpec {
  const allowDescending = options?.allowDescending ?? false
  if (total === undefined) {
    return { pages: [], count: 0, valid: false, error: 'Loading page count…' }
  }

  const syntaxOnly = total === null
  const trimmed = spec.trim()
  if (!trimmed) {
    return { pages: [], count: 0, valid: false, error: 'Pages must not be empty.' }
  }
  if (trimmed.toLowerCase() === 'all') {
    return {
      pages: syntaxOnly ? [] : Array.from({ length: total }, (_, index) => index + 1),
      count: syntaxOnly ? 0 : total,
      valid: true,
      error: null,
    }
  }

  const pages: number[] = []
  let count = 0
  let hasPart = false
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim()
    if (!part) continue

    // Same split as the backend's `is_range`: a leading `-` is an open start only where the
    // endpoint's parser allows one, otherwise it is a (rejected) page number.
    if (part.includes('-') && (options?.allowOpenStart || !part.startsWith('-'))) {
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
      if (syntaxOnly && endText === '') {
        if (!Number.isInteger(start)) {
          return fail(`Could not parse range '${part}'. Use numbers like 1-3.`)
        }
        if (start < 1) {
          return fail(`Page numbers in '${part}' must be >= 1.`)
        }
        hasPart = true
        continue
      }

      const end = endText === '' ? (total as number) : asciiNumber(endText)
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        return fail(`Could not parse range '${part}'. Use numbers like 1-3.`)
      }
      if (start < 1 || end < 1) {
        return fail(`Page numbers in '${part}' must be >= 1.`)
      }
      if (start > end && !allowDescending) {
        return fail(`Start page exceeds end page in '${part}'.`)
      }
      if (syntaxOnly) {
        count += Math.abs(end - start) + 1
      } else {
        if (start > total || end > total) {
          return fail(`Range '${part}' is out of range (file has ${total} pages).`)
        }
        if (start <= end) {
          for (let page = start; page <= end; page += 1) pages.push(page)
        } else {
          for (let page = start; page >= end; page -= 1) pages.push(page)
        }
      }
      hasPart = true
      continue
    }

    const page = asciiNumber(part)
    if (!Number.isInteger(page)) {
      return fail(`Could not parse '${part}'. Use numbers like 1-3, 5.`)
    }
    if (page < 1) {
      return fail(`Page numbers must be >= 1 (got '${part}').`)
    }
    if (syntaxOnly) {
      count += 1
    } else {
      if (page > total) {
        return fail(`Page ${page} is out of range (file has ${total} pages).`)
      }
      pages.push(page)
    }
    hasPart = true
  }

  if (!hasPart) return fail('No pages selected.')
  return { pages, count: syntaxOnly ? count : pages.length, valid: true, error: null }
}

function fail(error: string): ParsedPageSpec {
  return { ...EMPTY, error }
}
