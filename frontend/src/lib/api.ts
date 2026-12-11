import { loadPdfjs } from '@/lib/pdfjsLoader'

// Same-origin by default: the service serves this export and the API from one container, so an
// empty base URL means "this origin" and no CORS applies. NEXT_PUBLIC_API_URL exists only for a
// split deployment (static export on a CDN, API elsewhere).
export const API_URL: string = process.env.NEXT_PUBLIC_API_URL ?? ''

// Canonical versioned API prefix. Legacy /api/* paths keep serving for backward
// compatibility; new calls should use /api/v1/*.
export const API_PREFIX: string = process.env.NEXT_PUBLIC_API_PREFIX ?? '/api/v1'

/**
 * Normalize a legacy endpoint string to the versioned prefix.
 * '/api/merge' -> '/api/v1/merge'; already-versioned or relative
 * paths pass through unchanged so existing pages need zero edits.
 */
export function resolveApiPath(endpoint: string): string {
  if (endpoint.startsWith(`${API_PREFIX}/`) || endpoint === API_PREFIX) return endpoint
  if (endpoint.startsWith('/api/')) return `${API_PREFIX}${endpoint.slice(4)}`
  return endpoint
}

// Optional shared key for a locked-down deployment. Set NEXT_PUBLIC_API_KEY to match the
// backend API_KEY; unset means the backend has auth disabled.
export const API_KEY: string = process.env.NEXT_PUBLIC_API_KEY ?? ''

/** Headers carrying the API key for raw fetch() call sites. Empty when unset. */
export function apiKeyHeaders(): Record<string, string> {
  return API_KEY ? { 'X-API-Key': API_KEY } : {}
}

export interface DirectDownload {
  blobUrl: string
  fileName: string | null
}

// Only one tool job runs at a time (the backend is a single synchronous
// process), so a module-level controller is enough to make Cancel work from
// the shared progress UI without threading a signal through every page.
let activeController: AbortController | null = null

/**
 * POST a FormData payload to a tool endpoint and resolve the raw Response.
 * Backend contract (synchronous): POST returns file bytes directly with
 * `Content-Disposition: attachment`, or JSON (extract-text without export).
 * Callers branch on the response content-type. Throws on network failure;
 * HTTP error statuses resolve normally so callers can surface `detail`.
 *
 * `signal` lets a caller own its own cancellation. The module-level controller below stays for
 * the shared "Cancel" button, but a component that supersedes its own request must pass a
 * signal — otherwise its cleanup aborts whatever registered last, including another page's job.
 */
export async function submitJob(
  endpoint: string,
  formData: FormData,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  activeController = controller
  try {
    return await fetch(`${API_URL}${resolveApiPath(endpoint)}`, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
      headers: apiKeyHeaders(),
    })
  } finally {
    signal?.removeEventListener('abort', abort)
    if (activeController === controller) activeController = null
  }
}

/**
 * Cancel the in-flight tool job by aborting its fetch.
 *
 * This only stops the browser waiting. The server keeps working until the job finishes and
 * the instance is busy for that long, because processing is synchronous and there is no
 * cross-instance cancellation channel. Keeping the button is still worthwhile (the user gets
 * their UI back immediately), but it is not a server-side cancel.
 */
export async function cancelActiveJob(): Promise<void> {
  activeController?.abort()
  activeController = null
}

/** Extract the filename from a Content-Disposition header, if present. */
export function parseFilenameFromDisposition(header: string | null): string | null {
  const value = header ?? ''
  // RFC 5987 wins over the ASCII fallback regardless of parameter order.
  const encoded = /(?:^|;)\s*filename\*\s*=\s*([^']+)'[^']*'([^;]+)/i.exec(value)
  if (encoded) {
    const raw = encoded[2].trim().replace(/^"|"$/g, '')
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*"?([^";]+)"?/i.exec(value)
  return plain ? plain[1].trim() : null
}

async function readLocalPdfPageCount(
  file: File | Blob,
  signal?: AbortSignal,
): Promise<number | null> {
  if (signal?.aborted) return null
  const { getDocument } = await loadPdfjs()
  if (signal?.aborted) return null
  const data = new Uint8Array(await file.arrayBuffer())
  if (signal?.aborted) return null
  const loadingTask = getDocument({ data })
  // destroy() exactly once across the abort listener and the finally below, and
  // never let a synchronous destroy() throw escape (Promise.resolve(x.destroy())
  // evaluates destroy() before Promise.resolve can catch its rejection).
  let destroyed = false
  const destroyOnce = () => {
    if (destroyed) return
    destroyed = true
    try {
      void Promise.resolve(loadingTask.destroy()).catch(() => {})
    } catch {
      // Best-effort teardown only.
    }
  }
  const onAbort = () => {
    destroyOnce()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const loaded = await loadingTask.promise
    const count = Number(loaded?.numPages)
    return Number.isFinite(count) && count > 0 ? count : null
  } finally {
    signal?.removeEventListener('abort', onAbort)
    destroyOnce()
  }
}

/**
 * Page count of an uploaded PDF, or `null` when it cannot be read.
 *
 * Parses locally with `pdfjs-dist` so valid PDFs never leave the browser before submit.
 * Only when client parsing fails or is unavailable does it fall back once to `/api/v1/pdf-info`
 * with an isolated per-request AbortController (never touching `activeController`).
 * `null` rather than a throw: every caller uses the count only to validate a page range, and
 * "unknown" is a legitimate answer that must not block the UI.
 */
export async function pdfPageCount(
  file: File | Blob,
  signal?: AbortSignal,
): Promise<number | null> {
  if (signal?.aborted) return null
  try {
    const localCount = await readLocalPdfPageCount(file, signal)
    if (localCount !== null) return localCount
  } catch {
    // Fall back to server metadata lookup for encrypted/malformed PDFs or unavailable pdfjs-dist.
  }
  if (signal?.aborted) return null

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) return null
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const formData = new FormData()
  formData.append('file', file, file instanceof File ? file.name : 'document.pdf')
  try {
    const response = await fetch(`${API_URL}${resolveApiPath('/api/pdf-info')}`, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
      headers: apiKeyHeaders(),
    })
    if (!response.ok) return null
    const payload = (await response.json()) as { num_pages?: unknown }
    const count = Number(payload?.num_pages)
    return Number.isFinite(count) && count > 0 ? count : null
  } catch {
    return null
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

type ParamValue = string | number | boolean

function appendParams(formData: FormData, params?: Record<string, ParamValue>): void {
  if (!params) return
  for (const [key, value] of Object.entries(params)) {
    formData.append(key, String(value))
  }
}

/** Single-file variant: one file plus optional scalar params. */
export function buildSingleFileFormData(
  file: File,
  params?: Record<string, ParamValue>,
  fileField = 'file',
): FormData {
  const formData = new FormData()
  formData.append(fileField, file)
  appendParams(formData, params)
  return formData
}

/** Multi-file variant: many files under one field plus optional scalar params. */
export function buildMultiFileFormData(
  files: File[],
  params?: Record<string, ParamValue>,
  fileField = 'files',
): FormData {
  const formData = new FormData()
  for (const file of files) {
    formData.append(fileField, file)
  }
  appendParams(formData, params)
  return formData
}
