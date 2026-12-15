'use client'

import { FileSpreadsheet } from 'lucide-react'
import OfficeToPdfPage from '@/components/tool/OfficeToPdfPage'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export default function XlsxToPdfPage() {
  return (
    <OfficeToPdfPage
      endpoint="/api/v1/office/xlsx-to-pdf"
      mimeType={XLSX_MIME}
      extension=".xlsx"
      icon={<FileSpreadsheet className="h-5 w-5" />}
      title="Excel to PDF"
      subtitle="Convert Excel spreadsheets (.xlsx) into high-quality PDF files."
      dropzoneText="Drop your Excel spreadsheet (.xlsx) here"
      dropzoneHint="Single .xlsx workbook converts to a print-ready PDF."
      busyMessage="Converting spreadsheet to PDF..."
      doneBody="Your spreadsheet PDF is ready. Click the button below to download."
      settingsNote="No options to tune. Convert the workbook as-is into a high-quality PDF."
      previewTitle="Selected spreadsheet"
      fileTypeLabel="Spreadsheet"
      supportsBatch
      fallbackPreviewCaption="Spreadsheets cannot be previewed in the browser. Verify the name and size above, then convert."
    />
  )
}
