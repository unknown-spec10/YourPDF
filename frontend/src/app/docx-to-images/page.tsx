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
      subtitle="Convert your Word document (.docx) pages into clean PNG, JPG, or WebP files."
      dropzoneText="Drop your Word document (.docx) here"
      dropzoneHint="Each page renders to PNG, JPG, or WebP with an in-browser thumbnail gallery and ZIP download."
      busyMessage="Converting Word pages to images..."
      zipDoneBody="Preview and download individual page images above, or download the full ZIP archive."
      previewTitle="02 — Source preview"
      fileTypeLabel="Word document"
      unitLabel="Pages"
      unitPluralLower="pages"
      mediumDpiTarget="documents"
      renderPreview={({ file, formatLabel, dpi }) => (
        <DocxPreview
          source={file}
          className="mt-3"
          loadingLabel="Rendering document preview…"
          unavailableText="Live preview unavailable for this file. Verify the name and size above to continue."
          caption={`Live preview rendered from document text. Converted pages open in an in-browser gallery and ZIP archive (${formatLabel} at ${dpi} DPI).`}
        />
      )}
    />
  )
}
