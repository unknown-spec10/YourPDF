'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import ReorderControls from '@/components/tool/ReorderControls'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useOrderedList } from '@/hooks/useOrderedList'
import { buildMultiFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const mergeDocxSubmitter = (files: File[]) =>
  submitJob('/api/v1/office/merge-docx', buildMultiFileFormData(files))

export default function MergeDocxPage() {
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

  const job = useFileJob<File[]>(mergeDocxSubmitter)
  const canMerge = files.length >= 2

  const handleSubmit = async () => {
    setFormError(null)
    if (!canMerge) {
      setFormError('Please select at least 2 Word documents to merge.')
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
      icon={<FileText className="h-5 w-5" />}
      title="Merge Word Documents"
      subtitle="Combine multiple Word documents (.docx) into one file in seconds."
      accept={{ [DOCX_MIME]: ['.docx'] }}
      replaceAccept={`.docx,${DOCX_MIME}`}
      files={files}
      onFilesAccepted={appendFiles}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`top merges first · ${MAX_TOTAL_UPLOAD_MB} MB total`}
      job={job}
      validationError={formError}
      onSubmit={handleSubmit}
      submitLabel={`Merge ${files.length} Word Document${files.length === 1 ? '' : 's'}`}
      submitDisabled={!canMerge}
      submitHint={canMerge ? undefined : 'Add at least one more file to enable merging.'}
      dropzoneText="Drop your Word files here (DOCX)"
      dropzoneHint="Add two or more .docx files. Arrange the order, then merge."
      busyMessage="Merging documents..."
      doneTitle="Word Documents Merged!"
      doneBody="Your combined DOCX file is ready. Click below to download."
      downloadLabel="Download DOCX"
      errorTitle="Merge Failed"
      settings={
        <p className="text-xs text-muted leading-relaxed">
          Top entry merges first. Use the arrows to reorder before merging.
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
                className="flex flex-col gap-2.5 min-w-0 rounded-lg border border-border bg-background p-2.5"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent-text text-xs font-bold tabular-nums">
                    {index + 1}
                  </span>
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-muted">
                    <FileText className="h-4 w-4" />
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
                <DocxPreview
                  source={file}
                  variant="compact"
                  loadingLabel="Rendering preview…"
                  unavailableText="Live preview unavailable for this file."
                />
              </div>
            ))}
          </div>
        ),
      }}
    />
  )
}
