'use client'

import { useMemo, useState } from 'react'
import { FileSpreadsheet } from 'lucide-react'
import OfficeToPdfPage from '@/components/tool/OfficeToPdfPage'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

type Orientation = 'auto' | 'portrait' | 'landscape'
type FitToPage = 'none' | 'fit_columns' | 'fit_sheet'

export default function XlsxToPdfPage() {
  const [orientation, setOrientation] = useState<Orientation>('auto')
  const [fitToPage, setFitToPage] = useState<FitToPage>('none')

  const extraParams = useMemo(
    () => ({ orientation, fit_to_page: fitToPage }),
    [orientation, fitToPage],
  )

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
      extraParams={extraParams}
      hasUnsavedChanges={orientation !== 'auto' || fitToPage !== 'none'}
      onReset={() => {
        setOrientation('auto')
        setFitToPage('none')
      }}
      settings={
        <div className="flex flex-col gap-3">
          <span className="text-[13px] font-semibold">Layout settings</span>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
            <span>Page orientation</span>
            <select
              value={orientation}
              onChange={(event) => setOrientation(event.target.value as Orientation)}
              className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
            >
              <option value="auto">Keep worksheet setting</option>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
            <span>Page scaling</span>
            <select
              value={fitToPage}
              onChange={(event) => setFitToPage(event.target.value as FitToPage)}
              className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
            >
              <option value="none">Keep worksheet setting</option>
              <option value="fit_columns">Fit all columns on one page</option>
              <option value="fit_sheet">Fit entire sheet on one page</option>
            </select>
          </label>

          <p className="text-xs text-muted leading-relaxed">
            Keep worksheet setting converts the workbook as-is using each sheet&apos;s saved
            print setup. Custom orientation or scaling updates only each sheet&apos;s print setup
            while keeping charts, images, styles, themes, and pivot tables unchanged.
          </p>
        </div>
      }
      previewTitle="Selected spreadsheet"
      fileTypeLabel="Spreadsheet"
      supportsBatch
      fallbackPreviewCaption="Spreadsheets cannot be previewed in the browser. Verify the name and size above, then convert."
    />
  )
}
