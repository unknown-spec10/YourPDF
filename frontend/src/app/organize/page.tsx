'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LayoutGrid } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import SharedPdfPageCanvas from '@/components/pdf/SharedPdfPageCanvas'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import OrganizeBoard from '@/components/organize/OrganizeBoard'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { pdfPageCount, buildSingleFileFormData, submitJob } from '@/lib/api'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { formatPages } from '@/lib/format'
import { MAX_SOURCE_PAGES } from '@/lib/limits'
import {
  deletePageItem,
  duplicatePageItem,
  getOmittedPages,
  INITIAL_VISIBLE_TILES,
  MAX_UNDO_HISTORY,
  movePageItem,
  parsePageOrderText,
  reorderPageItems,
  restoreOmittedPage,
  reversePageItems,
  seedPageItems,
  sequencesEqual,
  serializePageOrder,
  TILE_BATCH_STEP,
  validatePageOrderText,
  type PageItem,
} from '@/lib/organize'

type OrganizeArgs = { file: File; page_order: string }

const organizeSubmitter = ({ file, page_order }: OrganizeArgs) =>
  submitJob('/api/organize', buildSingleFileFormData(file, { page_order }))

export default function OrganizePage() {
  const [file, setFile] = useState<File | null>(null)
  const [numPages, setNumPages] = useState<number | null>(null)
  const [items, setItems] = useState<PageItem[]>([])
  const [history, setHistory] = useState<PageItem[][]>([])
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [advancedInput, setAdvancedInput] = useState('')
  const [isEditingOrder, setIsEditingOrder] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_TILES)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [zoomPage, setZoomPage] = useState<number | null>(null)

  const idCounterRef = useRef(0)
  const nextId = useCallback(() => {
    idCounterRef.current += 1
    return `page-tile-${idCounterRef.current}`
  }, [])

  // Track which File instance has already been seeded so pdfPageCount and PDF.js
  // never overwrite user edits with a second seed.
  const seededFileRef = useRef<File | null>(null)

  // Single shared PDF.js document handle for all tiles and ZoomDialog.
  const pdfDoc = usePdfDocument(file)

  const seedForFile = useCallback(
    (targetFile: File, count: number) => {
      if (count <= 0) return
      setNumPages(count)
      if (seededFileRef.current === targetFile) return
      seededFileRef.current = targetFile
      const initial = seedPageItems(count, nextId)
      setItems(initial)
      setHistory([])
      setAdvancedInput(serializePageOrder(initial))
    },
    [nextId],
  )

  // Page count from backend info endpoint: seeds 1..N automatically as soon as it resolves.
  useEffect(() => {
    if (!file) {
      seededFileRef.current = null
      setNumPages(null)
      return
    }
    let alive = true
    void pdfPageCount(file).then((count) => {
      if (alive && count !== null && count > 0) {
        seedForFile(file, count)
      }
    })
    return () => {
      alive = false
    }
  }, [file, seedForFile])

  // Fallback: if PDF.js finishes loading before (or without) pdfPageCount, seed from it.
  useEffect(() => {
    if (file && pdfDoc.pageCount > 0 && seededFileRef.current !== file) {
      seedForFile(file, pdfDoc.pageCount)
    }
  }, [file, pdfDoc.pageCount, seedForFile])

  const commitItems = useCallback((nextItems: PageItem[], recordUndo = true) => {
    setItems((previous) => {
      if (recordUndo && !sequencesEqual(previous, nextItems)) {
        setHistory((prevHistory) => [...prevHistory.slice(-(MAX_UNDO_HISTORY - 1)), previous])
      }
      return nextItems
    })
    setAdvancedInput(serializePageOrder(nextItems))
  }, [])

  const handleFileAccepted = useCallback((nextFile: File) => {
    seededFileRef.current = null
    setFile(nextFile)
    setNumPages(null)
    setItems([])
    setHistory([])
    setAdvancedInput('')
    setAdvancedOpen(false)
    setVisibleCount(INITIAL_VISIBLE_TILES)
    setZoomPage(null)
    setIsPreviewOpen(false)
    setIsDragging(false)
    setIsEditingOrder(false)
  }, [])

  const job = useFileJob<OrganizeArgs>(organizeSubmitter)

  const handleFileAcceptedWithReset = useCallback(
    (nextFile: File) => {
      job.reset()
      handleFileAccepted(nextFile)
    },
    [job, handleFileAccepted],
  )

  const handleReset = useCallback(() => {
    seededFileRef.current = null
    setFile(null)
    setNumPages(null)
    setItems([])
    setHistory([])
    setAdvancedInput('')
    setAdvancedOpen(false)
    setVisibleCount(INITIAL_VISIBLE_TILES)
    setZoomPage(null)
    setIsPreviewOpen(false)
    setIsDragging(false)
    setIsEditingOrder(false)
    job.reset()
  }, [job])

  const handleReorder = useCallback(
    (fromIndex: number, toIndex: number) => {
      commitItems(reorderPageItems(items, fromIndex, toIndex))
    },
    [items, commitItems],
  )

  const handleMove = useCallback(
    (index: number, delta: -1 | 1) => {
      commitItems(movePageItem(items, index, delta))
    },
    [items, commitItems],
  )

  const handleDuplicate = useCallback(
    (index: number) => {
      commitItems(duplicatePageItem(items, index, nextId))
    },
    [items, nextId, commitItems],
  )

  const handleDelete = useCallback(
    (index: number) => {
      commitItems(deletePageItem(items, index))
    },
    [items, commitItems],
  )

  const handleRestore = useCallback(
    (pageNum: number) => {
      commitItems(restoreOmittedPage(items, pageNum, nextId))
    },
    [items, nextId, commitItems],
  )

  const handleReverse = useCallback(() => {
    commitItems(reversePageItems(items))
  }, [items, commitItems])

  const handleResetOrder = useCallback(() => {
    if (numPages === null || numPages <= 0) return
    commitItems(seedPageItems(numPages, nextId))
  }, [numPages, nextId, commitItems])

  const handleUndo = useCallback(() => {
    setHistory((prevHistory) => {
      if (prevHistory.length === 0) return prevHistory
      const previous = prevHistory[prevHistory.length - 1]
      setItems(previous)
      setAdvancedInput(serializePageOrder(previous))
      return prevHistory.slice(0, -1)
    })
  }, [])

  const handleAdvancedInputChange = useCallback(
    (value: string) => {
      setAdvancedInput(value)
      const parsed = parsePageOrderText(value, numPages, nextId)
      if (!parsed.error) {
        setItems((previous) => {
          if (!sequencesEqual(previous, parsed.items)) {
            setHistory((prevHistory) => [
              ...prevHistory.slice(-(MAX_UNDO_HISTORY - 1)),
              previous,
            ])
          }
          return parsed.items
        })
      }
    },
    [numPages, nextId],
  )

  const orderError = useMemo(
    () => validatePageOrderText(advancedInput, numPages),
    [advancedInput, numPages],
  )

  const pageOrder = useMemo(() => serializePageOrder(items), [items])

  const omittedPages = useMemo(
    () => getOmittedPages(items, numPages),
    [items, numPages],
  )

  const isOriginalOrder = useMemo(() => {
    if (numPages === null || items.length !== numPages) return false
    return items.every((item, index) => item.pageNum === index + 1)
  }, [items, numPages])

  // The backend selection cap counts every output page incl. duplicates; surface
  // it here instead of failing opaquely at submit (the board can build past it
  // by duplicating, and huge sources seed past it).
  const overSourceCap = items.length > MAX_SOURCE_PAGES
  const submitDisabled =
    !file ||
    !pageOrder.trim() ||
    items.length === 0 ||
    Boolean(orderError) ||
    overSourceCap ||
    !advancedInput.trim()

  const handleSubmit = useCallback(async () => {
    if (!file || submitDisabled) return
    await job.submit({ file, page_order: pageOrder })
  }, [file, submitDisabled, job, pageOrder])

  return (
    <>
      <ToolShell
        icon={<LayoutGrid className="h-5 w-5" />}
        title="Organize PDF"
        subtitle="Reorder, repeat, or delete pages inside a PDF document."
        file={file}
        onFileAccepted={handleFileAcceptedWithReset}
        onReset={handleReset}
        onRetry={job.reset}
        escapeClears={!isDragging && !isEditingOrder}
        fileMeta={`${numPages !== null ? formatPages(numPages) : 'reading…'}${
          items.length > 0 ? ` · ${items.length} in output` : ''
        }`}
        job={job}
        onSubmit={handleSubmit}
        validationError={
          overSourceCap
            ? `Output has ${items.length} pages — the limit is ${MAX_SOURCE_PAGES} per request. Remove some pages first.`
            : orderError
        }
        dropzoneHint="Pages load immediately as draggable thumbnails so you can reorder, duplicate, or remove them visually."
        busyMessage="Organizing PDF pages..."
        doneTitle="PDF Reorganized!"
        doneBody="Your reorganized PDF file is ready. Click below to download."
        downloadLabel="Download Organized PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Organization Failed"
        workspace={
          <OrganizeBoard
            items={items}
            numPages={numPages}
            omittedPages={omittedPages}
            pdfDoc={pdfDoc}
            canUndo={history.length > 0}
            isOriginalOrder={isOriginalOrder}
            advancedOpen={advancedOpen}
            advancedInput={advancedInput}
            orderError={orderError}
            submitDisabled={submitDisabled}
            isSubmitting={job.isSubmitting}
            visibleCount={visibleCount}
            onToggleAdvanced={() => setAdvancedOpen((open) => !open)}
            onAdvancedInputChange={handleAdvancedInputChange}
            onEditingChange={setIsEditingOrder}
            onDraggingChange={setIsDragging}
            onReorder={handleReorder}
            onMove={handleMove}
            onDuplicate={handleDuplicate}
            onDelete={handleDelete}
            onZoom={setZoomPage}
            onRestore={handleRestore}
            onReverse={handleReverse}
            onResetOrder={handleResetOrder}
            onUndo={handleUndo}
            onSubmit={() => void handleSubmit()}
            onLoadMore={() => setVisibleCount((count) => count + TILE_BATCH_STEP)}
            onShowAll={() => setVisibleCount(items.length)}
          />
        }
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('organized', file?.name)}
        />
      )}

      {/* Interactive Page Zoom Modal (shares the single loaded PDF document) */}
      <ZoomDialog
        open={zoomPage !== null && Boolean(file)}
        onClose={() => setZoomPage(null)}
        title={`Page ${zoomPage} preview`}
        subtitle="Inspect layout and content in high resolution."
      >
        {file && zoomPage !== null && (
          <SharedPdfPageCanvas
            doc={pdfDoc.doc}
            pageCount={pdfDoc.pageCount}
            loading={pdfDoc.loading}
            error={pdfDoc.error}
            page={zoomPage}
            title={`Page ${zoomPage} Zoom Preview`}
            eager
          />
        )}
      </ZoomDialog>
    </>
  )
}
