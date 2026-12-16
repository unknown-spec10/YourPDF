'use client'

import { Presentation } from 'lucide-react'
import OfficeToPdfPage from '@/components/tool/OfficeToPdfPage'

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

export default function PptxToPdfPage() {
  return (
    <OfficeToPdfPage
      endpoint="/api/v1/office/pptx-to-pdf"
      mimeType={PPTX_MIME}
      extension=".pptx"
      icon={<Presentation className="h-5 w-5" />}
      title="PPT to PDF"
      subtitle="Convert PowerPoint presentations (.pptx) into high-quality PDF files."
      dropzoneText="Drop your PowerPoint presentation (.pptx) here"
      dropzoneHint="Drop one or more .pptx files to convert them into print-ready PDFs."
      busyMessage="Converting slides to PDF..."
      doneBody="Your presentation PDF is ready. Click the button below to download."
      settingsNote="No options to tune. Convert the deck as-is into a high-quality PDF."
      previewTitle="Selected presentation"
      fileTypeLabel="Presentation"
      supportsBatch
      fallbackPreviewCaption="Slide decks cannot be previewed in the browser. Verify the name and size above, then convert."
    />
  )
}
