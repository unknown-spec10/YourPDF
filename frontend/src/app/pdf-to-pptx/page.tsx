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
import { MAX_RENDER_PAGES, MAX_SOURCE_PAGES } from '@/lib/limits'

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
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const [mode, setMode] = useState<SlideMode>('editable')
  const [pages, setPages] = useState('all')
  const isEditable = mode === 'editable'
  const ocr = useInlineOcrOptions({ enabled: (Boolean(file) || batchActive) && isEditable })
  const maxPages =
    mode === 'images' || ocr.ocrMode === 'always'
      ? MAX_RENDER_PAGES
      : MAX_SOURCE_PAGES
  const pageRangeLimitHint =
    mode === 'images'
      ? `Slide images mode is limited to ${MAX_RENDER_PAGES} pages per job.`
      : ocr.ocrMode === 'always'
        ? `Always OCR mode is limited to ${MAX_RENDER_PAGES} pages per job.`
        : undefined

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
    maxPages,
    treatNullCountAsCounting: true,
  })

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
      onBatchModeChange={setBatchActive}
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
          maxPages={maxPages}
          limitHint={pageRangeLimitHint}
        />
      }
      settingsAfterMode={
        <InlineOcrSettings
          options={ocr}
          languageInputId="pdf-to-pptx-language-search"
          disabled={!isEditable}
          disabledReason="OCR settings apply only to Editable text boxes mode."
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
