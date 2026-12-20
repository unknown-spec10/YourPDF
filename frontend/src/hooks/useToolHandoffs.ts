'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { handoffResultFile, handoffResultFiles } from '@/lib/chainHandoff'
import { useAppStore } from '@/lib/store'
import { clearHandoff, stashFile } from '@/lib/handoff'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'
import {
  buildOcrHandoffHref,
  buildRepairHandoffHref,
  buildUnlockHandoffHref,
  resolveReturnTool,
  type ToolRouteSummary,
} from '@/lib/toolRoutes'

export type RecoveryCode = 'ENCRYPTED_PDF' | 'CORRUPT_PDF'

export function isRecoveryCode(errorCode: string | null | undefined): errorCode is RecoveryCode {
  return errorCode === 'ENCRYPTED_PDF' || errorCode === 'CORRUPT_PDF'
}

const RECOVERY_TARGETS: Record<
  RecoveryCode,
  {
    targetRoute: '/unlock' | '/repair'
    toolName: string
    buildHref: (route: string) => string
  }
> = {
  ENCRYPTED_PDF: {
    targetRoute: '/unlock',
    toolName: 'Unlock PDF',
    buildHref: buildUnlockHandoffHref,
  },
  CORRUPT_PDF: {
    targetRoute: '/repair',
    toolName: 'Repair PDF',
    buildHref: buildRepairHandoffHref,
  },
}

function extractBatchItemId(busyKey: string | null): string | null {
  return busyKey && busyKey.startsWith('batch:') ? busyKey.slice('batch:'.length) : null
}

export interface RecoveryHandoffController {
  busyKey: string | null
  busyItemId: string | null
  busyCode: RecoveryCode | null
  error: string | null
  errorCode: RecoveryCode | null
  clearError: (code?: RecoveryCode) => void
  handoff: (code: RecoveryCode, targetFile: File, busyKey?: string) => Promise<void>
}

interface ChainResultFileOptions {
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
  recovery: RecoveryHandoffController
  clearRecoveryErrors: () => void
  unlockBusy: string | null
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
 * Shared recovery handoff (Unlock PDF / Repair PDF) and single-result chaining state for tool pages.
 *
 * Encapsulates size validation, IndexedDB stashing, navigation, busy keys,
 * and error strings so `ToolShell` and `Custom Workflows` share one implementation.
 */
export function useToolHandoffs(route: string): UseToolHandoffsResult {
  const router = useRouter()
  const [recoveryBusy, setRecoveryBusy] = useState<Record<RecoveryCode, string | null>>({
    ENCRYPTED_PDF: null,
    CORRUPT_PDF: null,
  })
  const [recoveryErrors, setRecoveryErrors] = useState<Record<RecoveryCode, string | null>>({
    ENCRYPTED_PDF: null,
    CORRUPT_PDF: null,
  })
  const [ocrBusy, setOcrBusy] = useState<string | null>(null)
  const [ocrError, setOcrError] = useState<string | null>(null)
  const [chainBusy, setChainBusy] = useState<string | null>(null)
  const [chainError, setChainError] = useState<string | null>(null)

  const clearRecoveryError = useCallback((code?: RecoveryCode) => {
    if (code) {
      setRecoveryErrors((prev) => (prev[code] === null ? prev : { ...prev, [code]: null }))
      return
    }
    setRecoveryErrors((prev) =>
      prev.ENCRYPTED_PDF === null && prev.CORRUPT_PDF === null
        ? prev
        : { ENCRYPTED_PDF: null, CORRUPT_PDF: null },
    )
  }, [])

  const clearRecoveryErrors = useCallback(() => {
    clearRecoveryError()
  }, [clearRecoveryError])

  const clearUnlockError = useCallback(() => {
    clearRecoveryError('ENCRYPTED_PDF')
  }, [clearRecoveryError])

  const clearRepairError = useCallback(() => {
    clearRecoveryError('CORRUPT_PDF')
  }, [clearRecoveryError])

  const clearOcrError = useCallback(() => {
    setOcrError(null)
  }, [])

  const clearChainError = useCallback(() => {
    setChainError(null)
  }, [])

  const handoffToRecovery = useCallback(
    async (code: RecoveryCode, targetFile: File, busyKey = 'single') => {
      const target = RECOVERY_TARGETS[code]
      if (targetFile.size > MAX_FILE_SIZE_BYTES) {
        setRecoveryErrors((prev) => ({
          ...prev,
          [code]: `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open ${target.toolName} and select it manually.`,
        }))
        return
      }
      setRecoveryBusy((prev) => ({ ...prev, [code]: busyKey }))
      setRecoveryErrors((prev) => (prev[code] === null ? prev : { ...prev, [code]: null }))
      try {
        await stashFile(target.targetRoute, targetFile)
        useAppStore.getState().clearDirtyWorkspace(route)
        router.push(target.buildHref(route))
      } catch {
        setRecoveryErrors((prev) => ({
          ...prev,
          [code]: `Could not send this file to ${target.toolName} — open ${target.toolName} and upload it manually.`,
        }))
      } finally {
        setRecoveryBusy((prev) => ({ ...prev, [code]: null }))
      }
    },
    [route, router],
  )

  const handoffToUnlock = useCallback(
    (targetFile: File, busyKey = 'single') =>
      handoffToRecovery('ENCRYPTED_PDF', targetFile, busyKey),
    [handoffToRecovery],
  )

  const handoffToRepair = useCallback(
    (targetFile: File, busyKey = 'single') =>
      handoffToRecovery('CORRUPT_PDF', targetFile, busyKey),
    [handoffToRecovery],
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
        useAppStore.getState().clearDirtyWorkspace(route)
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
          (href) => {
            useAppStore.getState().clearDirtyWorkspace(route)
            router.push(href)
          },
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
    [route, router],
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
        const handed = await handoffResultFiles(target, files, (href) => {
          useAppStore.getState().clearDirtyWorkspace(route)
          router.push(href)
        })
        if (!handed) {
          setChainError(
            tooLargeMessage ??
              `Could not hand off all ${files.length} files (max ${MAX_BATCH_FILES} files, ${MAX_FILE_SIZE_MB} MB each) - download the ZIP below and open them manually.`,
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
    [route, router],
  )

  const unlockBusy = recoveryBusy.ENCRYPTED_PDF
  const repairBusy = recoveryBusy.CORRUPT_PDF
  const unlockError = recoveryErrors.ENCRYPTED_PDF
  const repairError = recoveryErrors.CORRUPT_PDF

  const activeBusyCode: RecoveryCode | null = unlockBusy
    ? 'ENCRYPTED_PDF'
    : repairBusy
      ? 'CORRUPT_PDF'
      : null
  const activeBusyKey = activeBusyCode ? recoveryBusy[activeBusyCode] : null
  const activeErrorCode: RecoveryCode | null = unlockError
    ? 'ENCRYPTED_PDF'
    : repairError
      ? 'CORRUPT_PDF'
      : null
  const activeError = activeErrorCode ? recoveryErrors[activeErrorCode] : null

  const recovery = useMemo<RecoveryHandoffController>(
    () => ({
      busyKey: activeBusyKey,
      busyItemId: extractBatchItemId(activeBusyKey),
      busyCode: activeBusyCode,
      error: activeError,
      errorCode: activeErrorCode,
      clearError: clearRecoveryError,
      handoff: handoffToRecovery,
    }),
    [
      activeBusyCode,
      activeBusyKey,
      activeError,
      activeErrorCode,
      clearRecoveryError,
      handoffToRecovery,
    ],
  )

  const busyChainAllTarget =
    chainBusy && chainBusy.startsWith('all:') ? chainBusy.slice('all:'.length) : null
  const busyOcrItemId =
    ocrBusy && ocrBusy.startsWith('batch:') ? ocrBusy.slice('batch:'.length) : null

  return {
    recovery,
    clearRecoveryErrors,
    unlockBusy,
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

export interface UseReturnToolHandoffOptions {
  excludeRoute: string
  resultBlob: Blob | null | undefined
  fileName: string | null | undefined
  fallbackFileName: string
  resultLabel: string
  enabled?: boolean
}

export interface UseReturnToolHandoffResult {
  returnTool: ToolRouteSummary | null
  isReturning: boolean
  returnError: string | null
  clearReturnError: () => void
  clearReturnTool: () => void
  handleReturnToTool: () => Promise<void>
}

/**
 * Shared inbound `returnTo` query tracking and result handoff back to an origin tool
 * for recovery routes (`/ocr`, `/repair`, `/unlock`).
 */
export function useReturnToolHandoff({
  excludeRoute,
  resultBlob,
  fileName,
  fallbackFileName,
  resultLabel,
  enabled = true,
}: UseReturnToolHandoffOptions): UseReturnToolHandoffResult {
  const router = useRouter()
  const [returnTool, setReturnTool] = useState<ToolRouteSummary | null>(null)
  const [isReturning, setIsReturning] = useState(false)
  const [returnError, setReturnError] = useState<string | null>(null)
  const returnRequestRef = useRef(0)

  useEffect(() => {
    const syncReturnTo = () => {
      const raw = new URLSearchParams(window.location.search).get('returnTo')
      setReturnTool(resolveReturnTool(raw, excludeRoute))
    }
    syncReturnTo()
    window.addEventListener('popstate', syncReturnTo)
    return () => window.removeEventListener('popstate', syncReturnTo)
  }, [excludeRoute])

  const clearReturnError = useCallback(() => {
    setReturnError(null)
  }, [])

  const clearReturnTool = useCallback(() => {
    returnRequestRef.current += 1
    setIsReturning(false)
    setReturnTool(null)
    setReturnError(null)
    void Promise.resolve(clearHandoff(excludeRoute)).catch(() => {})
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (!url.searchParams.has('returnTo')) return
    url.searchParams.delete('returnTo')
    const nextSearch = url.searchParams.toString()
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`
    window.history.replaceState(window.history.state, '', nextUrl)
  }, [excludeRoute])

  const handleReturnToTool = useCallback(async () => {
    if (!enabled || !returnTool || !resultBlob) return
    const requestId = ++returnRequestRef.current
    setIsReturning(true)
    setReturnError(null)
    const isCurrent = () => requestId === returnRequestRef.current
    try {
      const handed = await handoffResultFile(
        returnTool.href,
        resultBlob,
        fileName ?? fallbackFileName,
        (href) => {
          if (!isCurrent()) return
          useAppStore.getState().clearDirtyWorkspace(excludeRoute)
          router.push(href)
        },
        fallbackFileName,
      )
      if (isCurrent() && !handed) {
        setReturnError(
          `This ${resultLabel} is too large for automatic handoff (${MAX_FILE_SIZE_MB} MB limit) — download it and open ${returnTool.name} manually.`,
        )
      }
    } catch {
      if (isCurrent()) {
        setReturnError(
        `Could not prepare this file for ${returnTool.name} — download it and open it there manually.`,
        )
      }
    } finally {
      if (isCurrent()) setIsReturning(false)
    }
  }, [enabled, excludeRoute, fallbackFileName, fileName, resultBlob, resultLabel, returnTool, router])

  return {
    returnTool,
    isReturning,
    returnError,
    clearReturnError,
    clearReturnTool,
    handleReturnToTool,
  }
}

export interface UseReturnHandoffLifecycleOptions extends UseReturnToolHandoffOptions {
  file: File | null
  setFile: (file: File | null) => void
  resetJob: () => void
  onAfterFileAccepted?: (nextFile: File) => void
  onAfterReset?: () => void
  onBatchModeChange?: (active: boolean) => void
}

export interface UseReturnHandoffLifecycleResult extends UseReturnToolHandoffResult {
  onFileAccepted: (nextFile: File) => void
  onFileUnlocked: (nextFile: File) => void
  onReset: () => void
  onBatchModeChange: (active: boolean) => void
  onBatchEscalate: () => void
  onRetry: () => void
}

/**
 * Binds `useReturnToolHandoff` to route file state and `job.reset`, returning ready-to-wire
 * `ToolShell` lifecycle callbacks for remediation routes (`/ocr`, `/repair`, `/unlock`).
 */
export function useReturnHandoffLifecycle({
  file,
  setFile,
  resetJob,
  onAfterFileAccepted,
  onAfterReset,
  onBatchModeChange: onExtraBatchModeChange,
  ...returnOptions
}: UseReturnHandoffLifecycleOptions): UseReturnHandoffLifecycleResult {
  const returnHandoff = useReturnToolHandoff(returnOptions)
  const { clearReturnError, clearReturnTool } = returnHandoff

  const onFileAccepted = (nextFile: File) => {
    if (file) {
      clearReturnTool()
    }
    setFile(nextFile)
    onAfterFileAccepted?.(nextFile)
  }

  const onFileUnlocked = (nextFile: File) => {
    // Inline unlock is the same logical document, so keep the return handoff context.
    setFile(nextFile)
  }

  const onReset = () => {
    setFile(null)
    onAfterReset?.()
    clearReturnTool()
    resetJob()
  }

  const onBatchModeChange = useCallback(
    (active: boolean) => {
      onExtraBatchModeChange?.(active)
      if (active) clearReturnTool()
    },
    [clearReturnTool, onExtraBatchModeChange],
  )

  const onBatchEscalate = () => {
    setFile(null)
    resetJob()
  }

  const onRetry = useCallback(() => {
    clearReturnError()
    resetJob()
  }, [clearReturnError, resetJob])

  return {
    ...returnHandoff,
    onFileAccepted,
    onFileUnlocked,
    onReset,
    onBatchModeChange,
    onBatchEscalate,
    onRetry,
  }
}
