/**
 * Utilities for converting between PDF `D:` timestamps (ISO 32000-1 §7.9.4),
 * ISO 8601 strings, native `<input type="datetime-local">` values, and
 * human-readable display strings.
 */

const PDF_DATE_RE =
  /^D:(\d{4})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2}))?)?)?)?)?(?:(Z)|([+-])(\d{2})(?:'?(\d{2})'?)?)?$/i

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/i

const LOCAL_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function pad4(n: number): string {
  return String(n).padStart(4, '0')
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (month < 1 || month > 12) return false
  if (day < 1 || day > 31) return false
  if (hour < 0 || hour > 23) return false
  if (minute < 0 || minute > 59) return false
  if (second < 0 || second > 59) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

function buildDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  zFlag: string | undefined,
  tzSign: string | undefined,
  tzHourStr: string | undefined,
  tzMinStr: string | undefined,
): Date | null {
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    return null
  }

  if (zFlag) {
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  }

  if (tzSign && tzHourStr) {
    const tzHour = Number(tzHourStr)
    const tzMin = Number(tzMinStr ?? '0')
    if (tzHour > 23 || tzMin > 59) return null
    const offsetMinutes = (tzHour * 60 + tzMin) * (tzSign === '+' ? 1 : -1)
    return new Date(
      Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000,
    )
  }

  // Omitted timezone: PDF spec defines this as local time.
  return new Date(year, month - 1, day, hour, minute, second)
}

/**
 * Parse a PDF `D:YYYYMMDDHHmmSS...` or ISO 8601 date string into a `Date`.
 * Returns `null` for empty or unparseable strings.
 */
export function parsePdfDateToDate(raw: string): Date | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const pdfMatch = PDF_DATE_RE.exec(trimmed)
  if (pdfMatch) {
    return buildDate(
      Number(pdfMatch[1]),
      Number(pdfMatch[2] ?? '1'),
      Number(pdfMatch[3] ?? '1'),
      Number(pdfMatch[4] ?? '0'),
      Number(pdfMatch[5] ?? '0'),
      Number(pdfMatch[6] ?? '0'),
      pdfMatch[7],
      pdfMatch[8],
      pdfMatch[9],
      pdfMatch[10],
    )
  }

  const isoMatch = ISO_DATE_RE.exec(trimmed)
  if (isoMatch) {
    return buildDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
      Number(isoMatch[4] ?? '0'),
      Number(isoMatch[5] ?? '0'),
      Number(isoMatch[6] ?? '0'),
      isoMatch[7],
      isoMatch[8],
      isoMatch[9],
      isoMatch[10],
    )
  }

  return null
}

/**
 * Convert a PDF `D:` or ISO 8601 timestamp into a local `YYYY-MM-DDTHH:mm`
 * string suitable for `<input type="datetime-local">`.
 */
export function pdfDateToLocalInput(raw: string): string {
  const dt = parsePdfDateToDate(raw)
  if (!dt) return ''
  return `${pad4(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
}

/**
 * Convert a `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm[:ss]`)
 * into a UTC PDF date string (`D:YYYYMMDDHHmmSSZ`).
 */
export function localInputToPdfDate(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''

  const match = LOCAL_INPUT_RE.exec(trimmed)
  if (!match) return ''

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? '0')
  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    return ''
  }

  const dt = new Date(year, month - 1, day, hour, minute, second)
  return `D:${pad4(dt.getUTCFullYear())}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`
}

/**
 * Format a PDF `D:` or ISO 8601 date string into a readable local date-time
 * label for diffs and summaries. Falls back to the raw string if unparseable.
 */
export function formatPdfDateForDisplay(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const dt = parsePdfDateToDate(trimmed)
  if (!dt) return raw
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(dt)
}

/**
 * Returns true when a file carries a non-empty legacy date string that cannot
 * be represented in a native `<input type="datetime-local">` control.
 */
export function isUnparseablePdfDate(raw: string): boolean {
  return raw.trim().length > 0 && parsePdfDateToDate(raw) === null
}
