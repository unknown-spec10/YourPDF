'use client'

import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import type { BatchConfig } from '@/hooks/useBatchJob'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { submitJob } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'

export interface PdfToOfficeModeOption<TMode extends string> {
  value: TMode
  label: string
  hint: string
}

export interface PdfToOfficeDoneOverrideContext {
  file: File | null
  noticeCode: string | null
  onRetry: () => void
  onReset: () => void
}

export interface PdfToOfficeDoneOverride {
  doneTitle?: string
  doneContent?: ReactNode
}

export interface PdfToOfficePageProps<TMode extends string> {
  endpoint: string
  buildFormData: (file: File, mode: TMode) => FormData
  extension: string
  icon: ReactNode
  options: ReadonlyArray<PdfToOfficeModeOption<TMode>>
  defaultMode: TMode
  mode?: TMode
  onModeChange?: (mode: TMode) => void
  title: string
  subtitle: string
  submitLabel: string
  dropzoneHint: string
  busyMessage: string
  doneBody: string
  downloadLabel: string
  settingsHeading: string
  modeGroupLabel: string
  settingsNote?: string
  settingsBeforeMode?: ReactNode
  settingsAfterMode?: ReactNode
  previewNote: string
  file?: File | null
  fileUrl?: string | null
  onFileChange?: (file: File | null) => void
  fileMeta?: string | ((selectedOption: PdfToOfficeModeOption<TMode>) => string)
  submitDisabled?: boolean
  validationError?: string | null
  getDoneOverride?: (
    context: PdfToOfficeDoneOverrideContext,
  ) => PdfToOfficeDoneOverride | null | undefined
  onStateTransition?: () => void
  onReset?: () => void
  onBatchEscalate?: () => void
  onBatchModeChange?: (active: boolean) => void
  hasUnsavedChanges?: boolean
}

type PdfToOfficeArgs<TMode extends string> = {
  file: File
  mode: TMode
}

export function PdfToOfficePage<TMode extends string>({
  endpoint,
  buildFormData,
  extension,
  icon,
  options,
  defaultMode,
  mode: controlledMode,
  onModeChange,
  title,
  subtitle,
  submitLabel,
  dropzoneHint,
  busyMessage,
  doneBody,
  downloadLabel,
  settingsHeading,
  modeGroupLabel,
  settingsNote,
  settingsBeforeMode,
  settingsAfterMode,
  previewNote,
  file: controlledFile,
  fileUrl: controlledFileUrl,
  onFileChange,
  fileMeta,
  submitDisabled,
  validationError,
  getDoneOverride,
  onStateTransition,
  onReset,
  onBatchEscalate,
  onBatchModeChange,
  hasUnsavedChanges,
}: PdfToOfficePageProps<TMode>) {
  const isControlledFile = controlledFile !== undefined
  const isControlledMode = controlledMode !== undefined
  const [internalFile, setInternalFile] = useState<File | null>(null)
  const [internalMode, setInternalMode] = useState<TMode>(defaultMode)
  const [batchActive, setBatchActive] = useState(false)

  const file = isControlledFile ? controlledFile : internalFile
  const mode = isControlledMode ? controlledMode : internalMode
  const internalFileUrl = useObjectUrl(isControlledFile ? null : internalFile)
  const fileUrl = controlledFileUrl !== undefined ? controlledFileUrl : internalFileUrl

  const handleModeChange = (nextMode: TMode) => {
    if (isControlledMode) {
      onModeChange?.(nextMode)
    } else {
      setInternalMode(nextMode)
    }
  }

  const submitter = useCallback(
    ({ file: selectedFile, mode: selectedMode }: PdfToOfficeArgs<TMode>) =>
      submitJob(endpoint, buildFormData(selectedFile, selectedMode)),
    [endpoint, buildFormData],
  )

  const job = useFileJob<PdfToOfficeArgs<TMode>>(submitter)

  const batch = useMemo<BatchConfig>(
    () => ({
      endpoint,
      buildFormData: (forFile) => buildFormData(forFile, mode),
      concurrency: BATCH_CONCURRENCY,
      operation: 'converted',
    }),
    [endpoint, buildFormData, mode],
  )

  const selectedOption = options.find((opt) => opt.value === mode) ?? options[0]
  const resolvedFileMeta =
    typeof fileMeta === 'function'
      ? fileMeta(selectedOption)
      : (fileMeta ?? `${selectedOption.label} · ${extension}`)

  const handleFileAccepted = (nextFile: File | null) => {
    onStateTransition?.()
    if (isControlledFile) {
      onFileChange?.(nextFile)
    } else {
      setInternalFile(nextFile)
    }
  }

  const handleSubmit = async () => {
    if (!file || submitDisabled) return
    onStateTransition?.()
    await job.submit({ file, mode })
  }

  const handleRetry = () => {
    onStateTransition?.()
    job.reset()
  }

  const handleBatchModeChange = useCallback(
    (active: boolean) => {
      setBatchActive(active)
      onBatchModeChange?.(active)
    },
    [onBatchModeChange],
  )

  const handleReset = () => {
    if (isControlledFile) {
      onFileChange?.(null)
    } else {
      setInternalFile(null)
    }
    handleBatchModeChange(false)
    handleModeChange(defaultMode)
    onReset?.()
    onStateTransition?.()
    job.reset()
  }

  const handleBatchEscalate = () => {
    if (isControlledFile) {
      if (onBatchEscalate) {
        onBatchEscalate()
      } else {
        onFileChange?.(null)
      }
    } else {
      setInternalFile(null)
      onBatchEscalate?.()
    }
    onStateTransition?.()
    job.reset()
  }
  const resolvedHasUnsavedChanges =
    (Boolean(file) || batchActive) && (mode !== defaultMode || Boolean(hasUnsavedChanges))

  const doneOverride = getDoneOverride?.({
    file,
    noticeCode: job.noticeCode,
    onRetry: handleRetry,
    onReset: handleReset,
  })

  return (
    <ToolShell
      icon={icon}
      title={title}
      subtitle={subtitle}
      file={file}
      onFileAccepted={handleFileAccepted}
      supportsBatch
      batch={batch}
      onBatchEscalate={handleBatchEscalate}
      onReset={handleReset}
      onRetry={handleRetry}
      onBatchModeChange={handleBatchModeChange}
      hasUnsavedChanges={resolvedHasUnsavedChanges}
      fileMeta={resolvedFileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={submitDisabled}
      submitLabel={submitLabel}
      validationError={validationError}
      dropzoneHint={dropzoneHint}
      busyMessage={busyMessage}
      doneTitle={doneOverride?.doneTitle ?? 'Conversion Done!'}
      doneBody={doneBody}
      doneContent={doneOverride?.doneContent}
      downloadLabel={downloadLabel}
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-4 min-w-0">
          <span className="text-[13px] font-semibold">{settingsHeading}</span>

          {settingsBeforeMode}

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              {modeGroupLabel}
            </span>
            <div
              role="group"
              aria-label={modeGroupLabel}
              className="grid grid-cols-1 gap-1.5"
            >
              {options.map((option) => {
                const active = mode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleModeChange(option.value)}
                    className={`rounded-lg border px-3 py-2.5 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer ${
                      active
                        ? 'border-accent bg-accent-subtle text-foreground'
                        : 'border-border bg-surface text-muted hover:text-foreground'
                    }`}
                  >
                    <span className="block text-xs font-semibold text-foreground">
                      {option.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-muted">
                      {option.hint}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {settingsAfterMode}

          {settingsNote ? (
            <p className="text-xs text-muted leading-relaxed">{settingsNote}</p>
          ) : null}
        </div>
      }
      preview={{
        title: '02 — Source preview',
        aside: `page 1 → ${extension}`,
        children: (
          <ScrollableRegion variant="pdf" aria-label="Source document preview">
            <PdfFirstPage url={fileUrl} />
            <p className="mt-2.5 text-center text-xs text-muted">{previewNote}</p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}

export default PdfToOfficePage
