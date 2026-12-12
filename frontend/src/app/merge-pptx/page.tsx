'use client'

import { useState } from 'react'
import { Presentation } from 'lucide-react'
import ReorderControls from '@/components/tool/ReorderControls'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useOrderedList } from '@/hooks/useOrderedList'
import { buildMultiFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

const mergePptxSubmitter = (files: File[]) =>
  submitJob('/api/v1/office/merge-pptx', buildMultiFileFormData(files))

export default function MergePptxPage() {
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

  const job = useFileJob<File[]>(mergePptxSubmitter)
  const canMerge = files.length >= 2

  const handleSubmit = async () => {
    setFormError(null)
    if (!canMerge) {
      setFormError('Please select at least 2 PowerPoint presentations to merge.')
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
      icon={<Presentation className="h-5 w-5" />}
      title="Merge PPT Presentations"
      subtitle="Combine multiple PowerPoint presentations (.pptx) into one presentation."
      accept={{ [PPTX_MIME]: ['.pptx'] }}
      replaceAccept={`.pptx,${PPTX_MIME}`}
      files={files}
      onFilesAccepted={appendFiles}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`top merges first · ${MAX_TOTAL_UPLOAD_MB} MB total`}
      job={job}
      validationError={formError}
      onSubmit={handleSubmit}
      submitLabel={`Merge ${files.length} PowerPoint presentation${files.length === 1 ? '' : 's'}`}
      submitDisabled={!canMerge}
      submitHint={canMerge ? undefined : 'Add at least one more deck to enable merging.'}
      dropzoneText="Drop your PowerPoint files here (PPTX)"
      dropzoneHint="Add two or more .pptx decks. Arrange the order, then merge."
      busyMessage="Merging presentation files..."
      doneTitle="PowerPoint Presentations Merged!"
      doneBody="Your combined PPTX presentation is ready. Click below to download."
      downloadLabel="Download PPTX"
      errorTitle="Merge Failed"
      settings={
        <p className="text-xs text-muted leading-relaxed">
          Top deck merges first. Use the arrows to reorder before merging.
        </p>
      }
      preview={{
        title: 'Merge order',
        aside: `${files.length} file${files.length === 1 ? '' : 's'}`,
        children: (
          <div className="flex flex-col gap-2 min-w-0">
            {fileEntries.map(({ key, item: file }, index) => (
              <div
                key={key}
                className="flex items-center gap-2.5 min-w-0 rounded-lg border border-border bg-background p-2.5"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent-text text-xs font-bold tabular-nums">
                  {index + 1}
                </span>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-muted">
                  <Presentation className="h-4 w-4" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="truncate text-sm font-semibold tracking-tight">{file.name}</p>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">{formatBytes(file.size)}</p>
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
              </div>
            ))}
          </div>
        ),
      }}
    />
  )
}
