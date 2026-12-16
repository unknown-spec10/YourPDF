'use client'

import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import OfficeToPdfPage from '@/components/tool/OfficeToPdfPage'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export default function DocxToPdfPage() {
  return (
    <OfficeToPdfPage
      endpoint="/api/v1/docx-to-pdf"
      mimeType={DOCX_MIME}
      extension=".docx"
      icon={<FileText className="h-5 w-5" />}
      title="Word to PDF"
      subtitle="Convert Microsoft Word (.docx) documents into high-quality PDFs."
      dropzoneText="Drop your Word document (.docx) here"
      dropzoneHint="Drop one or more .docx files to convert them into print-ready PDFs."
      busyMessage="Converting document to PDF..."
      doneBody="Your PDF file is ready. Click the button below to download."
      settingsNote="No options to tune. Convert the document as-is into a high-quality PDF."
      previewTitle="Selected document"
      fileTypeLabel="Word document"
      supportsBatch
      renderPreview={(file) => (
        <DocxPreview
          source={file}
          unavailableText="Live preview unavailable for this file. Verify the name and size above, then convert."
          caption="Live preview rendered from the document text. Formatting may differ slightly from the converted PDF."
        />
      )}
    />
  )
}
