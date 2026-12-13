'use client'

import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import ReorderControls from '@/components/tool/ReorderControls'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useOrderedList } from '@/hooks/useOrderedList'
import { buildMultiFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'

export interface OfficeMergePageProps {
  endpoint: string
  mimeType: string
  extension: string
  icon: ReactNode
  itemIcon: ReactNode
  title: string
  subtitle: string
  minFilesError: string
  submitItemLabel: string
  submitHint: string
  dropzoneText: string
  dropzoneHint: string
  busyMessage: string
  doneTitle: string
  doneBody: string
  downloadLabel: string
  settingsText: string
  renderItemPreview?: (file: File) => ReactNode
}

export default function OfficeMergePage({
  endpoint,
  mimeType,
  extension,
  icon,
  itemIcon,
  title,
  subtitle,
  minFilesError,
  submitItemLabel,
  submitHint,
  dropzoneText,
  dropzoneHint,
  busyMessage,
  doneTitle,
  doneBody,
  downloadLabel,
  settingsText,
  renderItemPreview,
}: OfficeMergePageProps) {
  const {
    entries: fileEntries,
    items: files,
    append: appendFiles,
    moveUp: moveFileUp,
    moveDown: moveFileDown,
    remove: removeFile,
    reset: resetFiles,
  } = useOrderedList<File>()
  const [formError, setFormError] = useState<string | null>(null)

  const accept = useMemo(() => ({ [mimeType]: [extension] }), [mimeType, extension])

  const submitter = useCallback(
    (selectedFiles: File[]) => submitJob(endpoint, buildMultiFileFormData(selectedFiles)),
    [endpoint],
  )

  const job = useFileJob<File[]>(submitter)
  const canMerge = files.length >= 2

  const handleSubmit = async () => {
    setFormError(null)
    if (!canMerge) {
      setFormError(minFilesError)
      return
    }
    await job.submit(files)
  }

  const handleReset = () => {
    resetFiles()
    setFormError(null)
    job.reset()
  }

  return (
    <ToolShell
      icon={icon}
      title={title}
      subtitle={subtitle}
      accept={accept}
      replaceAccept={`${extension},${mimeType}`}
      files={files}
      onFilesAccepted={appendFiles}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`top merges first · ${MAX_TOTAL_UPLOAD_MB} MB total`}
      job={job}
      validationError={formError}
      onSubmit={handleSubmit}
      submitLabel={`Merge ${files.length} ${submitItemLabel}${files.length === 1 ? '' : 's'}`}
      submitDisabled={!canMerge}
      submitHint={canMerge ? undefined : submitHint}
      dropzoneText={dropzoneText}
      dropzoneHint={dropzoneHint}
      busyMessage={busyMessage}
      doneTitle={doneTitle}
      doneBody={doneBody}
      downloadLabel={downloadLabel}
      errorTitle="Merge Failed"
      settings={<p className="text-xs text-muted leading-relaxed">{settingsText}</p>}
      preview={{
        title: 'Merge order',
        aside: `${files.length} file${files.length === 1 ? '' : 's'}`,
        children: (
          <div className="flex flex-col gap-2 min-w-0">
            {fileEntries.map(({ key, item: file }, index) => {
              const rowContent = (
                <>
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent-text text-xs font-bold tabular-nums">
                    {index + 1}
                  </span>
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-muted">
                    {itemIcon}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="truncate text-sm font-semibold tracking-tight">{file.name}</p>
                    <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
                      {formatBytes(file.size)}
                    </p>
                  </div>
                  <ReorderControls
                    index={index}
                    count={fileEntries.length}
                    onMoveUp={() => moveFileUp(index)}
                    onMoveDown={() => moveFileDown(index)}
                    onRemove={() => removeFile(index)}
                    moveUpLabel={`Move ${file.name} up`}
                    moveDownLabel={`Move ${file.name} down`}
                    removeLabel={`Remove ${file.name}`}
                    removeTitle="Remove file"
                  />
                </>
              )

              if (renderItemPreview) {
                return (
                  <div
                    key={key}
                    className="flex flex-col gap-2.5 min-w-0 rounded-lg border border-border bg-background p-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">{rowContent}</div>
                    {renderItemPreview(file)}
                  </div>
                )
              }

              return (
                <div
                  key={key}
                  className="flex items-center gap-2.5 min-w-0 rounded-lg border border-border bg-background p-2.5"
                >
                  {rowContent}
                </div>
              )
            })}
          </div>
        ),
      }}
    />
  )
}
