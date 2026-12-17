'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Image as ImageIcon, Loader2, Shield, SlidersHorizontal } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useImagePreview } from '@/hooks/useImagePreview'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

interface ImageGpsData {
  latitude: number | null
  longitude: number | null
  altitude: number | null
  latitude_display: string
  longitude_display: string
}

interface ImageCameraData {
  make: string
  model: string
  lens: string
  focal_length: string
  aperture: string
  exposure_time: string
  iso: string
}

interface ImageTimestampsData {
  date_time_original: string
  date_time_digitized: string
  date_time: string
}

interface DetectedTag {
  tag: string
  value: string
  category: string
}

export interface ImageMetadataInspectData {
  format: string
  width: number
  height: number
  file_size: number
  has_metadata: boolean
  has_exif: boolean
  has_gps: boolean
  gps: ImageGpsData | null
  camera: ImageCameraData
  timestamps: ImageTimestampsData
  software: string
  artist: string
  copyright: string
  orientation: number | null
  has_xmp: boolean
  has_iptc: boolean
  png_text_keys: string[]
  has_comment: boolean
  has_icc_profile: boolean
  icc_profile_name: string
  tags: DetectedTag[]
}

interface ScrubImageArgs {
  file: File
  preserveIccProfile: boolean
}

const scrubImageSubmitter = ({ file, preserveIccProfile }: ScrubImageArgs) =>
  submitJob(
    '/api/v1/image/metadata/scrub',
    buildSingleFileFormData(file, { preserve_icc_profile: preserveIccProfile }),
  )

function formatGpsSummary(gps: ImageGpsData | null, hasGps: boolean): string {
  if (!hasGps) return 'None detected'
  if (gps && gps.latitude !== null && gps.longitude !== null) {
    const latHem = gps.latitude >= 0 ? 'N' : 'S'
    const lonHem = gps.longitude >= 0 ? 'E' : 'W'
    return `${Math.abs(gps.latitude).toFixed(4)}° ${latHem}, ${Math.abs(gps.longitude).toFixed(4)}° ${lonHem} (will be removed)`
  }
  return 'Present (will be removed)'
}

function formatCameraSummary(camera: ImageCameraData): string {
  const deviceParts: string[] = []
  if (camera.make) deviceParts.push(camera.make)
  if (camera.model) {
    // Avoid duplicating make when model already starts with it (e.g. "Apple iPhone 15 Pro").
    const lowerMake = camera.make.toLowerCase()
    if (!lowerMake || !camera.model.toLowerCase().startsWith(lowerMake)) {
      deviceParts.push(camera.model)
    } else {
      deviceParts[0] = camera.model
    }
  }
  const device = deviceParts.join(' ')
  const opticsParts = [camera.focal_length, camera.aperture].filter(Boolean)
  const optics = opticsParts.length > 0 ? opticsParts.join(' ') : camera.lens
  const combined = [device, optics].filter(Boolean).join(' · ')
  return combined || 'None detected'
}

function formatHiddenSummary(data: ImageMetadataInspectData): { text: string; warn: boolean } {
  const present: string[] = []
  if (data.has_xmp) present.push('XMP')
  if (data.has_iptc) present.push('IPTC')
  if (data.png_text_keys.length > 0) {
    present.push(
      data.png_text_keys.length === 1
        ? '1 PNG text chunk'
        : `${data.png_text_keys.length} PNG text chunks`,
    )
  }
  if (data.has_comment) present.push('Comment')

  if (present.length === 0) {
    return { text: 'None detected', warn: false }
  }
  const joined =
    present.length === 1
      ? present[0]
      : `${present.slice(0, -1).join(', ')} & ${present[present.length - 1]}`
  return { text: `${joined} present (will be removed)`, warn: true }
}

function formatColorProfileSummary(
  data: ImageMetadataInspectData,
  preserveIcc: boolean,
): string {
  if (!data.has_icc_profile) return 'Not present'
  const label = data.icc_profile_name ? `${data.icc_profile_name} ICC` : 'Embedded ICC'
  return `${label} (${preserveIcc ? 'preserved' : 'will be removed'})`
}

function AuditThumbnail({ file }: { file: File | null }) {
  const { status, src, handleImageError } = useImagePreview(file)

  return (
    <div className="w-28 h-28 rounded-xl border border-border bg-surface-2 shrink-0 overflow-hidden flex items-center justify-center">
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

  const inspectAbortRef = useRef<AbortController | null>(null)
  const job = useFileJob<ScrubImageArgs>(scrubImageSubmitter)

  const runInspect = useCallback(async (targetFile: File) => {
    inspectAbortRef.current?.abort()
    const controller = new AbortController()
    inspectAbortRef.current = controller

    setIsInspecting(true)
    setInspectError(null)
    setInspectData(null)

    try {
      const res = await submitJob(
        '/api/v1/image/metadata/inspect',
        buildSingleFileFormData(targetFile),
        controller.signal,
      )
      if (controller.signal.aborted) return

      if (!res.ok) {
        const { message } = await parseJobError(res)
        if (controller.signal.aborted) return
        setInspectError(message)
        return
      }

      const payload = (await res.json()) as ImageMetadataInspectData
      if (controller.signal.aborted) return
      setInspectData(payload)
    } catch {
      if (controller.signal.aborted) return
      setInspectError(networkErrorMessage())
    } finally {
      if (!controller.signal.aborted) {
        setIsInspecting(false)
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
    }
  }, [])

  const handleFileAccepted = (nextFile: File) => {
    setFile(nextFile)
    job.reset()
    void runInspect(nextFile)
  }

  const handleReset = () => {
    inspectAbortRef.current?.abort()
    setFile(null)
    setInspectData(null)
    setInspectError(null)
    setIsInspecting(false)
    job.reset()
  }

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({ file, preserveIccProfile: preserveIcc })
  }

  const fileMeta = inspectData
    ? `${inspectData.format} · ${inspectData.width} × ${inspectData.height}`
    : undefined

  const hiddenSummary = inspectData ? formatHiddenSummary(inspectData) : null

  return (
    <ToolShell
      icon={<SlidersHorizontal className="h-5 w-5" />}
      title="Image Metadata"
      subtitle="Inspect EXIF, GPS, and camera metadata, or permanently scrub hidden photo data before sharing."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here (JPG, PNG, WEBP, HEIC, HEIF, or AVIF)"
      dropzoneHint="Inspect EXIF, GPS location, camera details, and hidden segments, or drop multiple images to batch-scrub into a ZIP."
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
      onReset={handleReset}
      onRetry={job.reset}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Scrub metadata"
      submitDisabled={isInspecting}
      busyMessage="Scrubbing image metadata..."
      doneTitle="Metadata scrubbed"
      doneBody={
        preserveIcc
          ? 'All EXIF, GPS location, camera, XMP, IPTC, and text metadata has been removed while keeping visual orientation and color profile.'
          : 'All EXIF, GPS location, camera, XMP, IPTC, text, and color profile metadata has been removed while keeping visual orientation.'
      }
      downloadLabel="Download clean image"
      doneCompare={
        <ImageResultCompare beforeFile={file} afterBlob={job.resultBlob} alt="Scrubbed image" />
      }
      errorTitle="Scrubbing failed"
      settings={
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-warning shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">Permanent scrub</h2>
            </div>
            <p className="text-xs text-muted leading-relaxed">
              Removes all EXIF, GPS location, camera details, XMP, IPTC, and text chunks while
              keeping visual orientation.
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
          <div className="p-4 flex flex-col gap-5">
            {isInspecting ? (
              <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-muted">
                <Loader2 className="h-5 w-5 animate-spin text-accent-text" aria-hidden="true" />
                <span>Inspecting EXIF, GPS, and hidden image metadata…</span>
              </div>
            ) : inspectError ? (
              <div className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-xs text-danger">
                {inspectError}
              </div>
            ) : inspectData ? (
              <>
                <div className="flex flex-col sm:flex-row gap-4 items-start">
                  <AuditThumbnail file={file} />
                  <div className="flex-1 w-full min-w-0 divide-y divide-border border-y border-border">
                    <div className="py-2 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted shrink-0">GPS coordinates</span>
                      <span
                        className={`font-mono text-right break-words ${
                          inspectData.has_gps ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {formatGpsSummary(inspectData.gps, inspectData.has_gps)}
                      </span>
                    </div>

                    <div className="py-2 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted shrink-0">Camera &amp; lens</span>
                      <span className="font-mono text-foreground text-right break-words">
                        {formatCameraSummary(inspectData.camera)}
                      </span>
                    </div>

                    <div className="py-2 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted shrink-0">Hidden metadata</span>
                      <span
                        className={`font-mono text-right break-words ${
                          hiddenSummary?.warn ? 'text-warning' : 'text-foreground'
                        }`}
                      >
                        {hiddenSummary?.text}
                      </span>
                    </div>

                    <div className="py-2 flex items-center justify-between gap-4 text-xs">
                      <span className="text-muted shrink-0">Color profile</span>
                      <span className="font-mono text-foreground text-right break-words">
                        {formatColorProfileSummary(inspectData, preserveIcc)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2.5">
                  <h3 className="text-xs font-medium text-muted">Detected tags</h3>
                  {inspectData.tags.length === 0 ? (
                    <div className="rounded-lg border border-border bg-surface-2/40 px-3.5 py-4 text-xs text-muted">
                      No EXIF, GPS, or hidden metadata tags were detected. Scrubbing will still
                      rewrite a verified metadata-free copy.
                    </div>
                  ) : (
                    <div className="border border-border rounded-lg overflow-hidden max-h-[340px] overflow-y-auto">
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
                          {inspectData.tags.map((item) => (
                            <tr key={item.tag}>
                              <td className="py-2 px-3 font-mono text-xs text-foreground whitespace-nowrap">
                                {item.tag}
                              </td>
                              <td className="py-2 px-3 font-mono text-xs text-muted break-all">
                                {item.value}
                              </td>
                              <td className="py-2 px-3 font-mono text-xs text-accent-text text-right whitespace-nowrap">
                                (stripped)
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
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
