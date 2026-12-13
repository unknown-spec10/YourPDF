'use client'

import { useEffect, useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import ToolShell from '@/components/tool/ToolShell'
import ImageConversionSettings, {
  IMAGE_FORMAT_LABELS,
  type ImageConversionMode,
  type ImageFormat,
} from '@/components/tool/ImageConversionSettings'
import ImageResultGallery from '@/components/tool/ImageResultGallery'
import { useFileJob } from '@/hooks/useFileJob'
import { pdfPageCount, submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY, MAX_RENDER_PAGES } from '@/lib/limits'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { formatPages } from '@/lib/format'

type PdfToImagesArgs = {
  file: File
  mode: ImageConversionMode
  format: ImageFormat
  dpi: number
  quality: number
  pages: string
}

const pdfToImagesSubmitter = ({ file, mode, format, dpi, quality, pages }: PdfToImagesArgs) => {
  const fields: Record<string, string | number> = {
    mode,
    format,
    quality,
    pages,
  }
  if (mode === 'pages') {
    fields.dpi = dpi
  }
  return submitJob('/api/v1/pdf-to-images', buildSingleFileFormData(file, fields))
}

export default function PdfToImagesPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<ImageConversionMode>('pages')
  const [format, setFormat] = useState<ImageFormat>('png')
  const [quality, setQuality] = useState<number>(85)
  const [dpi, setDpi] = useState<number>(150)
  // Sent to the API as the page spec ("all", "1-3, 5").
  const [pages, setPages] = useState<string>('all')
  const [pageCount, setPageCount] = useState<number | null>(null)
  const [countingPages, setCountingPages] = useState(false)

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<PdfToImagesArgs>(pdfToImagesSubmitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({
      file,
      mode,
      format,
      dpi,
      quality,
      pages: pages.trim() || 'all',
    })
  }

  // Page count is read locally with pdfjs-dist (falling back to /api/v1/pdf-info only on error).
  useEffect(() => {
    if (!file) {
      setPageCount(null)
      setCountingPages(false)
      return
    }
    const controller = new AbortController()
    setPageCount(null)
    setCountingPages(true)
    void pdfPageCount(file, controller.signal)
      .then((count) => {
        if (!controller.signal.aborted && count !== null) setPageCount(count)
      })
      .finally(() => {
        if (!controller.signal.aborted) setCountingPages(false)
      })
    return () => {
      controller.abort()
    }
  }, [file])

  const overBudget =
    mode === 'pages' &&
    pages.trim().toLowerCase() === 'all' &&
    pageCount !== null &&
    pageCount > MAX_RENDER_PAGES

  const handleReset = () => {
    setFile(null)
    setPages('all')
    setPageCount(null)
    job.reset()
  }

  const isZip = (job.fileName ?? '').toLowerCase().endsWith('.zip')
  const showQuality = format === 'jpg' || format === 'webp'
  const formatLabel = IMAGE_FORMAT_LABELS[format]

  const metaParts = [
    ...(pageCount !== null ? [formatPages(pageCount)] : []),
    mode === 'extract' ? 'Extract Images' : `${dpi} DPI`,
    formatLabel,
    ...(showQuality ? [`${quality}% quality`] : []),
  ]
  const fileMeta = metaParts.join(' · ')

  return (
    <ToolShell
      icon={<ImageIcon className="h-5 w-5" />}
      title="PDF to Images"
      subtitle="Convert PDF pages or extract embedded images as PNG, JPG, or WebP."
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/pdf-to-images',
        buildFormData: (forFile) => {
          const fields: Record<string, string | number> = {
            mode,
            format,
            quality,
            pages: pages.trim() || 'all',
          }
          if (mode === 'pages') {
            fields.dpi = dpi
          }
          return buildSingleFileFormData(forFile, fields)
        },
        concurrency: BATCH_CONCURRENCY,
        operation: 'images',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={overBudget}
      submitLabel={mode === 'extract' ? 'Extract Images' : 'Convert to Images'}
      dropzoneHint="Convert full pages or extract embedded photos and diagrams, with an in-browser thumbnail gallery."
      busyMessage={
        mode === 'extract' ? 'Extracting embedded images...' : 'Rasterizing PDF pages...'
      }
      doneTitle={mode === 'extract' ? 'Images Extracted!' : 'Conversion Completed!'}
      doneBody={
        isZip
          ? 'Preview and download individual images above, or download the full ZIP archive.'
          : 'Your image file is ready for download.'
      }
      downloadLabel={isZip ? 'Download ZIP' : `Download ${formatLabel}`}
      doneMedia={
        job.resultBlob ? (
          <ImageResultGallery
            blob={job.resultBlob}
            fileName={job.fileName}
            downloadUrl={job.downloadUrl}
            mode={mode}
          />
        ) : undefined
      }
      errorTitle={mode === 'extract' ? 'Extraction Failed' : 'Conversion Failed'}
      settings={
        <ImageConversionSettings
          mode={mode}
          onModeChange={setMode}
          format={format}
          onFormatChange={setFormat}
          quality={quality}
          onQualityChange={setQuality}
          dpi={dpi}
          onDpiChange={setDpi}
          pages={pages}
          onPagesChange={setPages}
          pageCount={pageCount}
          countingPages={countingPages}
          overBudget={overBudget}
        />
      }
      preview={{
        title: '02 — Source preview',
        aside: fileMeta,
        children: (
          <ScrollableRegion variant="pdf" aria-label="Source document preview">
            <PdfFirstPage url={fileUrl} />
            <p className="mt-2.5 text-center text-xs text-muted">
              {mode === 'extract'
                ? 'Extracts deduplicated embedded photos and diagrams into a browsable gallery and ZIP.'
                : 'Renders selected pages into a browsable thumbnail gallery and ZIP archive.'}
            </p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
