'use client'

import { useCallback, useState } from 'react'
import { Presentation } from 'lucide-react'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import PageRangeInput from '@/components/tool/PageRangeInput'
import PdfToOfficePage, {
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { usePdfPageRange } from '@/hooks/usePdfPageRange'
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

export default function PdfToPptxPage() {
  const ocr = useInlineOcrOptions()
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<SlideMode>('editable')
  const [pages, setPages] = useState('all')

  const fileUrl = useObjectUrl(file)
  const {
    pageCount,
    countingPages,
    effectivePages,
    pagesError,
    pageCountError,
  } = usePdfPageRange({
    file,
    fileUrl,
    pages,
    treatNullCountAsCounting: true,
  })

  const isEditable = mode === 'editable'
  const isAllPages = effectivePages.toLowerCase() === 'all'
  const ocrSummary = ocr.formatSummary()

  const buildPdfToPptxFormData = useCallback(
    (targetFile: File, slideMode: SlideMode) =>
      buildSingleFileFormData(
        targetFile,
        slideMode === 'editable'
          ? {
              pages: effectivePages,
              mode: slideMode,
              language: ocr.submissionFields.language,
              ocr_mode: ocr.submissionFields.ocrMode,
              preprocess: ocr.submissionFields.preprocess,
            }
          : {
              pages: effectivePages,
              mode: slideMode,
            },
      ),
    [effectivePages, ocr.submissionFields],
  )

  const handleFileChange = (nextFile: File | null) => {
    setFile(nextFile)
    setPages('all')
  }

  const handleReset = () => {
    setPages('all')
    setMode('editable')
    ocr.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
  }

  return (
    <PdfToOfficePage<SlideMode>
      endpoint="/api/v1/pdf-to-pptx"
      buildFormData={buildPdfToPptxFormData}
      extension=".pptx"
      icon={<Presentation className="h-5 w-5" />}
      options={SLIDE_MODE_OPTIONS}
      defaultMode="editable"
      mode={mode}
      onModeChange={setMode}
      title="PDF to PPT"
      subtitle="Convert PDF presentations into editable PowerPoint (.pptx) slides."
      file={file}
      fileUrl={fileUrl}
      onFileChange={handleFileChange}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      hasUnsavedChanges={effectivePages.toLowerCase() !== 'all' || ocr.hasChanges}
      fileMeta={(selectedOption) =>
        `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${selectedOption.label}${
          selectedOption.value === 'editable' ? ` · ${ocrSummary}` : ''
        }`
      }
      submitDisabled={
        Boolean(pagesError) ||
        countingPages ||
        (Boolean(file) && pageCount === null) ||
        (isEditable && ocr.missingLanguage)
      }
      submitLabel="Convert to PowerPoint"
      validationError={(isEditable ? ocr.validationError : null) ?? (file ? pageCountError : null)}
      dropzoneHint="Source first page shown for confirmation. Scanned slides are OCR'd automatically in Editable + Auto mode."
      busyMessage="Building PowerPoint slides..."
      doneBody="Your PowerPoint presentation is ready. Click the button below to download."
      downloadLabel="Download PowerPoint"
      settingsHeading="01 — Slide & OCR"
      modeGroupLabel="Output Format"
      settingsBeforeMode={
        <PageRangeInput
          value={pages}
          onChange={setPages}
          pageCount={pageCount}
          countingPages={countingPages}
          error={pagesError}
        />
      }
      settingsAfterMode={
        <InlineOcrSettings
          options={ocr}
          languageInputId="pdf-to-pptx-language-search"
          disabled={!isEditable}
        />
      }
      previewNote={
        isAllPages
          ? 'Slides from all pages will be written into your downloadable PowerPoint file.'
          : `Slides from pages ${effectivePages} will be written into your downloadable PowerPoint file.`
      }
    />
  )
}
