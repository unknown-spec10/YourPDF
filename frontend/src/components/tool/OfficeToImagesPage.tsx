'use client'

import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import ImageConversionSettings, {
  IMAGE_FORMAT_LABELS,
  type ImageFormat,
} from '@/components/tool/ImageConversionSettings'
import ImageResultGallery from '@/components/tool/ImageResultGallery'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { BATCH_CONCURRENCY, MAX_RENDER_PAGES } from '@/lib/limits'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { parsePageSpec } from '@/lib/pageRanges'

export type OfficeImageFormat = ImageFormat

type OfficeToImagesArgs = {
  file: File
  format: OfficeImageFormat
  quality: number
  dpi: number
  pages: string
}

export interface OfficeToImagesPageProps {
  endpoint: string
  mimeType: string
  extension: string
  icon: ReactNode
  title: string
  subtitle: string
  dropzoneText: string
  dropzoneHint: string
  busyMessage: string
  zipDoneBody: string
  previewTitle: string
  fileTypeLabel: string
  unitLabel: string
  unitPluralLower: string
  mediumDpiTarget: string
  renderPreview?: (params: {
    file: File
    format: OfficeImageFormat
    formatLabel: string
    quality: number
    dpi: number
  }) => ReactNode
  fallbackPreviewCaption?: string
}

export default function OfficeToImagesPage({
  endpoint,
  mimeType,
  extension,
  icon,
  title,
  subtitle,
  dropzoneText,
  dropzoneHint,
  busyMessage,
  zipDoneBody,
  previewTitle,
  fileTypeLabel,
  unitLabel,
  unitPluralLower,
  mediumDpiTarget,
  renderPreview,
  fallbackPreviewCaption,
}: OfficeToImagesPageProps) {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const [format, setFormat] = useState<OfficeImageFormat>('png')
  const [quality, setQuality] = useState<number>(85)
  const [dpi, setDpi] = useState<number>(150)
  const [pages, setPages] = useState('all')

  const accept = useMemo(() => ({ [mimeType]: [extension] }), [mimeType, extension])

  const submitter = useCallback(
    ({
      file: selectedFile,
      format: outputFormat,
      quality: outputQuality,
      dpi: resolution,
      pages: pageRange,
    }: OfficeToImagesArgs) =>
      submitJob(
        endpoint,
        buildSingleFileFormData(selectedFile, {
          format: outputFormat,
          quality: outputQuality,
          dpi: resolution,
          pages: pageRange,
        }),
      ),
    [endpoint],
  )

  const job = useFileJob<OfficeToImagesArgs>(submitter)
  const isZip = (job.fileName ?? '').toLowerCase().endsWith('.zip')
  const showQuality = format === 'jpg' || format === 'webp'
  const formatLabel = IMAGE_FORMAT_LABELS[format]
  const fileMeta = [
    formatLabel,
    ...(showQuality ? [`${quality}% quality`] : []),
    `${dpi} DPI`,
  ].join(' · ')

  const effectivePages = pages.trim() || 'all'
  const parsedPages = useMemo(
    () => parsePageSpec(effectivePages, null, { allowOpenStart: true }),
    [effectivePages],
  )
  const overRenderBudget = parsedPages.valid && parsedPages.count > MAX_RENDER_PAGES
  const pagesError = !parsedPages.valid
    ? parsedPages.error
    : overRenderBudget
      ? `Selected ${parsedPages.count} ${unitPluralLower}. Pick a range of ${MAX_RENDER_PAGES} or fewer.`
      : null

  const handleSubmit = async () => {
    if (!file || pagesError) return
    await job.submit({ file, format, quality, dpi, pages: effectivePages })
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    setFormat('png')
    setQuality(85)
    setDpi(150)
    setPages('all')
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }
  const hasUnsavedChanges =
    (Boolean(file) || batchActive) &&
    (format !== 'png' ||
      quality !== 85 ||
      dpi !== 150 ||
      effectivePages.toLowerCase() !== 'all')

  return (
    <ToolShell
      icon={icon}
      title={title}
      subtitle={subtitle}
      accept={accept}
      replaceAccept={`${extension},${mimeType}`}
      dropzoneText={dropzoneText}
      dropzoneHint={dropzoneHint}
      file={file}
      onFileAccepted={setFile}
      onBatchModeChange={setBatchActive}
      hasUnsavedChanges={hasUnsavedChanges}
      supportsBatch
      batch={{
        endpoint,
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, {
            format,
            quality,
            dpi,
            pages: pages.trim() || 'all',
          }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'images',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(pagesError)}
      submitLabel="Convert to Images"
      busyMessage={busyMessage}
      doneTitle="Conversion Completed!"
      doneBody={isZip ? zipDoneBody : 'Your image file is ready for download.'}
      downloadLabel={isZip ? 'Download ZIP' : `Download ${formatLabel}`}
      doneMedia={
        job.resultBlob ? (
          <ImageResultGallery
            blob={job.resultBlob}
            fileName={job.fileName}
            downloadUrl={job.downloadUrl}
            mode="pages"
          />
        ) : undefined
      }
      errorTitle="Conversion Failed"
      settings={
        <ImageConversionSettings
          format={format}
          onFormatChange={setFormat}
          quality={quality}
          onQualityChange={setQuality}
          dpi={dpi}
          onDpiChange={setDpi}
          pages={pages}
          onPagesChange={setPages}
          pagesError={pagesError}
          unitLabel={unitLabel}
          unitPluralLower={unitPluralLower}
          mediumDpiTarget={mediumDpiTarget}
        />
      }
      preview={{
        title: previewTitle,
        aside: fileMeta,
        children: file && (
          <>
            <div className="flex items-center gap-3 min-w-0 rounded-lg border border-border bg-background p-4">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-text">
                {icon}
              </div>
              <div className="flex-1 min-w-0">
                <p className="truncate text-sm font-semibold tracking-tight">{file.name}</p>
                <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
                  {formatBytes(file.size)} · {fileTypeLabel}
                </p>
              </div>
            </div>
            {renderPreview ? (
              renderPreview({ file, format, formatLabel, quality, dpi })
            ) : fallbackPreviewCaption ? (
              <p className="mt-3 text-[11px] leading-relaxed text-muted">
                {fallbackPreviewCaption} Output is {fileMeta} in an in-browser gallery and ZIP
                archive.
              </p>
            ) : null}
          </>
        ),
      }}
    />
  )
}
