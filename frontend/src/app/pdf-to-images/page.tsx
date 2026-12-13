'use client'

import { useEffect, useState } from 'react'
import { Image as ImageIcon, Settings } from 'lucide-react'
import ToolShell from '@/components/tool/ToolShell'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ImageResultGallery from '@/components/tool/ImageResultGallery'
import { useFileJob } from '@/hooks/useFileJob'
import { pdfPageCount, submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY, MAX_RENDER_PAGES, MAX_SOURCE_PAGES } from '@/lib/limits'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { formatPages } from '@/lib/format'

type ConversionMode = 'pages' | 'extract'
type ImageFormat = 'png' | 'jpg' | 'webp'

type PdfToImagesArgs = {
  file: File
  mode: ConversionMode
  format: ImageFormat
  dpi: number
  quality: number
  pages: string
}

const FORMAT_LABELS: Record<ImageFormat, string> = {
  png: 'PNG',
  jpg: 'JPG',
  webp: 'WebP',
}

const QUALITY_PRESETS = [
  { label: 'Normal (75)', value: 75 },
  { label: 'High (90)', value: 90 },
] as const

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
  const [mode, setMode] = useState<ConversionMode>('pages')
  const [format, setFormat] = useState<ImageFormat>('png')
  const [quality, setQuality] = useState<number>(85)
  const [dpi, setDpi] = useState<number>(150)
  // Sent to the API as the page spec ("all", "1-3, 5").
  const [pages, setPages] = useState<string>('all')
  const [pageCount, setPageCount] = useState<number | null>(null)
  const [countingPages, setCountingPages] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(true)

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
  const formatLabel = FORMAT_LABELS[format]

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
        <div>
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer"
          >
            <Settings className="h-4 w-4" />
            <span>01 — Image conversion settings</span>
          </button>

          {showAdvanced && (
            <div className="animate-disclosure-enter mt-2.5 rounded-xl bg-background border border-border p-3 flex flex-col gap-3.5">
              <SegmentedControl
                label="Conversion Mode"
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'pages', label: 'Pages to Images' },
                  { value: 'extract', label: 'Extract Images' },
                ]}
              />

              <SegmentedControl
                label="Output Format"
                value={format}
                onChange={setFormat}
                groupClassName="grid grid-cols-3 gap-2"
                options={[
                  { value: 'png', label: 'PNG' },
                  { value: 'jpg', label: 'JPG' },
                  { value: 'webp', label: 'WebP' },
                ]}
              />

              {showQuality && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="image-quality-slider" className="text-[13px] font-semibold">
                      Quality
                    </label>
                    <span className="font-mono text-xs tabular-nums text-accent-text">
                      {quality}%
                    </span>
                  </div>
                  <input
                    id="image-quality-slider"
                    type="range"
                    min={50}
                    max={100}
                    value={quality}
                    onChange={(event) => setQuality(Number(event.target.value))}
                    aria-label="Image quality"
                    className="w-full accent-accent cursor-pointer"
                  />
                  <div className="flex items-center gap-2">
                    {QUALITY_PRESETS.map((preset) => (
                      <button
                        key={preset.value}
                        type="button"
                        aria-pressed={quality === preset.value}
                        onClick={() => setQuality(preset.value)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-mono border transition-colors cursor-pointer ${
                          quality === preset.value
                            ? 'bg-accent/10 border-accent text-accent-text'
                            : 'border-border text-muted hover:text-foreground hover:border-accent/50'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <span className="text-[13px] font-semibold flex justify-between gap-2">
                  <span>Pages</span>
                  <span className="text-muted font-mono tabular-nums text-xs">
                    {countingPages
                      ? 'counting…'
                      : pageCount !== null
                        ? formatPages(pageCount)
                        : mode === 'extract'
                          ? `up to ${MAX_SOURCE_PAGES} per job`
                          : `up to ${MAX_RENDER_PAGES} per job`}
                  </span>
                </span>
                <input
                  type="text"
                  value={pages}
                  onChange={(event) => setPages(event.target.value)}
                  placeholder="all"
                  aria-label="Pages to render"
                  className="h-10 w-full rounded-lg border border-input-border bg-transparent px-3 font-mono text-[13px] outline-none transition-colors focus:border-accent"
                />
                <span className="text-xs text-muted leading-relaxed">
                  <code>all</code>, or a range like <code>1-3, 5</code>.{' '}
                  {mode === 'extract'
                    ? `Scans up to ${MAX_SOURCE_PAGES} pages per job.`
                    : `Renders up to ${MAX_RENDER_PAGES} pages per job.`}
                </span>
                {overBudget && (
                  <span className="text-xs font-semibold text-danger">
                    This PDF has {pageCount} pages. Pick a range of {MAX_RENDER_PAGES} or fewer.
                  </span>
                )}
              </div>

              {mode === 'pages' && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[13px] font-semibold flex justify-between gap-2">
                    <span>Resolution (DPI)</span>
                    <span className="text-accent-text font-mono tabular-nums">{dpi} DPI</span>
                  </span>
                  <div className="grid grid-cols-4 gap-2">
                    {([100, 150, 200, 300] as const).map((resolution) => (
                      <button
                        key={resolution}
                        type="button"
                        aria-pressed={dpi === resolution}
                        onClick={() => setDpi(resolution)}
                        className={`py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
                          dpi === resolution
                            ? 'bg-accent/10 border-accent text-accent-text'
                            : 'border-border hover:border-accent/50'
                        }`}
                      >
                        {resolution}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-muted leading-relaxed">
                    {dpi <= 100 && 'Low: Smallest ZIP size, lower image quality.'}
                    {dpi === 150 &&
                      'Medium: Balanced size and quality. Recommended for documents.'}
                    {dpi === 200 && 'High: Detailed image rendering. Larger file size.'}
                    {dpi === 300 && 'Super High: High resolution print standard. Large file size.'}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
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
