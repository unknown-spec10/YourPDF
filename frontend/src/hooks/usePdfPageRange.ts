'use client'

import { useMemo } from 'react'

import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import { MAX_SOURCE_PAGES } from '@/lib/limits'
import { parsePageSpec, type ParsedPageSpec } from '@/lib/pageRanges'

export interface UsePdfPageRangeOptions {
  file: File | null
  fileUrl: string | null
  pages: string
  allowOpenStart?: boolean
  maxPages?: number
  treatNullCountAsCounting?: boolean
}

export interface PdfPageRangeState {
  pageCount: number | null
  countingPages: boolean
  effectivePages: string
  parsedPages: ParsedPageSpec
  pagesError: string | null
  pageCountError: string | null
  isEncrypted: boolean
}

/**
 * Count a PDF's pages via the shared document cache and validate a page-range spec
 * against both syntax and the per-job source-page budget.
 */
export function usePdfPageRange({
  file,
  fileUrl,
  pages,
  allowOpenStart = false,
  maxPages = MAX_SOURCE_PAGES,
  treatNullCountAsCounting = false,
}: UsePdfPageRangeOptions): PdfPageRangeState {
  const {
    pageCount,
    loading: hookCountingPages,
    error: pageCountError,
    isEncrypted,
  } = usePdfPageCount(fileUrl, file)
  // A settled null count (unreadable or password-protected PDF) must stop the
  // "counting…" indicator instead of treating a missing count as still loading.
  const pageCountSettled = pageCount !== null || Boolean(pageCountError) || isEncrypted
  const countingPages =
    Boolean(file) &&
    (!fileUrl || hookCountingPages || (treatNullCountAsCounting && !pageCountSettled))

  const effectivePages = pages.trim() || 'all'
  const parsedPages = useMemo(
    () =>
      parsePageSpec(effectivePages, countingPages ? null : pageCount, {
        allowOpenStart,
      }),
    [effectivePages, countingPages, pageCount, allowOpenStart],
  )
  const overSourceBudget = parsedPages.valid && parsedPages.pages.length > maxPages
  const pagesError = !parsedPages.valid
    ? parsedPages.error
    : overSourceBudget
      ? effectivePages.toLowerCase() === 'all' && pageCount !== null
        ? `This PDF has ${pageCount} pages. Pick a range of ${maxPages} or fewer.`
        : `Selected ${parsedPages.pages.length} pages. Pick a range of ${maxPages} or fewer.`
      : null

  return {
    pageCount,
    countingPages,
    effectivePages,
    parsedPages,
    pagesError,
    pageCountError,
    isEncrypted,
  }
}
