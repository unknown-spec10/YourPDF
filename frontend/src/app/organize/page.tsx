'use client'

import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { LayoutGrid, ZoomIn } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { pdfPageCount, buildSingleFileFormData, submitJob } from '@/lib/api'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import {
  PREVIEW_TILE_LIMIT,
  PreviewOverflowTile,
  ScrollableRegion,
} from '@/components/tool/PreviewPane'
import {
  PREVIEW_ZOOM_OVERLAY_CLASS,
  PreviewTriggerButton,
} from '@/components/tool/PreviewTriggerButton'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { formatPages } from '@/lib/format'

type OrganizeArgs = { file: File; page_order: string }

const organizeSubmitter = ({ file, page_order }: OrganizeArgs) =>
  submitJob('/api/organize', buildSingleFileFormData(file, { page_order }))

export default function OrganizePage() {
  const [file, setFile] = useState<File | null>(null)
  const [pageOrder, setPageOrder] = useState('')
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const fileUrl = useObjectUrl(file)
  const [numPages, setNumPages] = useState<number | null>(null)
  const [zoomPage, setZoomPage] = useState<number | null>(null)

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

  // Get parsed sequence of page numbers
  const getParsedSequence = (): Array<{ id: string; pageNum: number; isDuplicate: boolean; isValid: boolean }> => {
    if (!pageOrder.trim()) return []
    const sequence: Array<{ id: string; pageNum: number; isDuplicate: boolean; isValid: boolean }> = []
    const parts = pageOrder.split(',')
    const seenCount: Record<number, number> = {}

    parts.forEach((part, index) => {
      const trimmed = part.trim()
      if (!trimmed) return
      const pageNum = parseInt(trimmed, 10)
      if (!isNaN(pageNum)) {
        const isValid = pageNum >= 1 && (numPages !== null ? pageNum <= numPages : true)
        seenCount[pageNum] = (seenCount[pageNum] || 0) + 1
        sequence.push({
          id: `${pageNum}-${index}`,
          pageNum,
          isDuplicate: seenCount[pageNum] > 1,
          isValid,
        })
      }
    })
    return sequence
  }

  const parsedSequence = getParsedSequence()

  // The tile parser skips tokens it cannot parse; validate them strictly so a bad order is
  // refused here rather than reaching the API and returning a 500.
  const orderError = !pageOrder.trim()
    ? null
    : (() => {
        for (const part of pageOrder.split(',')) {
          const token = part.trim()
          if (!token) continue
          if (!/^\d+$/.test(token)) {
            return `Invalid page number "${token}". Use comma-separated numbers like 2, 1, 4.`
          }
          const page = Number(token)
          if (page < 1) return 'Page numbers must start at 1.'
          if (numPages !== null && page > numPages) {
            return `Page ${page} is outside the document (1-${numPages}).`
          }
        }
        return null
      })()

  // One PDF.js canvas tile per output position would mount a document per tile and freeze
  // the tab on a long sequence; render a capped prefix and let the overflow tile report the
  // true total shown in the aside.
  const previewSequence = parsedSequence.slice(0, PREVIEW_TILE_LIMIT)
  const hiddenPreviewPages = parsedSequence.length - previewSequence.length

  // Get list of omitted original pages
  const getOmittedPages = (): number[] => {
    if (numPages === null) return []
    const activePages = new Set(parsedSequence.map(p => p.pageNum))
    const omitted: number[] = []
    for (let i = 1; i <= numPages; i++) {
      if (!activePages.has(i)) {
        omitted.push(i)
      }
    }
    return omitted
  }

  const omittedPages = getOmittedPages()

  const job = useFileJob<OrganizeArgs>(organizeSubmitter)

  const handleSubmit = async () => {
    if (!file || !pageOrder.trim() || orderError) return
    await job.submit({ file, page_order: pageOrder })
  }

  const handleReset = () => {
    setFile(null)
    setPageOrder('')
    setZoomPage(null)
    setIsPreviewOpen(false)
    job.reset()
    setNumPages(null)
  }

  return (
    <>
      <ToolShell
        icon={<LayoutGrid className="h-5 w-5" />}
        title="Organize PDF"
        subtitle="Reorder, repeat, or delete pages inside a PDF document."
        file={file}
        onFileAccepted={setFile}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={`${numPages !== null ? formatPages(numPages) : 'reading…'}${
          parsedSequence.length > 0 ? ` · ${parsedSequence.length} in output` : ''
        }`}
        job={job}
        onSubmit={handleSubmit}
        validationError={orderError}
        submitLabel="Organize PDF"
        submitDisabled={!pageOrder.trim() || Boolean(orderError)}
        dropzoneHint="Page count is detected automatically. Comma-separated order like 2, 1, 4 is validated live."
        busyMessage="Organizing PDF pages..."
        doneTitle="PDF Reorganized!"
        doneBody="Your reorganized PDF file is ready. Click below to download."
        downloadLabel="Download Organized PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Organization Failed"
        settings={
          <div className="flex flex-col gap-1.5 min-w-0">
            <label htmlFor="organize-order" className="flex items-baseline justify-between gap-2 text-[13px] font-semibold">
              <span>Page order</span>
              <span className="text-xs text-muted font-normal">e.g. 2, 1, 4</span>
            </label>
            <input
              id="organize-order"
              type="text"
              value={pageOrder}
              onChange={(e) => setPageOrder(e.target.value)}
              placeholder="Enter comma-separated page numbers (e.g. 1, 3, 2, 4)"
              className="w-full h-11 px-3.5 rounded-lg border border-border bg-surface text-foreground placeholder-muted focus:outline-none focus:border-accent transition-colors text-sm"
            />
            <p className="text-xs text-muted leading-relaxed">
              Missing pages are omitted. Repeating a number duplicates that page.
            </p>
          </div>
        }
        preview={{
          title: 'Reorganized flow',
          aside: numPages !== null ? formatPages(parsedSequence.length) : undefined,
          children: (
            <ScrollableRegion variant="pdf" aria-label="Reorganized page preview">
              {parsedSequence.length > 0 ? (
                <div className="flex flex-col gap-3">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
                    {previewSequence.map((item, idx) => {
                      const tileBody = (
                        <>
                          <div className="text-[10px] font-semibold text-muted uppercase tracking-wide mb-1 truncate">
                            Pos {idx + 1}
                          </div>
                          <div className="relative w-full flex-1 min-h-0 rounded border border-card-border bg-surface overflow-hidden mb-1.5">
                            {item.isValid && fileUrl ? (
                              <>
                                <PdfPagePreview
                                  source={fileUrl}
                                  page={item.pageNum}
                                  title={`Page ${item.pageNum}`}
                                />
                                <div className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                                  <div className="p-2 rounded-full bg-accent text-accent-foreground">
                                    <ZoomIn className="h-4 w-4" />
                                  </div>
                                </div>
                              </>
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-[10px] text-muted">
                                N/A
                              </div>
                            )}
                          </div>
                          <div className="flex w-full items-center justify-between gap-2 px-0.5 text-[10px] font-semibold text-muted">
                            <span className="truncate">Src {item.pageNum}</span>
                            <span className={!item.isValid ? 'text-danger shrink-0' : item.isDuplicate ? 'text-warning shrink-0' : 'text-accent shrink-0'}>
                              {!item.isValid ? 'Invalid' : item.isDuplicate ? 'Copy' : 'Zoom'}
                            </span>
                          </div>
                        </>
                      )

                      if (!item.isValid) {
                        return (
                          <motion.div
                            key={item.id}
                            layout
                            className="relative aspect-[3/4] w-full min-w-0 p-2 rounded-lg border border-danger bg-danger-subtle flex flex-col transition-colors"
                          >
                            {tileBody}
                          </motion.div>
                        )
                      }

                      return (
                        <PreviewTriggerButton
                          key={item.id}
                          layout
                          onClick={() => setZoomPage(item.pageNum)}
                          aria-label={`Zoom position ${idx + 1}, source page ${item.pageNum}${item.isDuplicate ? ' (copy)' : ''}`}
                          className={`relative aspect-[3/4] w-full min-w-0 p-2 rounded-lg border flex flex-col transition-colors ${
                            item.isDuplicate
                              ? 'border-warning bg-warning-subtle hover:border-warning'
                              : 'border-border bg-background hover:border-accent'
                          }`}
                        >
                          {tileBody}
                        </PreviewTriggerButton>
                      )
                    })}
                    {hiddenPreviewPages > 0 && (
                      <PreviewOverflowTile count={hiddenPreviewPages} label="more pages in the new order" />
                    )}
                  </div>

                  {omittedPages.length > 0 && (
                    <div className="border-t border-border pt-3">
                      <div className="text-[10px] font-semibold text-muted uppercase tracking-wide mb-2">Omitted pages</div>
                      <div className="flex flex-wrap gap-1.5">
                        {omittedPages.map(page => (
                          <span
                            key={page}
                            className="text-xs bg-background border border-border px-2 py-0.5 rounded line-through text-muted"
                          >
                            Page {page}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="h-full min-h-[280px] flex flex-col items-center justify-center text-center text-xs text-muted p-6">
                  <LayoutGrid className="h-7 w-7 text-muted/40 mb-2" />
                  <span className="max-w-[26ch]">Enter a page sequence (e.g. 2, 1, 3) to preview the new order here.</span>
                </div>
              )}
            </ScrollableRegion>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('organized', file?.name)}
        />
      )}

      {/* Interactive Page Zoom Modal */}
      <ZoomDialog
        open={zoomPage !== null && Boolean(fileUrl)}
        onClose={() => setZoomPage(null)}
        title={`Page ${zoomPage} preview`}
        subtitle="Inspect layout and content in high resolution."
      >
        {fileUrl && (
          <PdfPagePreview
            source={fileUrl}
            page={zoomPage ?? 1}
            title={`Page ${zoomPage} Zoom Preview`}
          />
        )}
      </ZoomDialog>
    </>
  )
}
