import { getCachedPdfMetadata, setCachedPdfMetadata } from '@/components/pdf/usePdfDocument'
import { loadPdfjs } from '@/lib/pdfjs'

// Same-origin by default: the service serves this export and the API from one container, so an
// empty base URL means "this origin" and no CORS applies. NEXT_PUBLIC_API_URL exists only for a
// split deployment (static export on a CDN, API elsewhere).
export const API_URL: string = process.env.NEXT_PUBLIC_API_URL ?? ''

// Optional shared key for a locked-down deployment. Set NEXT_PUBLIC_API_KEY to match the
// backend API_KEY; unset means the backend has auth disabled.
const API_KEY: string = process.env.NEXT_PUBLIC_API_KEY ?? ''

/** Headers carrying the API key for raw fetch() call sites. Empty when unset. */
export function apiKeyHeaders(): Record<string, string> {
  return API_KEY ? { 'X-API-Key': API_KEY } : {}
}

const BUSY_MAX_ATTEMPTS = 3
const BUSY_MAX_DELAY_MS = 10_000

function busyRetryDelayMs(response: Response): number | null {
  if (response.status !== 503) return null
  // `Headers.get` answers null when the header is absent, and `Number(null)` is 0 — a fresh
  // instance behind a proxy may answer 503 without it, so keep the documented 1 s fallback.
  const header = response.headers.get('retry-after')
  const seconds = header === null ? Number.NaN : Number(header)
  const baseMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000
  const capped = Math.min(baseMs, BUSY_MAX_DELAY_MS)
  return capped + (capped > 0 ? Math.random() * 250 : 0)
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Retry a job submission the API gate turned away before admission.
 *
 * The backend gate answers 503 + Retry-After only when a request was never admitted (its
 * multipart body was not read and no work started), so re-sending cannot double-run a job.
 * Any other status — including a 503 raised later by something else — resolves as-is.
 * `attempt` must build a fresh request body per call; the wait honours the caller's abort.
 */
export async function withBusyRetry<T extends Response>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let response = await attempt()
  for (let tries = 1; tries < BUSY_MAX_ATTEMPTS; tries++) {
    const delay = busyRetryDelayMs(response)
    if (delay === null || signal?.aborted) break
    void response.body?.cancel().catch(() => {})
    await sleepAbortable(delay, signal)
    response = await attempt()
  }
  return response
}

function cloneFormData(formData: FormData): FormData {
  const clone = new FormData()
  for (const [key, value] of formData.entries()) clone.append(key, value)
  return clone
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
    return await withBusyRetry(
      () =>
        fetch(`${API_URL}${endpoint}`, {
          method: 'POST',
          body: cloneFormData(formData),
          signal: controller.signal,
          headers: apiKeyHeaders(),
        }),
      controller.signal,
    )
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
 * Server-only fallback page count lookup via `/api/v1/pdf-info`.
 *
 * Uses an isolated per-request AbortController (never touching `activeController`) and returns
 * `null` rather than throwing so callers can treat "unknown" as a non-blocking answer.
 */
export async function fetchServerPdfPageCount(
  file: File | Blob,
  signal?: AbortSignal,
): Promise<number | null> {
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
    const response = await fetch(`${API_URL}/api/v1/pdf-info`, {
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
  const cached = getCachedPdfMetadata(file)
  if (cached) {
    if (cached.isEncrypted) return null
    if (cached.pageCount !== null) return cached.pageCount
  }
  try {
    const localCount = await readLocalPdfPageCount(file, signal)
    if (localCount !== null) {
      if (!signal?.aborted) {
        setCachedPdfMetadata(file, { pageCount: localCount, isEncrypted: false })
      }
      return localCount
    }
  } catch (reason) {
    const err = reason as { name?: string } | undefined
    if (!signal?.aborted && err?.name === 'PasswordException') {
      setCachedPdfMetadata(file, { pageCount: null, isEncrypted: true })
      return null
    }
    // Fall back to server metadata lookup for malformed PDFs or unavailable pdfjs-dist.
  }
  if (signal?.aborted) return null
  return fetchServerPdfPageCount(file, signal)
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
