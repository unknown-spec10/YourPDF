'use client'

import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import { GripVertical } from 'lucide-react'
import OrderedListToolbar, { compareFileNames } from '@/components/tool/OrderedListToolbar'
import ReorderControls from '@/components/tool/ReorderControls'
import ToolShell from '@/components/tool/ToolShell'
import { useDragReorder } from '@/hooks/useDragReorder'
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
    move: moveFile,
    moveUp: moveFileUp,
    moveDown: moveFileDown,
    sortBy: sortFilesBy,
    remove: removeFile,
    reset: resetFiles,
  } = useOrderedList<File>()
  const [formError, setFormError] = useState<string | null>(null)
  const { dragIndex, dragOverIndex, getItemProps } = useDragReorder(moveFile)

  const accept = useMemo(() => ({ [mimeType]: [extension] }), [mimeType, extension])

  const submitter = useCallback(
    (selectedFiles: File[]) => submitJob(endpoint, buildMultiFileFormData(selectedFiles)),
    [endpoint],
  )

  const handleSortAsc = useCallback(() => {
    sortFilesBy((a, b) => compareFileNames(a.name, b.name))
  }, [sortFilesBy])

  const handleSortDesc = useCallback(() => {
    sortFilesBy((a, b) => compareFileNames(b.name, a.name))
  }, [sortFilesBy])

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
      hasUnsavedChanges={files.length > 0 && !job.isDone}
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
            <OrderedListToolbar
              count={fileEntries.length}
              onSortAsc={handleSortAsc}
              onSortDesc={handleSortDesc}
            />
            {fileEntries.map(({ key, item: file }, index) => {
              const isDragging = dragIndex === index
              const isDragTarget = dragOverIndex === index
              const dragClasses = `${
                isDragTarget
                  ? 'border-accent ring-2 ring-accent/25'
                  : 'border-border hover:bg-surface-2/40'
              } ${isDragging ? 'opacity-60 cursor-grabbing' : 'cursor-grab'}`

              const rowContent = (
                <>
                  <span
                    aria-hidden="true"
                    className={`shrink-0 transition-colors ${
                      isDragTarget || isDragging
                        ? 'text-accent cursor-grabbing'
                        : 'text-muted/70 cursor-grab'
                    }`}
                  >
                    <GripVertical className="h-4 w-4" aria-hidden="true" />
                  </span>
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
                    {...getItemProps(index)}
                    data-testid={`office-merge-row-${index}`}
                    className={`flex flex-col gap-2.5 min-w-0 rounded-lg border bg-background p-2.5 transition-colors select-none ${dragClasses}`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">{rowContent}</div>
                    {renderItemPreview(file)}
                  </div>
                )
              }

              return (
                <div
                  key={key}
                  {...getItemProps(index)}
                  data-testid={`office-merge-row-${index}`}
                  className={`flex items-center gap-2.5 min-w-0 rounded-lg border bg-background p-2.5 transition-colors select-none ${dragClasses}`}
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
