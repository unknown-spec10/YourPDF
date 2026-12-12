'use client'

import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import OfficeToImagesPage from '@/components/tool/OfficeToImagesPage'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export default function DocxToImagesPage() {
  return (
    <OfficeToImagesPage
      endpoint="/api/v1/office/docx-to-images"
      mimeType={DOCX_MIME}
      extension=".docx"
      icon={<FileText className="h-5 w-5" />}
      title="Word to Images"
      subtitle="Convert your Word document (.docx) pages into clean PNG or JPG files."
      dropzoneText="Drop your Word document (.docx) here"
      dropzoneHint="Each page renders to an image and downloads as a ZIP archive."
      busyMessage="Rasterizing Word pages..."
      zipDoneBody="Your ZIP archive containing page images is ready."
      previewTitle="Selected document"
      fileTypeLabel="Word document"
      unitLabel="Pages"
      unitPluralLower="pages"
      mediumDpiTarget="documents"
      renderPreview={({ file, format, dpi }) => (
        <DocxPreview
          source={file}
          className="mt-3"
          loadingLabel="Rendering document preview…"
          unavailableText="Live preview unavailable for this file. Verify the name and size above to continue."
          caption={`Live preview rendered from the document text. Output is a ZIP of ${format.toUpperCase()} images at ${dpi} DPI.`}
        />
      )}
    />
  )
}
