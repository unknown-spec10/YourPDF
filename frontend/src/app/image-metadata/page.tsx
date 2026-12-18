'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Image as ImageIcon, Loader2, Shield, SlidersHorizontal } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useImagePreview } from '@/hooks/useImagePreview'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import {
  formatCameraSummary,
  formatColorProfileSummary,
  formatGpsSummary,
  formatHiddenSummary,
  formatImageMetadataTagLabel,
  formatScrubDoneBody,
  type ImageMetadataInspectData,
} from '@/lib/image-metadata'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

export type { ImageMetadataInspectData }

interface ScrubImageArgs {
  file: File
  preserveIccProfile: boolean
}

const scrubImageSubmitter = ({ file, preserveIccProfile }: ScrubImageArgs) =>
  submitJob(
    '/api/v1/image/metadata/scrub',
    buildSingleFileFormData(file, { preserve_icc_profile: preserveIccProfile }),
  )

function AuditThumbnail({ file }: { file: File | null }) {
  const { status, src, handleImageError } = useImagePreview(file)

  return (
    <div className="w-20 h-20 sm:w-28 sm:h-28 rounded-xl border border-border bg-surface-2 shrink-0 overflow-hidden flex items-center justify-center">
      {status === 'ready' && src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={file?.name ?? 'Uploaded photo thumbnail'}
          onError={handleImageError}
          className="w-full h-full object-cover select-none"
        />
      ) : status === 'loading-server' ? (
        <Loader2 className="h-5 w-5 animate-spin text-muted" aria-hidden="true" />
      ) : (
        <ImageIcon className="h-6 w-6 text-muted/50" aria-hidden="true" />
      )}
    </div>
  )
}

export default function ImageMetadataPage() {
  const [file, setFile] = useState<File | null>(null)
  const [preserveIcc, setPreserveIcc] = useState(true)
  const [inspectData, setInspectData] = useState<ImageMetadataInspectData | null>(null)
  const [isInspecting, setIsInspecting] = useState(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectErrorCode, setInspectErrorCode] = useState<string | null>(null)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const job = useFileJob<ScrubImageArgs>(scrubImageSubmitter)

  const runInspect = useCallback(async (targetFile: File) => {
    inspectAbortRef.current?.abort()
    const controller = new AbortController()
    inspectAbortRef.current = controller

    setIsInspecting(true)
    setInspectError(null)
    setInspectErrorCode(null)
    setInspectData(null)

    try {
      const res = await submitJob(
        '/api/v1/image/metadata/inspect',
        buildSingleFileFormData(targetFile),
        controller.signal,
      )
      if (controller.signal.aborted) return

      if (!res.ok) {
        const { message, code } = await parseJobError(res)
        if (controller.signal.aborted) return
        setInspectError(message)
        setInspectErrorCode(code)
        return
      }

      const payload = (await res.json()) as ImageMetadataInspectData
      if (controller.signal.aborted) return
      setInspectData(payload)
    } catch {
      if (controller.signal.aborted) return
      setInspectError(networkErrorMessage())
      setInspectErrorCode(null)
    } finally {
      if (inspectAbortRef.current === controller) {
        setIsInspecting(false)
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
      inspectAbortRef.current = null
    }
  }, [])

  const handleFileAccepted = (nextFile: File) => {
    setFile(nextFile)
    job.reset()
    void runInspect(nextFile)
  }

  const handleReset = useCallback(() => {
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setFile(null)
    setInspectData(null)
    setInspectError(null)
    setInspectErrorCode(null)
    setIsInspecting(false)
    job.reset()
  }, [job.reset])

  const handleBatchEscalate = useCallback(() => {
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setFile(null)
    setIsInspecting(false)
    setInspectError(null)
    setInspectErrorCode(null)
    setInspectData(null)
    job.reset()
  }, [job.reset])

  const handleRetry = useCallback(() => {
    if (inspectError && file) {
      void runInspect(file)
      return
    }
    job.reset()
  }, [file, inspectError, job.reset, runInspect])

  const handleSubmit = async () => {
    if (!file || isInspecting || !inspectData) return
    await job.submit({ file, preserveIccProfile: preserveIcc })
  }

  const effectiveJob = useMemo(() => {
    if (inspectError && !job.isError) {
      return {
        ...job,
        isError: true,
        submitError: inspectError,
        errorCode: inspectErrorCode,
      }
    }
    return job
  }, [inspectError, inspectErrorCode, job])

  const fileMeta = inspectData
    ? `${inspectData.format} · ${inspectData.width} × ${inspectData.height}`
    : isInspecting
      ? 'Inspecting metadata…'
      : undefined

  const hiddenSummary = inspectData ? formatHiddenSummary(inspectData) : null
  const doneBody = useMemo(
    () => formatScrubDoneBody(inspectData, preserveIcc),
    [inspectData, preserveIcc],
  )

  return (
    <ToolShell
      icon={<SlidersHorizontal className="h-5 w-5" />}
      title="Image Metadata"
      subtitle="Inspect location, camera details, and hidden photo data, or permanently scrub them before sharing."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here (JPG, PNG, WEBP, HEIC, HEIF, or AVIF)"
      dropzoneHint="Check for GPS location, camera details, and hidden text before sharing, or drop multiple images to batch-scrub into a ZIP."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={handleFileAccepted}
      fileMeta={fileMeta}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/metadata/scrub',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, { preserve_icc_profile: preserveIcc }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'scrubbed',
      }}
      onBatchEscalate={handleBatchEscalate}
      onReset={handleReset}
      onRetry={handleRetry}
      job={effectiveJob}
      onSubmit={handleSubmit}
      submitLabel="Scrub metadata"
      submitDisabled={Boolean(file) && (isInspecting || !inspectData)}
      busyMessage="Scrubbing image metadata..."
      doneTitle="Metadata scrubbed"
      doneBody={doneBody}
      downloadLabel="Download clean image"
      doneCompare={
        <ImageResultCompare beforeFile={file} afterBlob={job.resultBlob} alt="Scrubbed image" />
      }
      errorTitle={inspectError && !job.isError ? 'Could not inspect image' : 'Scrubbing failed'}
      settings={
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-warning shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">Permanent scrub</h2>
            </div>
            <p className="text-xs text-muted leading-relaxed">
              Removes location, camera details, timestamps, and hidden metadata (EXIF, XMP, IPTC,
              and text chunks) while keeping visual orientation.
            </p>
          </div>

          <div className="border-t border-border pt-3.5">
            <label className="flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={preserveIcc}
                onChange={(e) => setPreserveIcc(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  Keep color profile (ICC)
                </span>
                <span className="text-[11px] text-muted leading-relaxed">
                  Preserves Display P3 and sRGB colors while stripping personal metadata.
                </span>
              </span>
            </label>
          </div>
        </div>
      }
      preview={{
        title: 'Image audit',
        aside: inspectData ? (
          <span className="font-mono text-xs text-muted tabular-nums">
            {inspectData.format} · {inspectData.width} × {inspectData.height} ·{' '}
            {formatBytes(inspectData.file_size)}
          </span>
        ) : undefined,
        children: (
          <div className="flex flex-col gap-4 sm:gap-5 min-w-0">
            {isInspecting ? (
              <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-muted">
                <Loader2 className="h-5 w-5 animate-spin text-accent-text" aria-hidden="true" />
                <span>Checking photo for location, camera, and hidden metadata…</span>
              </div>
            ) : inspectData ? (
              <>
                <div className="flex items-start gap-3 sm:gap-4 min-w-0">
                  <AuditThumbnail file={file} />
                  <div className="flex-1 min-w-0 divide-y divide-border border-y border-border">
                    <div className="py-1.5 sm:py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-4 text-xs min-w-0">
                      <span className="text-[11px] sm:text-xs text-muted shrink-0">
                        Location (GPS)
                      </span>
                      <span
                        className={`font-mono sm:text-right break-words min-w-0 ${
                          inspectData.has_gps ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {formatGpsSummary(inspectData.gps, inspectData.has_gps)}
                      </span>
                    </div>

                    <div className="py-1.5 sm:py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-4 text-xs min-w-0">
                      <span className="text-[11px] sm:text-xs text-muted shrink-0">
                        Camera &amp; lens
                      </span>
                      <span className="font-mono text-foreground sm:text-right break-words min-w-0">
                        {formatCameraSummary(inspectData.camera)}
                      </span>
                    </div>

                    <div className="py-1.5 sm:py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-4 text-xs min-w-0">
                      <span className="text-[11px] sm:text-xs text-muted shrink-0">
                        Hidden data
                      </span>
                      <span
                        className={`font-mono sm:text-right break-words min-w-0 ${
                          hiddenSummary?.warn ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {hiddenSummary?.text}
                      </span>
                    </div>

                    <div className="py-1.5 sm:py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-4 text-xs min-w-0">
                      <span className="text-[11px] sm:text-xs text-muted shrink-0">
                        Color profile
                      </span>
                      <span className="font-mono text-foreground sm:text-right break-words min-w-0">
                        {formatColorProfileSummary(inspectData, preserveIcc)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2.5 min-w-0">
                  <h3 className="text-xs font-semibold text-foreground">
                    {inspectData.tags.length > 0
                      ? `Detected tags (${inspectData.tags.length})`
                      : 'Detected tags'}
                  </h3>
                  {inspectData.tags.length === 0 ? (
                    <div className="rounded-lg border border-border bg-surface-2/40 px-3.5 py-4 text-xs text-muted">
                      No location, camera, or hidden metadata tags were detected. Scrubbing will
                      still save a fresh, metadata-free copy.
                    </div>
                  ) : (
                    <>
                      {/* Mobile stacked cards (< sm) */}
                      <div
                        className="flex flex-col gap-2 sm:hidden min-w-0"
                        data-testid="detected-tags-mobile"
                      >
                        {inspectData.tags.map((item) => {
                          const label = formatImageMetadataTagLabel(item.tag)
                          return (
                            <div
                              key={item.tag}
                              className="rounded-xl border border-border bg-surface-2/40 p-3 min-w-0"
                            >
                              <div className="flex items-center justify-between gap-2 mb-1 min-w-0">
                                <span
                                  className="text-xs font-medium text-muted break-words min-w-0"
                                  title={item.tag}
                                >
                                  {label}
                                </span>
                                <span className="shrink-0 text-[11px] font-medium text-warning border border-warning/30 bg-warning-subtle rounded-lg px-2 py-0.5">
                                  Will remove
                                </span>
                              </div>
                              <div className="font-mono text-xs text-foreground break-all">
                                {item.value}
                              </div>
                            </div>
                          )
                        })}
                      </div>

                      {/* Desktop scrollable table (sm+) */}
                      <div
                        className="hidden sm:block border border-border rounded-lg overflow-x-auto max-h-[340px] overflow-y-auto"
                        data-testid="detected-tags-table"
                      >
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-surface-2 border-b border-border">
                              <th className="py-2 px-3 text-[11px] font-medium text-muted">Tag</th>
                              <th className="py-2 px-3 text-[11px] font-medium text-muted">
                                Original
                              </th>
                              <th className="py-2 px-3 text-[11px] font-medium text-muted text-right">
                                Action
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {inspectData.tags.map((item) => {
                              const label = formatImageMetadataTagLabel(item.tag)
                              return (
                                <tr key={item.tag}>
                                  <td
                                    className="py-2 px-3 text-xs font-medium text-foreground whitespace-nowrap"
                                    title={item.tag}
                                  >
                                    {label}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-xs text-muted break-all">
                                    {item.value}
                                  </td>
                                  <td className="py-2 px-3 text-xs font-medium text-warning text-right whitespace-nowrap">
                                    Will remove
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </div>
              </>
            ) : null}
          </div>
        ),
      }}
    />
  )
}
