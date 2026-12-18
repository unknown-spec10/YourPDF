/**
 * Service limits, mirrored from `backend/app/config.py`.
 *
 * They are duplicated here on purpose: the browser has to refuse an oversize upload *before*
 * sending it, because the hosting layer rejects a request above 32 MiB before the app runs — so
 * the server-side 413 never gets a chance to explain itself. `backend` stays the source of truth;
 * if you change a default there, change it here too.
 */
export const MAX_TOTAL_UPLOAD_MB = 30
export const MAX_TOTAL_UPLOAD_BYTES = MAX_TOTAL_UPLOAD_MB * 1024 * 1024
export const MAX_RENDER_PAGES = 100
export const MAX_SOURCE_PAGES = 300

// Batch mode sends one request per file, so the aggregate request cap does not apply. These
// mirror the per-file server check instead.
export const MAX_FILE_SIZE_MB = 30
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024
export const MAX_BATCH_FILES = 20
/**
 * Client-side ZIP unpacking guard: skip in-browser decompression when the compressed blob
 * OR the total uncompressed size exceeds 50 MB (solid-color PNGs compress tiny but expand
 * to hundreds of MB, so the compressed size alone is not a bound).
 */
export const MAX_CLIENT_UNZIP_BYTES = 50 * 1024 * 1024
/** Mirrors backend/app/limits.py: image width/height bounds on input and output. */
export const MAX_IMAGE_DIMENSION = 8000
/** Mirrors the resize route's percentage bound (routers/image.py: maximum=1000). */
export const MAX_RESIZE_PERCENTAGE = 1000

/** Target-size compression range, mirrored from backend/app/limits.py. */
export const TARGET_KB_MIN = 10
export const TARGET_KB_MAX = 20480
/** Maximum number of custom split ranges per request, mirrored from backend/app/limits.py. */
export const MAX_SPLIT_RANGES = 200
/** Merge plan budgets, mirrored from backend/app/limits.py (MAX_MERGE_PLAN_*). */
export const MAX_MERGE_PLAN_BLOCKS = 200
export const MAX_MERGE_PLAN_PAGES = 3000
/** Heavy tools (Compress, OCR, PDF→Markdown, LibreOffice, WeasyPrint) keep two workers. */
export const BATCH_CONCURRENCY = 2
/** Light in-process tools (Rotate/Protect/Watermark/Image) are cheap enough for three. */
export const LIGHT_BATCH_CONCURRENCY = 3


export function totalBytes(files: Array<{ size: number }>): number {
  return files.reduce((sum, file) => sum + file.size, 0)
}

/** True when the files together exceed the per-request budget (not per file). */
export function exceedsUploadBudget(files: Array<{ size: number }>): boolean {
  return totalBytes(files) > MAX_TOTAL_UPLOAD_BYTES
}

export const UPLOAD_LIMIT_MESSAGE =
  `These files are over the ${MAX_TOTAL_UPLOAD_MB} MB limit for one request. ` +
  'Remove a file or split the work into smaller batches.'

/**
 * Editor-text cap for markdown-to-pdf / html-to-pdf. Mirrors `WEB_CONTENT_MAX_MB` in
 * `backend/app/limits.py`; both sides quote it in copy, so it must not be a literal.
 */
export const MAX_CONTENT_MB = 5
export const MAX_CONTENT_BYTES = MAX_CONTENT_MB * 1024 * 1024

/**
 * Split an incoming batch into "fits the remaining budget" and "does not".
 *
 * The per-file cap in DropZone cannot see the other files, so a multi-file tool could assemble
 * 3×12 MB and only find out from the server — after uploading all of it. This is the check that
 * turns that into an immediate, explainable refusal.
 */
export function fitToBudget<T extends { size: number }>(
  existing: T[],
  incoming: T[],
): { accepted: T[]; skipped: T[] } {
  const accepted: T[] = []
  const skipped: T[] = []
  let running = totalBytes(existing)

  for (const candidate of incoming) {
    if (running + candidate.size > MAX_TOTAL_UPLOAD_BYTES) {
      skipped.push(candidate)
      continue
    }
    running += candidate.size
    accepted.push(candidate)
  }
  return { accepted, skipped }
}
