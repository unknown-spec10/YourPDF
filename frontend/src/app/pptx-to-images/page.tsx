'use client'

import { Presentation } from 'lucide-react'
import OfficeToImagesPage from '@/components/tool/OfficeToImagesPage'

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

export default function PptxToImagesPage() {
  return (
    <OfficeToImagesPage
      endpoint="/api/v1/office/pptx-to-images"
      mimeType={PPTX_MIME}
      extension=".pptx"
      icon={<Presentation className="h-5 w-5" />}
      title="PPT to Images"
      subtitle="Convert PowerPoint slides (.pptx) into individual PNG, JPG, or WebP images."
      dropzoneText="Drop your PowerPoint presentation (.pptx) here"
      dropzoneHint="Each slide renders to PNG, JPG, or WebP with an in-browser thumbnail gallery and ZIP download."
      busyMessage="Converting PowerPoint slides to images..."
      zipDoneBody="Preview and download individual slide images above, or download the full ZIP archive."
      previewTitle="02 — Source preview"
      fileTypeLabel="Presentation"
      unitLabel="Slides"
      unitPluralLower="slides"
      mediumDpiTarget="slides"
      fallbackPreviewCaption="Slide decks cannot be previewed before conversion."
    />
  )
}
