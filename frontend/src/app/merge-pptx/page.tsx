'use client'

import { Presentation } from 'lucide-react'
import OfficeMergePage from '@/components/tool/OfficeMergePage'

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

export default function MergePptxPage() {
  return (
    <OfficeMergePage
      endpoint="/api/v1/office/merge-pptx"
      mimeType={PPTX_MIME}
      extension=".pptx"
      icon={<Presentation className="h-5 w-5" />}
      itemIcon={<Presentation className="h-4 w-4" />}
      title="Merge PPT Presentations"
      subtitle="Combine multiple PowerPoint presentations (.pptx) into one presentation."
      minFilesError="Please select at least 2 PowerPoint presentations to merge."
      submitItemLabel="PowerPoint presentation"
      submitHint="Add at least one more deck to enable merging."
      dropzoneText="Drop your PowerPoint files here (PPTX)"
      dropzoneHint="Add two or more .pptx decks. Drag to reorder, sort A–Z, or use arrows, then merge."
      busyMessage="Merging presentation files..."
      doneTitle="PowerPoint Presentations Merged!"
      doneBody="Your combined PPTX presentation is ready. Click below to download."
      downloadLabel="Download PPTX"
      settingsText="Top deck merges first. Drag rows, use Sort A-Z / Z-A, or use the arrows to reorder before merging."
    />
  )
}
