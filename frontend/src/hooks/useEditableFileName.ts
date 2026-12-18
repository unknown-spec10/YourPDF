'use client'

import { useCallback, useMemo, useState } from 'react'

import { buildEditedFileName, splitFileName } from '@/lib/filenames'

const BLOB_MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
}

function inferExtensionFromMime(mime?: string | null): string {
  const normalized = (mime ?? '').split(';')[0].trim().toLowerCase()
  return BLOB_MIME_EXTENSIONS[normalized] ?? ''
}

export interface UseEditableFileNameOptions {
  downloadUrl: string | null | undefined
  fileName: string | null | undefined
  mimeType?: string | null
  fallbackStem?: string
  fallbackExtension?: string
}

export interface UseEditableFileNameResult {
  currentStem: string
  extension: string
  resolvedFileName: string
  setStem: (value: string) => void
  resetStem: () => void
}

/**
 * Tracks a user-editable output filename stem keyed to the active result URL + server filename,
 * preserving the locked extension via `splitFileName` and `buildEditedFileName`.
 */
export function useEditableFileName({
  downloadUrl,
  fileName,
  mimeType,
  fallbackStem = 'yourpdf-result',
  fallbackExtension,
}: UseEditableFileNameOptions): UseEditableFileNameResult {
  const [customStem, setCustomStem] = useState<{ key: string; value: string } | null>(null)
  const fileKey = `${downloadUrl ?? ''}|${fileName ?? ''}`
  const { stem: defaultStem, extension } = useMemo(
    () =>
      splitFileName(
        fileName,
        fallbackStem,
        fallbackExtension ?? (inferExtensionFromMime(mimeType) || '.pdf'),
      ),
    [fileName, fallbackStem, fallbackExtension, mimeType],
  )
  const currentStem = customStem && customStem.key === fileKey ? customStem.value : defaultStem
  const resolvedFileName = useMemo(
    () => buildEditedFileName(currentStem, extension, defaultStem),
    [currentStem, extension, defaultStem],
  )

  const setStem = useCallback(
    (value: string) => {
      setCustomStem({ key: fileKey, value })
    },
    [fileKey],
  )

  const resetStem = useCallback(() => {
    setCustomStem(null)
  }, [])

  return { currentStem, extension, resolvedFileName, setStem, resetStem }
}
