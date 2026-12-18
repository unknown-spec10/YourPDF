import { stashFile, stashFiles } from '@/lib/handoff'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_TOTAL_UPLOAD_BYTES } from '@/lib/limits'
import { AGGREGATE_TOOL_HREFS } from '@/lib/toolRoutes'

/** Wrap a finished job Blob as a File suitable for Web Share or IndexedDB handoff. */
export function blobToFile(
  blob: Blob | null | undefined,
  fileName: string | null | undefined,
  fallbackName = 'yourpdf-result.pdf',
): File | null {
  if (!blob) return null
  return new File([blob], fileName ?? fallbackName, {
    type: blob.type || 'application/pdf',
  })
}

/**
 * Stash a finished PDF result for `target` in IndexedDB and navigate there so the destination
 * tool opens with the file already loaded. Returns false without stashing or navigating
 * when there is no blob or the result exceeds the per-file upload limit every destination
 * tool enforces — stashing it anyway would strand the user on a tool that rejects the file.
 */
export async function handoffResultFile(
  target: string,
  blob: Blob | null | undefined,
  fileName: string | null | undefined,
  navigate: (href: string) => void,
  fallbackName = 'yourpdf-result.pdf',
): Promise<boolean> {
  const file = blobToFile(blob, fileName, fallbackName)
  if (!file) return false
  if (file.size > MAX_FILE_SIZE_BYTES) return false
  await stashFile(target, file)
  navigate(target)
  return true
}

/**
 * Stash multiple finished files for `target` in IndexedDB and navigate there so the destination
 * tool opens in batch or multi-file mode with all files loaded. Returns false without stashing or
 * navigating when the list is empty, exceeds `MAX_BATCH_FILES`, any file exceeds
 * `MAX_FILE_SIZE_BYTES`, or the set exceeds the aggregate 30 MB cap for aggregate targets
 * (merge/sign/compare/…), which would otherwise silently truncate the handoff.
 */
export async function handoffResultFiles(
  target: string,
  files: File[],
  navigate: (href: string) => void,
): Promise<boolean> {
  if (files.length === 0 || files.length > MAX_BATCH_FILES) return false
  if (files.some((file) => file.size > MAX_FILE_SIZE_BYTES)) return false
  const normalizedTarget = target.replace(/\/+$/, '')
  if (
    AGGREGATE_TOOL_HREFS.has(normalizedTarget) &&
    files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_UPLOAD_BYTES
  ) {
    return false
  }
  await stashFiles(target, files)
  navigate(target)
  return true
}
