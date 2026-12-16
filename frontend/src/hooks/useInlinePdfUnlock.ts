'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'

export interface UseInlinePdfUnlockOptions {
  file: File
  onUnlocked: (unlockedFile: File) => void
}

export interface UseInlinePdfUnlockResult {
  password: string
  setPassword: (value: string) => void
  isUnlocking: boolean
  error: string | null
  clearError: () => void
  unlock: () => Promise<boolean>
}

/**
 * Decrypt a password-protected PDF in place via `POST /api/v1/unlock`.
 *
 * Uses a caller-owned `AbortController` so unmounting or swapping the file cancels
 * only this unlock request without affecting unrelated jobs. Never persists or logs
 * the password, and clears it immediately after a successful unlock or file change.
 */
export function useInlinePdfUnlock({
  file,
  onUnlocked,
}: UseInlinePdfUnlockOptions): UseInlinePdfUnlockResult {
  const [password, setPasswordState] = useState('')
  const [isUnlocking, setIsUnlocking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const controllerRef = useRef<AbortController | null>(null)
  const inFlightRef = useRef(false)
  const onUnlockedRef = useRef(onUnlocked)

  useEffect(() => {
    onUnlockedRef.current = onUnlocked
  }, [onUnlocked])

  // Abort any in-flight unlock and clear sensitive password state when the file changes or unmounts.
  useEffect(() => {
    setPasswordState('')
    setError(null)
    setIsUnlocking(false)
    inFlightRef.current = false

    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
      inFlightRef.current = false
    }
  }, [file])

  const setPassword = useCallback((value: string) => {
    setPasswordState(value)
    setError((prev) => (prev ? null : prev))
  }, [])

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const unlock = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) return false
    inFlightRef.current = true

    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller

    setIsUnlocking(true)
    setError(null)

    try {
      const formData = buildSingleFileFormData(
        file,
        password.length > 0 ? { password } : undefined,
      )
      const response = await submitJob('/api/v1/unlock', formData, controller.signal)

      if (controller.signal.aborted) return false

      if (!response.ok) {
        const { message } = await parseJobError(response)
        if (controller.signal.aborted) return false
        setError(message)
        return false
      }

      const blob = await response.blob()
      if (controller.signal.aborted) return false

      const unlockedFile = new File([blob], file.name || 'document.pdf', {
        type: 'application/pdf',
        lastModified: Date.now(),
      })

      setPasswordState('')
      setError(null)
      onUnlockedRef.current(unlockedFile)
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
      // Only clear shared in-flight state if this request still owns the hook. An aborted
      // request from a previous file must not unlock a newer request's busy guard.
      if (controllerRef.current === controller) {
        controllerRef.current = null
        inFlightRef.current = false
        setIsUnlocking(false)
      } else if (!controller.signal.aborted) {
        setIsUnlocking(false)
      }
    }
  }, [file, password])

  return {
    password,
    setPassword,
    isUnlocking,
    error,
    clearError,
    unlock,
  }
}
