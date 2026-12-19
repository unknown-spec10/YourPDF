'use client'

import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import ToolShell from '@/components/tool/ToolShell'
import type { BatchConfig } from '@/hooks/useBatchJob'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatBytes } from '@/lib/format'
import { BATCH_CONCURRENCY } from '@/lib/limits'

export interface OfficeToPdfPageProps {
  endpoint: string
  mimeType: string
  extension: string
  icon: ReactNode
  title: string
  subtitle: string
  dropzoneText: string
  dropzoneHint: string
  busyMessage: string
  doneBody: string
  settingsNote?: string
  settings?: ReactNode
  extraParams?: Record<string, string>
  /** Optional page-level cleanup invoked when the workspace is reset (e.g. restoring layout settings). */
  onReset?: () => void
  hasUnsavedChanges?: boolean
  previewTitle: string
  fileTypeLabel: string
  supportsBatch?: boolean
  renderPreview?: (file: File) => ReactNode
  fallbackPreviewCaption?: string
}

export default function OfficeToPdfPage({
  endpoint,
  mimeType,
  extension,
  icon,
  title,
  subtitle,
  dropzoneText,
  dropzoneHint,
  busyMessage,
  doneBody,
  settingsNote,
  settings,
  extraParams,
  onReset,
  hasUnsavedChanges,
  previewTitle,
  fileTypeLabel,
  supportsBatch,
  renderPreview,
  fallbackPreviewCaption,
}: OfficeToPdfPageProps) {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)

  const accept = useMemo(() => ({ [mimeType]: [extension] }), [mimeType, extension])

  const submitter = useCallback(
    (selectedFile: File) => submitJob(endpoint, buildSingleFileFormData(selectedFile, extraParams)),
    [endpoint, extraParams],
  )

  const batch = useMemo<BatchConfig | undefined>(
    () =>
      supportsBatch
        ? {
            endpoint,
            buildFormData: (forFile) => buildSingleFileFormData(forFile, extraParams),
            concurrency: BATCH_CONCURRENCY,
            operation: 'converted',
          }
        : undefined,
    [endpoint, supportsBatch, extraParams],
  )

  const job = useFileJob<File>(submitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit(file)
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    job.reset()
    onReset?.()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }

  return (
    <ToolShell
        icon={icon}
        title={title}
        subtitle={subtitle}
        accept={accept}
        replaceAccept={`${extension},${mimeType}`}
        dropzoneText={dropzoneText}
        file={file}
        onFileAccepted={setFile}
        {...(supportsBatch && batch
          ? { supportsBatch: true as const, batch, onBatchEscalate: handleBatchEscalate }
          : { supportsBatch: false as const })}
        onBatchModeChange={setBatchActive}
        hasUnsavedChanges={Boolean(hasUnsavedChanges && (file || batchActive))}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={extension}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Convert to PDF"
        dropzoneHint={dropzoneHint}
        busyMessage={busyMessage}
        doneTitle="Conversion Done!"
        doneBody={doneBody}
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('converted', file?.name)}
        errorTitle="Conversion Failed"
        settings={
          settings ??
          (settingsNote ? (
            <p className="text-xs text-muted leading-relaxed">{settingsNote}</p>
          ) : undefined)
        }
        preview={{
          title: previewTitle,
          aside: '1 file',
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
                renderPreview(file)
              ) : fallbackPreviewCaption ? (
                <p className="mt-3 text-xs text-muted leading-relaxed">{fallbackPreviewCaption}</p>
              ) : null}
            </>
          ),
        }}
      />
  )
}
