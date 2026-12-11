import { stashFile } from '@/lib/handoff'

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
 * tool opens with the file already loaded.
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
  await stashFile(target, file)
  navigate(target)
  return true
}
