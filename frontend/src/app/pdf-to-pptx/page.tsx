'use client'

import { Presentation } from 'lucide-react'
import PdfToOfficePage, {
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
import { buildSingleFileFormData } from '@/lib/api'

type SlideMode = 'editable' | 'images'

const SLIDE_MODE_OPTIONS: ReadonlyArray<PdfToOfficeModeOption<SlideMode>> = [
  {
    value: 'editable',
    label: 'Editable text boxes',
    hint: 'Places selectable text boxes and embedded images onto each slide.',
  },
  {
    value: 'images',
    label: 'Slide images',
    hint: 'Renders each PDF page as a pixel-accurate full-slide image.',
  },
]

const buildPdfToPptxFormData = (file: File, mode: SlideMode) =>
  buildSingleFileFormData(file, { mode })

export default function PdfToPptxPage() {
  return (
    <PdfToOfficePage<SlideMode>
      endpoint="/api/v1/pdf-to-pptx"
      buildFormData={buildPdfToPptxFormData}
      extension=".pptx"
      icon={<Presentation className="h-5 w-5" />}
      options={SLIDE_MODE_OPTIONS}
      defaultMode="editable"
      title="PDF to PPT"
      subtitle="Convert PDF presentations into editable PowerPoint (.pptx) slides."
      submitLabel="Convert to PowerPoint"
      dropzoneHint="Source first page shown for confirmation. Every PDF page becomes one slide."
      busyMessage="Building PowerPoint slides..."
      doneBody="Your PowerPoint presentation is ready. Click the button below to download."
      downloadLabel="Download PowerPoint"
      settingsHeading="01 — Slide mode"
      modeGroupLabel="Output Format"
      settingsNote="Editable mode preserves selectable text and embedded graphics; pages without text automatically fall back to crisp slide images."
      previewNote="Slide dimensions match your PDF page size automatically."
    />
  )
}
