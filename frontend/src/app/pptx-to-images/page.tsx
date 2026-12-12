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
      subtitle="Convert PowerPoint slides (.pptx) into individual PNG or JPG images."
      dropzoneText="Drop your PowerPoint presentation (.pptx) here"
      dropzoneHint="Each slide renders to an image and downloads as a ZIP archive."
      busyMessage="Rasterizing PowerPoint slides..."
      zipDoneBody="Your ZIP archive containing slide images is ready."
      previewTitle="Selected presentation"
      fileTypeLabel="Presentation"
      unitLabel="Slides"
      unitPluralLower="slides"
      mediumDpiTarget="slides"
      fallbackPreviewCaption="Slide decks cannot be previewed in the browser."
    />
  )
}
