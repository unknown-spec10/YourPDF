import { MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'

/**
 * Turning a failed `Response` into the one sentence a user reads.
 *
 * Three copies of this lived in `useFileJob`, `useBatchJob` and `compare/page.tsx`, so new
 * status wording reached one or two of the three call sites and the compare page — the one
 * users see on a timeout — was the copy that drifted.
 */

/**
 * Flatten FastAPI's `detail` into a string.
 *
 * FastAPI sends `detail` as a string for application errors and as an **array** of objects for
 * 422 validation failures. Assigning that array straight into string state made React throw
 * "objects are not valid as a React child" on 22 pages, so every shape is flattened here.
 */
export function detailToMessage(detail: unknown): string | null {
  if (typeof detail === 'string') return detail.trim() || null

  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => {
        if (typeof item === 'string') return item
        const entry = item as { msg?: string; loc?: unknown[] } | null
        if (!entry?.msg) return null
        const field = Array.isArray(entry.loc) ? entry.loc[entry.loc.length - 1] : null
        return field ? `${String(field)}: ${entry.msg}` : entry.msg
      })
      .filter(Boolean)
    return messages.length ? messages.join('; ') : null
  }

  if (detail && typeof detail === 'object') {
    const nested = (detail as { detail?: unknown }).detail
    return nested ? detailToMessage(nested) : null
  }

  return null
}

/** Turn a status code into something a user can act on, when the server didn't say. */
export function messageForStatus(status: number, serverDetail: string | null): string {
  if (serverDetail) return serverDetail
  if (status === 413) {
    return `That upload is over the ${MAX_TOTAL_UPLOAD_MB} MB limit for one request. Remove a file or split the work.`
  }
  if (status === 422) return 'Some required options are missing. Check the fields and try again.'
  if (status === 400) return 'That request could not be processed. Check the options and try again.'
  if (status === 429) return 'Too many requests right now. Wait a moment and try again.'
  if (status >= 500) return 'The server could not finish this job. Please try again in a moment.'
  return `Request failed (${status}).`
}

export interface JobError {
  message: string
  code: string | null
  field?: string | null
}

/** Extract the backend's structured machine-readable error code (e.g. `ENCRYPTED_PDF`). */
export function errorCodeFrom(body: unknown): string | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const code = (body as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) return code.trim()
  }
  return null
}

/** Extract the backend's optional failing field attribution (e.g. `file_a` or `file_b`). */
export function errorFieldFrom(body: unknown): string | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const field = (body as { field?: unknown }).field
    if (typeof field === 'string' && field.trim()) return field.trim()
  }
  return null
}

/** Read a failed response's body once and return user-facing message, structured code, and optional field. */
export async function parseJobError(response: Response): Promise<JobError> {
  let detail: string | null = null
  let code: string | null = null
  let field: string | null = null
  try {
    const body = await response.json()
    detail = detailToMessage(body)
    code = errorCodeFrom(body)
    field = errorFieldFrom(body)
  } catch {
    // Non-JSON error body (an HTML 502 from a proxy, for instance): the status-based text is
    // the best available answer.
  }
  const parsed: JobError = {
    message: messageForStatus(response.status, detail),
    code,
  }
  if (field) {
    parsed.field = field
  }
  return parsed
}

/** Plain recovery copy shown when a network/transport exception prevents reaching the server. */
export const NETWORK_ERROR_MESSAGE =
  'Could not reach the server. Check your connection and try again.'

/**
 * Map unexpected client/network exceptions (such as fetch `TypeError: Failed to fetch` or
 * Safari's `Load failed`) to plain recovery copy without exposing raw browser error text.
 */
export function networkErrorMessage(): string {
  return NETWORK_ERROR_MESSAGE
}

/** Read a failed response's body once and return the message to show. */
export async function errorMessageFor(response: Response): Promise<string> {
  return (await parseJobError(response)).message
}
