'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { parseFilenameFromDisposition } from '@/lib/api'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'

/**
 * Submits tool args and resolves the raw fetch Response.
 * Pages adapt their endpoint + FormData into this shape, e.g.:
 *   (file) => submitJob('/api/v1/compress', buildSingleFileFormData(file, { quality }))
 */
export type JobSubmitter<TArgs> = (args: TArgs) => Promise<Response>

/** Parsed JSON body for endpoints that answer JSON (extract-text without export). */
interface DirectResult {
  text?: string
  extracted_text?: string
  markdown?: string
  page_count?: number
  word_count?: number
  scanned_pages?: number[]
  matches?: Array<Record<string, unknown>>
  truncated?: boolean
  warnings?: string[]
  warning_details?: Array<{ code: string; message: string }>
  warning?: string
  message?: string
  [key: string]: unknown
}

export interface UseFileJobOptions {
  onDone?: (data: DirectResult & { downloadUrl: string | null; fileName: string | null }) => void
}

export interface UseFileJobReturn<TArgs> {
  /** POSTs via the submitter, creates a blob object URL for file bytes or
   * parses JSON for extract-text style results. Resolves true on success,
   * false on failure (error also stored in submitError). */
  submit: (args: TArgs) => Promise<boolean>
  reset: () => void
  /** Blob object URL for the finished file, or null when unavailable. */
  downloadUrl: string | null
  /** The finished file itself, for Web Share and tool chaining. */
  resultBlob: Blob | null
  /** Filename from the response Content-Disposition header, if present. */
  fileName: string | null
  /** Parsed JSON result for JSON endpoints, else null. */
  data: DirectResult | null
  isSubmitting: boolean
  /** Always a sentence the user can act on — never a raw object. */
  submitError: string | null
  /** Machine-readable error code from the server (e.g. `ENCRYPTED_PDF`), or null. */
  errorCode: string | null
  /** Server-provided note about how the job was handled, if any. */
  notice: string | null
  /** Stable code for that note (`X-Job-Code`); branch on this, never on the prose. */
  noticeCode: string | null
  /** Compression strategy from `X-Compression-Strategy` (compress tool only), else null. */
  compressionStrategy: string | null
  /** Whether image metadata was stripped (`X-Metadata-Stripped`), or null when not reported. */
  metadataStripped: boolean | null
  /** Whether source metadata was detected (`X-Metadata-Present`), or null when not reported. */
  metadataPresent: boolean | null
  isDone: boolean
  isError: boolean
}

/**
 * Re-exported for existing call sites; the implementation lives in `lib/job-errors.ts` so the
 * batch queue and the compare page can use it without importing this hook.
 */
export { detailToMessage, messageForStatus } from '@/lib/job-errors'

/**
 * Direct-download job hook shared by all tool pages.
 * Follows the protect/unlock page pattern: POST, await the response,
 * branch on content-type (JSON vs file bytes), expose a blob object URL.
 */
export function useFileJob<TArgs>(
  submitter: JobSubmitter<TArgs>,
  options?: UseFileJobOptions,
): UseFileJobReturn<TArgs> {
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [noticeCode, setNoticeCode] = useState<string | null>(null)
  const [compressionStrategy, setCompressionStrategy] = useState<string | null>(null)
  const [metadataStripped, setMetadataStripped] = useState<boolean | null>(null)
  const [metadataPresent, setMetadataPresent] = useState<boolean | null>(null)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const [resultBlob, setResultBlob] = useState<Blob | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [data, setData] = useState<DirectResult | null>(null)
  const [isDone, setIsDone] = useState(false)
  const [isError, setIsError] = useState(false)
  const urlRef = useRef<string | null>(null)
  // React state updates are async: two clicks inside one batch can both see isSubmitting=false.
  // The ref closes that window without changing the public hook API.
  const inFlightRef = useRef(false)
  const onDoneRef = useRef(options?.onDone)
  // Updated in an effect, not during render: React forbids writing refs while rendering, and
  // the callback is only read after an async job resolves, so effect timing is fine.
  useEffect(() => {
    onDoneRef.current = options?.onDone
  }, [options?.onDone])

  const revokeUrl = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
  }, [])

  useEffect(() => revokeUrl, [revokeUrl])

  const submit = useCallback(
    async (args: TArgs): Promise<boolean> => {
      if (inFlightRef.current) return false
      inFlightRef.current = true
      setIsSubmitting(true)
      setSubmitError(null)
      setErrorCode(null)
      setNotice(null)
      setNoticeCode(null)
      setCompressionStrategy(null)
      setMetadataStripped(null)
      setMetadataPresent(null)
      setIsError(false)
      setIsDone(false)
      setData(null)
      revokeUrl()
      setDownloadUrl(null)
      setResultBlob(null)
      setFileName(null)
      try {
        const res = await submitter(args)
        if (!res.ok) {
          const { message, code } = await parseJobError(res)
          setSubmitError(message)
          setErrorCode(code)
          setIsError(true)
          return false
        }
        setNotice(res.headers.get('x-job-notice'))
        setNoticeCode(res.headers.get('x-job-code'))
        setCompressionStrategy(res.headers.get('x-compression-strategy'))
        const rawMetadataStripped = res.headers.get('x-metadata-stripped')?.trim().toLowerCase()
        setMetadataStripped(
          rawMetadataStripped === 'true' ? true : rawMetadataStripped === 'false' ? false : null,
        )
        const rawMetadataPresent = res.headers.get('x-metadata-present')?.trim().toLowerCase()
        setMetadataPresent(
          rawMetadataPresent === 'true' ? true : rawMetadataPresent === 'false' ? false : null,
        )
        const contentType = res.headers.get('content-type') ?? ''
        if (contentType.includes('application/json')) {
          const json = (await res.json()) as DirectResult
          setData(json)
          setIsDone(true)
          onDoneRef.current?.({ ...json, downloadUrl: null, fileName: null })
          return true
        }
        const blob = await res.blob()
        const name = parseFilenameFromDisposition(res.headers.get('content-disposition'))
        setResultBlob(blob)
      const url = URL.createObjectURL(blob)
        urlRef.current = url
        setDownloadUrl(url)
        setFileName(name)
        setIsDone(true)
        onDoneRef.current?.({ downloadUrl: url, fileName: name })
        return true
      } catch (err) {
        // Cancel is not a failure: drop back to the tool workspace with the
        // input still loaded, and say nothing (pages alert on `false`).
        if ((err as { name?: string } | null)?.name === 'AbortError') {
          revokeUrl()
          setDownloadUrl(null)
      setResultBlob(null)
          setFileName(null)
          setData(null)
          setSubmitError(null)
          setErrorCode(null)
          setCompressionStrategy(null)
              setMetadataStripped(null)
          setMetadataPresent(null)
          setIsDone(false)
          setIsError(false)
          return true
        }
        setSubmitError(networkErrorMessage())
        setErrorCode(null)
        setIsError(true)
        return false
      } finally {
        inFlightRef.current = false
        setIsSubmitting(false)
      }
    },
    [submitter, revokeUrl],
  )

  const reset = useCallback(() => {
    revokeUrl()
    setDownloadUrl(null)
    setResultBlob(null)
    setFileName(null)
    setData(null)
    setSubmitError(null)
    setErrorCode(null)
    setNotice(null)
    setNoticeCode(null)
    setCompressionStrategy(null)
    setMetadataStripped(null)
    setMetadataPresent(null)
    setIsDone(false)
    setIsError(false)
  }, [revokeUrl])

  return {
    submit,
    reset,
    downloadUrl,
    resultBlob,
    fileName,
    data,
    isSubmitting,
    submitError,
    errorCode,
    notice,
    noticeCode,
    compressionStrategy,
    metadataStripped,
    metadataPresent,
    isDone,
    isError,
  }
}
