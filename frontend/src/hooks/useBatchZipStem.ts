'use client'

import { useCallback, useMemo, useState } from 'react'

import { buildEditedFileName, sanitizeFileStem, splitFileName } from '@/lib/filenames'

export interface UseBatchZipStemOptions {
  /** Full default ZIP filename (e.g. `compressed_files.zip`); stem is split via `splitFileName`. */
  zipName?: string
  /** Raw default stem (e.g. workflow recipe name); sanitized via `sanitizeFileStem`. */
  rawStem?: string
  /** Fallback stem when `zipName` / `rawStem` is empty. */
  fallbackStem?: string
}

export interface UseBatchZipStemResult {
  zipStem: string
  resolvedZipName: string
  setZipStem: (value: string) => void
}

/**
 * Editable ZIP archive filename stem for batch queues.
 *
 * Stores user edits keyed to the active default so switching recipes or batch operations
 * resets cleanly to the new default stem without stale overrides.
 */
export function useBatchZipStem({
  zipName,
  rawStem,
  fallbackStem = 'batch_files',
}: UseBatchZipStemOptions): UseBatchZipStemResult {
  const { defaultZipStem, resetKey } = useMemo(() => {
    if (zipName !== undefined) {
      const { stem } = splitFileName(zipName, fallbackStem, '.zip')
      return { defaultZipStem: stem, resetKey: zipName }
    }
    const stem = sanitizeFileStem(rawStem || fallbackStem, fallbackStem)
    return { defaultZipStem: stem, resetKey: stem }
  }, [zipName, rawStem, fallbackStem])

  const [customZipStem, setCustomZipStem] = useState<{ key: string; value: string } | null>(null)
  const zipStem =
    customZipStem && customZipStem.key === resetKey ? customZipStem.value : defaultZipStem
  const resolvedZipName = useMemo(
    () => buildEditedFileName(zipStem, '.zip', defaultZipStem),
    [zipStem, defaultZipStem],
  )

  const setZipStem = useCallback(
    (value: string) => {
      setCustomZipStem({ key: resetKey, value })
    },
    [resetKey],
  )

  return { zipStem, resolvedZipName, setZipStem }
}
