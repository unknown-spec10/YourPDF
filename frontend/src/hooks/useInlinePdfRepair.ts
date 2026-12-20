'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'

export interface UseInlinePdfRepairOptions {
  file: File
  onRepaired: (repairedFile: File) => void
}

export interface UseInlinePdfRepairResult {
  isRepairing: boolean
  error: string | null
  clearError: () => void
  repair: () => Promise<boolean>
}

/**
 * Repair a damaged PDF in place via `POST /api/v1/repair` with `mode="auto"`.
 *
 * Uses a caller-owned `AbortController` so unmounting or swapping the file cancels
 * only this repair request without affecting unrelated jobs.
 */
export function useInlinePdfRepair({
  file,
  onRepaired,
}: UseInlinePdfRepairOptions): UseInlinePdfRepairResult {
  const [isRepairing, setIsRepairing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const controllerRef = useRef<AbortController | null>(null)
  const inFlightRef = useRef(false)
  const onRepairedRef = useRef(onRepaired)

  useEffect(() => {
    onRepairedRef.current = onRepaired
  }, [onRepaired])

  // Abort any in-flight repair and clear error state when the file changes or unmounts.
  useEffect(() => {
    setError(null)
    setIsRepairing(false)
    inFlightRef.current = false

    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
      inFlightRef.current = false
    }
  }, [file])

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const repair = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) return false
    inFlightRef.current = true

    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller

    setIsRepairing(true)
    setError(null)

    try {
      const formData = buildSingleFileFormData(file, { mode: 'auto' })
      const response = await submitJob('/api/v1/repair', formData, controller.signal)

      if (controller.signal.aborted) return false

      if (!response.ok) {
        const { message } = await parseJobError(response)
        if (controller.signal.aborted) return false
        setError(message)
        return false
      }

      const blob = await response.blob()
      if (controller.signal.aborted) return false

      const repairedFile = new File([blob], file.name || 'document.pdf', {
        type: 'application/pdf',
        lastModified: Date.now(),
      })

      setError(null)
      onRepairedRef.current(repairedFile)
      return true
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err as { name?: string } | null)?.name === 'AbortError'
      ) {
        return false
      }
      setError(networkErrorMessage())
      return false
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null
        inFlightRef.current = false
        setIsRepairing(false)
      } else if (!controller.signal.aborted) {
        setIsRepairing(false)
      }
    }
  }, [file])

  return {
    isRepairing,
    error,
    clearError,
    repair,
  }
}
