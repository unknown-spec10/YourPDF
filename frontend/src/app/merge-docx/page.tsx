'use client'

import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import OfficeMergePage from '@/components/tool/OfficeMergePage'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export default function MergeDocxPage() {
  return (
    <OfficeMergePage
      endpoint="/api/v1/office/merge-docx"
      mimeType={DOCX_MIME}
      extension=".docx"
      icon={<FileText className="h-5 w-5" />}
      itemIcon={<FileText className="h-4 w-4" />}
      title="Merge Word Documents"
      subtitle="Combine multiple Word documents (.docx) into one file in seconds."
      minFilesError="Please select at least 2 Word documents to merge."
      submitItemLabel="Word Document"
      submitHint="Add at least one more file to enable merging."
      dropzoneText="Drop your Word files here (DOCX)"
      dropzoneHint="Add two or more .docx files. Drag to reorder, sort A–Z, or use arrows, then merge."
      busyMessage="Merging documents..."
      doneTitle="Word Documents Merged!"
      doneBody="Your combined DOCX file is ready. Click below to download."
      downloadLabel="Download DOCX"
      settingsText="Top entry merges first. Drag rows, use Sort A-Z / Z-A, or use the arrows to reorder before merging."
      renderItemPreview={(file) => (
        <DocxPreview
          source={file}
          variant="compact"
          loadingLabel="Rendering preview…"
          unavailableText="Live preview unavailable for this file."
        />
      )}
    />
  )
}
