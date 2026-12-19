'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'

export interface UseMetadataInspectOptions<T> {
  onSuccess?: (payload: T) => void
}

export interface UseMetadataInspectReturn<T> {
  data: T | null
  isInspecting: boolean
  error: string | null
  errorCode: string | null
  inspect: (file: File) => Promise<void>
  reset: () => void
}

export interface InspectOverlayJob {
  isError: boolean
  submitError: string | null
  errorCode: string | null
  reset: () => void
}

export interface InspectErrorOverlay<TJob extends InspectOverlayJob> {
  job: TJob
  hasInspectError: boolean
  retry: () => void
}

/** Shared abortable metadata inspection hook for PDF and image metadata tools. */
export function useMetadataInspect<T>(
  endpoint: string,
  options?: UseMetadataInspectOptions<T>,
): UseMetadataInspectReturn<T> {
  const [data, setData] = useState<T | null>(null)
  const [isInspecting, setIsInspecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const inspectAbortRef = useRef<AbortController | null>(null)
  const onSuccessRef = useRef(options?.onSuccess)

  // Updated in an effect, not during render (matching useFileJob).
  useEffect(() => {
    onSuccessRef.current = options?.onSuccess
  }, [options?.onSuccess])

  const inspect = useCallback(
    async (targetFile: File) => {
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller

      setIsInspecting(true)
      setError(null)
      setErrorCode(null)
      setData(null)

      try {
        const res = await submitJob(endpoint, buildSingleFileFormData(targetFile), controller.signal)
        if (controller.signal.aborted) return
        if (!res.ok) {
          const { message, code } = await parseJobError(res)
          if (controller.signal.aborted) return
          setError(message)
          setErrorCode(code)
          return
        }
        const payload = (await res.json()) as T
        if (controller.signal.aborted) return
        setData(payload)
        onSuccessRef.current?.(payload)
      } catch {
        if (controller.signal.aborted) return
        setError(networkErrorMessage())
        setErrorCode(null)
      } finally {
        if (inspectAbortRef.current === controller) setIsInspecting(false)
      }
    },
    [endpoint],
  )

  const reset = useCallback(() => {
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setData(null)
    setError(null)
    setErrorCode(null)
    setIsInspecting(false)
  }, [])

  useEffect(
    () => () => {
      inspectAbortRef.current?.abort()
      inspectAbortRef.current = null
    },
    [],
  )

  return useMemo(
    () => ({ data, isInspecting, error, errorCode, inspect, reset }),
    [data, error, errorCode, inspect, isInspecting, reset],
  )
}

/** Overlays a metadata inspect failure onto a `useFileJob` result for `ToolShell`. */
export function overlayInspectError<TJob extends InspectOverlayJob>(
  job: TJob,
  inspect: Pick<UseMetadataInspectReturn<unknown>, 'error' | 'errorCode' | 'inspect'>,
  file: File | null,
): InspectErrorOverlay<TJob> {
  const hasInspectError = Boolean(inspect.error && !job.isError)
  const overlaidJob: TJob = hasInspectError
    ? { ...job, isError: true, submitError: inspect.error, errorCode: inspect.errorCode }
    : job
  const retry = () => {
    if (hasInspectError && file) void inspect.inspect(file)
    else job.reset()
  }
  return { job: overlaidJob, hasInspectError, retry }
}
