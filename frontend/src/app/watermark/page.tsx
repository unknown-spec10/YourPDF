'use client'

import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { Type, Settings, ZoomIn } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ResultCompare from '@/components/compare/ResultCompare'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { formatBytes, formatPages, pluralize } from '@/lib/format'
import { pdfPageCount, submitJob, buildSingleFileFormData } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { PREVIEW_PANE_CLASS } from '@/components/tool/PreviewPane'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type WatermarkArgs = { file: File; text: string; color: string; opacity: number; rotation: number; font_size: number; pages: string }

// The backend draws the mark at `font_size` points on the page's own size, so in the output
// N pt is N / page-width of the page. The preview only knows its frame's width, not the PDF's
// point width, so it anchors the ratio to Letter (612 pt): exact for Letter, ~3% off for A4,
// and a landscape page is already letterboxed by the frame. Long text is also shrunk
// server-side to fit, which this live overlay cannot mirror.
const WATERMARK_PAGE_WIDTH_PT = 612

const previewFontSize = (pt: number) => `${((pt / WATERMARK_PAGE_WIDTH_PT) * 100).toFixed(3)}cqw`

const watermarkSubmitter = ({ file, text, color, opacity, rotation, font_size, pages }: WatermarkArgs) =>
  submitJob('/api/watermark', buildSingleFileFormData(file, { text, color, opacity, rotation, font_size, pages }))

export default function WatermarkPage() {
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [color, setColor] = useState('gray')
  const [opacity, setOpacity] = useState(0.3)
  const [rotation, setRotation] = useState(45)
  const [fontSize, setFontSize] = useState(48)
  const [pages, setPages] = useState('all')
  const [numPages, setNumPages] = useState<number | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const fileUrl = useObjectUrl(file)
  const [isZoomOpen, setIsZoomOpen] = useState(false)

  // Page count is advisory: the server validates the real selection.
  useEffect(() => {
    if (!file) {
      setNumPages(null)
      return
    }
    let alive = true
    void pdfPageCount(file).then((count) => {
      if (alive && count !== null) setNumPages(count)
    })
    return () => {
      alive = false
    }
  }, [file])

  // One parser drives the preview, the submit gate and the error copy. The previous local
  // parser swapped min/max, so a reversed range like 5-3 previewed as valid and then 400'd.
  const pagesTrimmed = pages.trim()
  const isPagesAll = pagesTrimmed.toLowerCase() === 'all'
  const parsedPages = parsePageSpec(pagesTrimmed, numPages ?? undefined)
  const selectedPages = new Set(parsedPages.pages)
  const pagesValid = numPages === null ? true : parsedPages.valid
  const pagesInvalid = numPages !== null && pagesTrimmed !== '' && !pagesValid
  const pagesErrorMessage = pagesInvalid
    ? (parsedPages.error ??
        `No valid pages selected. Check the range against this file's ${pluralize(numPages, 'page')}.`)
    : ''

  const job = useFileJob<WatermarkArgs>(watermarkSubmitter)
  const { submit, reset, isDone, downloadUrl } = job

  const [formError, setFormError] = useState<string | null>(null)


  const handleSubmit = async () => {
    setFormError(null)
    if (!file || !text) return
    if (!pages.trim()) {
      setFormError('Please enter pages to stamp (e.g. all or 1-3, 5).')
      return
    }
    if (numPages !== null && !pagesValid) {
      setFormError('Pages range is invalid or out of range for this file.')
      return
    }
    await submit({ file, text, color, opacity, rotation, font_size: fontSize, pages: pages.trim() || 'all' })
  }

  const handleReset = () => {
    setFile(null)
    setText('')
    setColor('gray')
    setOpacity(0.3)
    setRotation(45)
    setFontSize(48)
    setPages('all')
    setNumPages(null)
    setIsZoomOpen(false)
    setIsPreviewOpen(false)
    reset()
  }

  return (
    <>
      <ToolShell
        icon={<Type className="h-5 w-5" />}
        title="Watermark PDF"
        subtitle="Stamp a custom semi-transparent text watermark over PDF pages."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/watermark',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, {
              text,
              color,
              opacity,
              rotation,
              font_size: fontSize,
              pages: pages.trim() || 'all',
            }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'watermarked',
        }}
        onReset={handleReset}
        onRetry={reset}
        fileMeta={`${text ? `“${text.slice(0, 24)}”` : 'no watermark text'}${
          numPages !== null ? ` · ${formatPages(numPages)}` : ' · reading…'
        } · ${isPagesAll ? 'stamping all' : `${selectedPages.size} selected`}`}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel="Add Watermark"
        submitDisabled={!text || !pagesValid}
        dropzoneHint="Type watermark text to see a live overlay. Tune color, opacity, and rotation under advanced."
        busyMessage="Adding watermark to PDF..."
        doneTitle="Watermark Added!"
        doneBody="Your watermarked PDF is ready. Click below to download."
        downloadLabel="Download PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        doneCompare={
          file && job.resultBlob ? (
            <ResultCompare
              beforeFile={file}
              afterBlob={job.resultBlob}
              beforeLabel={`Before • ${formatBytes(file.size)}`}
              afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
            />
          ) : null
        }
        errorTitle="Watermarking Failed"
        settings={
          <>
            <div className="flex flex-col gap-1.5 min-w-0">
              <span className="text-[13px] font-semibold">01 — Watermark Text</span>
              <input
                type="text"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="e.g. CONFIDENTIAL / DO NOT COPY"
                className="w-full h-11 px-3.5 rounded-lg border border-border bg-surface text-foreground placeholder-muted focus:outline-none focus:border-accent transition-colors text-sm"
              />
            </div>

            <div className="flex flex-col gap-1.5 min-w-0">
              <label htmlFor="watermark-pages" className="flex items-baseline justify-between gap-2 text-[13px] font-semibold">
                <span>Pages to stamp</span>
                <span className="text-xs text-muted font-normal">{numPages !== null ? formatPages(numPages) : 'e.g. all or 1-3, 5'}</span>
              </label>
              <input
                id="watermark-pages"
                type="text"
                value={pages}
                onChange={(e) => setPages(e.target.value)}
                placeholder="e.g. all or 1-3, 5"
                aria-invalid={pagesInvalid || undefined}
                aria-describedby={pagesInvalid ? 'watermark-pages-error' : undefined}
                className="w-full h-11 px-3.5 rounded-lg border border-border bg-surface text-foreground placeholder-muted focus:outline-none focus:border-accent transition-colors text-sm font-mono"
              />
              <p className="text-xs text-muted leading-relaxed">
                <span className="font-mono text-accent">all</span> stamps every page. Use <span className="font-mono text-accent">1-3, 5</span> or open-ended <span className="font-mono text-accent">3-</span> for specific pages.
              </p>
              <LiveStatusRegion
                id="watermark-pages-error"
                politeness="assertive"
                visuallyHidden={!pagesInvalid}
                className={pagesInvalid ? 'text-xs text-danger leading-relaxed' : ''}
                message={pagesErrorMessage}
              />
            </div>

            <div>
              <button
                type="button"
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer"
              >
                <Settings className="h-4 w-4" />
                <span>Advanced options</span>
              </button>

              {showAdvanced && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  className="mt-2.5 rounded-xl bg-background border border-border p-3 flex flex-col gap-3.5"
                >
                  <div className="flex flex-col gap-1.5">
                    <label className="text-[11px] font-bold text-muted uppercase tracking-wide">Text Color</label>
                    <select
                      value={color}
                      onChange={(e) => setColor(e.target.value)}
                      className="h-10 px-3 rounded-lg border border-border bg-surface text-sm text-foreground focus:outline-none focus:border-accent transition-colors"
                    >
                      <option value="gray">Gray</option>
                      <option value="red">Red</option>
                      <option value="green">Green</option>
                      <option value="blue">Blue</option>
                      <option value="black">Black</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label className="text-[11px] font-bold text-muted uppercase tracking-wide">Opacity ({Math.round(opacity * 100)}%)</label>
                    <input
                      type="range"
                      min="0.1"
                      max="1.0"
                      step="0.1"
                      value={opacity}
                      onChange={(e) => setOpacity(parseFloat(e.target.value))}
                      className="h-10 cursor-pointer accent-accent"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label className="text-[11px] font-bold text-muted uppercase tracking-wide">Rotation ({rotation}°)</label>
                    <input
                      type="range"
                      min="0"
                      max="359"
                      step="1"
                      value={rotation}
                      onChange={(e) => setRotation(parseInt(e.target.value))}
                      className="h-10 cursor-pointer accent-accent"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label className="text-[11px] font-bold text-muted uppercase tracking-wide">Font Size ({fontSize}pt)</label>
                    <input
                      type="range"
                      min="12"
                      max="200"
                      step="1"
                      value={fontSize}
                      onChange={(e) => setFontSize(parseInt(e.target.value))}
                      className="h-10 cursor-pointer accent-accent"
                    />
                  </div>
                </motion.div>
              )}
            </div>
          </>
        }
        preview={{
          title: `02 — Watermark preview · ${isPagesAll ? (numPages !== null ? `all ${formatPages(numPages)}` : 'all pages') : pluralize(selectedPages.size, 'page')}`,
          aside: `${color} · ${Math.round(opacity * 100)}% · ${rotation}° · ${fontSize}pt`,
          children: (
            <div className={`${PREVIEW_PANE_CLASS} flex flex-col items-center`}>
              <PdfFirstPage
                url={fileUrl}
                title="Watermark Preview Viewport"
                onClick={() => fileUrl && setIsZoomOpen(true)}
                style={{ containerType: 'inline-size' }}
                className={`group transition-colors ${fileUrl ? 'cursor-pointer hover:border-accent' : ''}`}
              >
                {fileUrl && (
                  <>
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden p-6">
                      {text && (
                        <span
                          className="font-extrabold select-none text-center break-words max-w-full transition-all duration-300"
                          style={{
                            color: color.toLowerCase() === 'black' ? '#111111' :
                                   color.toLowerCase() === 'red' ? '#DC2626' :
                                   color.toLowerCase() === 'green' ? '#16A34A' :
                                   color.toLowerCase() === 'blue' ? '#2563EB' : '#808080',
                            opacity: opacity,
                            fontSize: previewFontSize(fontSize),
                            transform: `rotate(-${rotation}deg)`,
                            transformOrigin: 'center center',
                          }}
                        >
                          {text}
                        </span>
                      )}
                    </div>
                    <div className="absolute inset-0 bg-overlay opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity pointer-events-none">
                      <div className="p-2 rounded-full bg-accent text-accent-foreground">
                        <ZoomIn className="h-4 w-4" />
                      </div>
                    </div>
                  </>
                )}
              </PdfFirstPage>
              <p className="mt-2.5 text-center text-xs text-muted max-w-[40ch]">
                {text
                  ? isPagesAll
                    ? `Showing live overlay. Output PDF will be stamped on all ${numPages !== null ? pluralize(numPages, 'page') : '…'}.`
                    : `Showing live overlay. Output PDF will be stamped on ${selectedPages.size} page${selectedPages.size === 1 ? '' : 's'} (${[...selectedPages].sort((a, b) => a - b).slice(0, 8).join(', ')}${selectedPages.size > 8 ? ', …' : ''}).`
                  : 'Type watermark text to preview the overlay here.'}
              </p>
            </div>
          ),
        }}
      />

      {isDone && downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={downloadUrl ?? ''}
          fileName={outputFileName('watermarked', file?.name)}
        />
      )}

      {/* Watermark Zoom Preview Modal */}
      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Watermark Live Zoom"
        subtitle="Inspect watermark placement and transparency details."
      >
        {fileUrl && (
          <div className="relative h-full w-full" style={{ containerType: 'inline-size' }}>
            <PdfPagePreview source={fileUrl} title="Watermark Zoom Preview Frame" />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden p-12">
                {text && (
                  <span
                    className="font-extrabold select-none text-center break-words max-w-full transition-all duration-300"
                    style={{
                      color: color.toLowerCase() === 'black' ? '#111111' :
                             color.toLowerCase() === 'red' ? '#DC2626' :
                             color.toLowerCase() === 'green' ? '#16A34A' :
                             color.toLowerCase() === 'blue' ? '#2563EB' : '#808080',
                      opacity: opacity,
                      fontSize: previewFontSize(fontSize),
                      transform: `rotate(-${rotation}deg)`,
                      transformOrigin: 'center center',
                    }}
                  >
                    {text}
                  </span>
                )}
            </div>
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
