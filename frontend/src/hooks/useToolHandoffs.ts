'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useState } from 'react'

import { handoffResultFile, handoffResultFiles } from '@/lib/chainHandoff'
import { stashFile } from '@/lib/handoff'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'
import {
  buildOcrHandoffHref,
  buildRepairHandoffHref,
  buildUnlockHandoffHref,
} from '@/lib/tools'

export interface ChainResultFileOptions {
  target: string
  blob: Blob | null | undefined
  fileName: string | null | undefined
  busyKey?: string
  fallbackName?: string
  tooLargeMessage?: string
  errorMessage?: string
}

export interface ChainResultFilesOptions {
  target: string
  files: File[]
  busyKey?: string
  tooLargeMessage?: string
  errorMessage?: string
}

const DEFAULT_TOO_LARGE_MESSAGE =
  'This result is too large for another tool (30 MB limit). Download it and open it there manually.'
const DEFAULT_CHAIN_ERROR_MESSAGE =
  'Could not prepare this result for the next tool. Download it and open it there manually.'
const DEFAULT_BATCH_CHAIN_ERROR_MESSAGE =
  'Could not prepare these files for the next tool — download the ZIP below and open the target tool manually.'

export interface UseToolHandoffsResult {
  unlockBusy: string | null
  busyUnlockItemId: string | null
  unlockError: string | null
  clearUnlockError: () => void
  handoffToUnlock: (targetFile: File, busyKey?: string) => Promise<void>
  repairBusy: string | null
  repairError: string | null
  clearRepairError: () => void
  handoffToRepair: (targetFile: File, busyKey?: string) => Promise<void>
  ocrBusy: string | null
  busyOcrItemId: string | null
  ocrError: string | null
  clearOcrError: () => void
  handoffToOcr: (targetFile: File, busyKey?: string) => Promise<void>
  chainBusy: string | null
  busyChainAllTarget: string | null
  chainError: string | null
  clearChainError: () => void
  chainResultFile: (options: ChainResultFileOptions) => Promise<boolean>
  chainResultFiles: (options: ChainResultFilesOptions) => Promise<boolean>
}

/**
 * Shared unlock handoff and single-result chaining state for tool pages.
 *
 * Encapsulates size validation, IndexedDB stashing, navigation, busy keys,
 * and error strings so `ToolShell` and `Custom Workflows` share one implementation.
 */
export function useToolHandoffs(route: string): UseToolHandoffsResult {
  const router = useRouter()
  const [unlockBusy, setUnlockBusy] = useState<string | null>(null)
  const [unlockError, setUnlockError] = useState<string | null>(null)
  const [repairBusy, setRepairBusy] = useState<string | null>(null)
  const [repairError, setRepairError] = useState<string | null>(null)
  const [ocrBusy, setOcrBusy] = useState<string | null>(null)
  const [ocrError, setOcrError] = useState<string | null>(null)
  const [chainBusy, setChainBusy] = useState<string | null>(null)
  const [chainError, setChainError] = useState<string | null>(null)

  const clearUnlockError = useCallback(() => {
    setUnlockError(null)
  }, [])

  const clearRepairError = useCallback(() => {
    setRepairError(null)
  }, [])

  const clearOcrError = useCallback(() => {
    setOcrError(null)
  }, [])

  const clearChainError = useCallback(() => {
    setChainError(null)
  }, [])

  const handoffToUnlock = useCallback(
    async (targetFile: File, busyKey = 'single') => {
      if (targetFile.size > MAX_FILE_SIZE_BYTES) {
        setUnlockError(
          `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open Unlock PDF and select it manually.`,
        )
        return
      }
      setUnlockBusy(busyKey)
      setUnlockError(null)
      try {
        await stashFile('/unlock', targetFile)
        router.push(buildUnlockHandoffHref(route))
      } catch {
        setUnlockError(
          'Could not send this file to Unlock PDF — open Unlock PDF and upload it manually.',
        )
      } finally {
        setUnlockBusy(null)
      }
    },
    [route, router],
  )

  const handoffToRepair = useCallback(
    async (targetFile: File, busyKey = 'single') => {
      if (targetFile.size > MAX_FILE_SIZE_BYTES) {
        setRepairError(
          `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open Repair PDF and select it manually.`,
        )
        return
      }
      setRepairBusy(busyKey)
      setRepairError(null)
      try {
        await stashFile('/repair', targetFile)
        router.push(buildRepairHandoffHref(route))
      } catch {
        setRepairError(
          'Could not send this file to Repair PDF — open Repair PDF and upload it manually.',
        )
      } finally {
        setRepairBusy(null)
      }
    },
    [route, router],
  )

  const handoffToOcr = useCallback(
    async (targetFile: File, busyKey = 'single') => {
      if (targetFile.size > MAX_FILE_SIZE_BYTES) {
        setOcrError(
          `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open OCR PDF and select it manually.`,
        )
        return
      }
      setOcrBusy(busyKey)
      setOcrError(null)
      try {
        await stashFile('/ocr', targetFile)
        router.push(buildOcrHandoffHref(route))
      } catch {
        setOcrError('Could not send this file to OCR PDF — open OCR PDF and upload it manually.')
      } finally {
        setOcrBusy(null)
      }
    },
    [route, router],
  )

  const chainResultFile = useCallback(
    async ({
      target,
      blob,
      fileName,
      busyKey,
      fallbackName = 'yourpdf-result.pdf',
      tooLargeMessage = DEFAULT_TOO_LARGE_MESSAGE,
      errorMessage = DEFAULT_CHAIN_ERROR_MESSAGE,
    }: ChainResultFileOptions): Promise<boolean> => {
      setChainBusy(busyKey ?? target)
      setChainError(null)
      try {
        const handed = await handoffResultFile(
          target,
          blob,
          fileName,
          (href) => router.push(href),
          fallbackName,
        )
        if (!handed) {
          setChainError(tooLargeMessage)
        }
        return handed
      } catch {
        // IndexedDB quota/unavailable: surface instead of failing silently.
        setChainError(errorMessage)
        return false
      } finally {
        setChainBusy(null)
      }
    },
    [router],
  )

  const chainResultFiles = useCallback(
    async ({
      target,
      files,
      busyKey,
      tooLargeMessage,
      errorMessage = DEFAULT_BATCH_CHAIN_ERROR_MESSAGE,
    }: ChainResultFilesOptions): Promise<boolean> => {
      if (files.length === 0) return false
      setChainBusy(busyKey ?? `all:${target}`)
      setChainError(null)
      try {
        const handed = await handoffResultFiles(target, files, (href) => router.push(href))
        if (!handed) {
          setChainError(
            tooLargeMessage ??
              `Could not hand off all ${files.length} files (max ${MAX_BATCH_FILES} files, ${MAX_FILE_SIZE_MB} MB each) — download the ZIP below and open them manually.`,
          )
        }
        return handed
      } catch {
        setChainError(errorMessage)
        return false
      } finally {
        setChainBusy(null)
      }
    },
    [router],
  )

  const busyUnlockItemId =
    unlockBusy && unlockBusy.startsWith('batch:') ? unlockBusy.slice('batch:'.length) : null
  const busyChainAllTarget =
    chainBusy && chainBusy.startsWith('all:') ? chainBusy.slice('all:'.length) : null
  const busyOcrItemId =
    ocrBusy && ocrBusy.startsWith('batch:') ? ocrBusy.slice('batch:'.length) : null

  return {
    unlockBusy,
    busyUnlockItemId,
    unlockError,
    clearUnlockError,
    handoffToUnlock,
    repairBusy,
    repairError,
    clearRepairError,
    handoffToRepair,
    ocrBusy,
    busyOcrItemId,
    ocrError,
    clearOcrError,
    handoffToOcr,
    chainBusy,
    busyChainAllTarget,
    chainError,
    clearChainError,
    chainResultFile,
    chainResultFiles,
  }
}
