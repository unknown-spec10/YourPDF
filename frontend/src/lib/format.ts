/** Shared number formatting for the tool pages. */

/** "12.4 MB" from a byte count, with sensible units. */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 Bytes'
  const units = ['Bytes', 'KB', 'MB', 'GB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${parseFloat((bytes / Math.pow(1024, index)).toFixed(2))} ${units[index]}`
}

/** "1 page" / "3 pages" — for counts that can legitimately be one. */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/** "1 page" / "12 pages". */
export function formatPages(count: number): string {
  return pluralize(count, 'page')
}
