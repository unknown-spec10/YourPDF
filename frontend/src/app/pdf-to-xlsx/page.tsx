'use client'

import { Table2 } from 'lucide-react'
import PdfToOfficePage, {
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
import { buildSingleFileFormData } from '@/lib/api'

type SheetMode = 'per_page' | 'single_sheet'

const SHEET_MODE_OPTIONS: ReadonlyArray<PdfToOfficeModeOption<SheetMode>> = [
  {
    value: 'per_page',
    label: 'One sheet per page',
    hint: 'Creates a separate worksheet for each PDF page that contains tables.',
  },
  {
    value: 'single_sheet',
    label: 'Single combined sheet',
    hint: 'Stacks all extracted tables into one worksheet named Combined.',
  },
]

const buildPdfToXlsxFormData = (file: File, sheetMode: SheetMode) =>
  buildSingleFileFormData(file, { sheet_mode: sheetMode })

export default function PdfToXlsxPage() {
  return (
    <PdfToOfficePage<SheetMode>
      endpoint="/api/v1/pdf-to-xlsx"
      buildFormData={buildPdfToXlsxFormData}
      extension=".xlsx"
      icon={<Table2 className="h-5 w-5" />}
      options={SHEET_MODE_OPTIONS}
      defaultMode="per_page"
      title="PDF to Excel"
      subtitle="Extract PDF tables into editable Excel spreadsheets (.xlsx)."
      submitLabel="Convert to Excel"
      dropzoneHint="Source first page shown for confirmation. Works best on digital PDFs with tables."
      busyMessage="Extracting tables to Excel..."
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      settingsHeading="01 — Sheet layout"
      modeGroupLabel="Worksheet Organization"
      settingsNote="If your PDF is a scanned image without selectable text, run OCR PDF first for accurate table extraction."
      previewNote="Tables from every page will be written into your downloadable Excel workbook."
    />
  )
}
