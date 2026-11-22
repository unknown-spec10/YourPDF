/** OCR language options shared by the OCR page and workflow builder. */
export const OCR_LANGUAGE_OPTIONS = [
  ['eng', 'English'],
  ['eng+hin', 'English + Hindi'],
  ['eng+ben', 'English + Bengali'],
  ['hin', 'Hindi'],
  ['ben', 'Bengali'],
] as const

export const OCR_LANGUAGE_LABELS: Record<string, string> = Object.fromEntries(
  OCR_LANGUAGE_OPTIONS,
)
