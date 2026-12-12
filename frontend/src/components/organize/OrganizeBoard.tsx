'use client'

import { useEffect, useState } from 'react'
import type { DragEvent } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  GripVertical,
  RotateCcw,
  Trash2,
  ZoomIn,
} from 'lucide-react'
import SharedPdfPageCanvas from '@/components/pdf/SharedPdfPageCanvas'
import type { PdfDocumentState } from '@/components/pdf/usePdfDocument'
import { MAX_SOURCE_PAGES } from '@/lib/limits'
import {
  getDuplicateFlags,
  TILE_BATCH_STEP,
  type PageItem,
} from '@/lib/organize'

interface OrganizeBoardProps {
  items: PageItem[]
  numPages: number | null
  omittedPages: number[]
  pdfDoc: PdfDocumentState
  canUndo: boolean
  isOriginalOrder: boolean
  advancedOpen: boolean
  advancedInput: string
  orderError: string | null
  submitDisabled: boolean
  isSubmitting: boolean
  visibleCount: number
  onToggleAdvanced: () => void
  onAdvancedInputChange: (value: string) => void
  onEditingChange: (editing: boolean) => void
  onDraggingChange: (dragging: boolean) => void
  onReorder: (fromIndex: number, toIndex: number) => void
  onMove: (index: number, delta: -1 | 1) => void
  onDuplicate: (index: number) => void
  onDelete: (index: number) => void
  onZoom: (pageNum: number) => void
  onRestore: (pageNum: number) => void
  onReverse: () => void
  onResetOrder: () => void
  onUndo: () => void
  onSubmit: () => void
  onLoadMore: () => void
  onShowAll: () => void
}

export default function OrganizeBoard({
  items,
  numPages,
  omittedPages,
  pdfDoc,
  canUndo,
  isOriginalOrder,
  advancedOpen,
  advancedInput,
  orderError,
  submitDisabled,
  isSubmitting,
  visibleCount,
  onToggleAdvanced,
  onAdvancedInputChange,
  onEditingChange,
  onDraggingChange,
  onReorder,
  onMove,
  onDuplicate,
  onDelete,
  onZoom,
  onRestore,
  onReverse,
  onResetOrder,
  onUndo,
  onSubmit,
  onLoadMore,
  onShowAll,
}: OrganizeBoardProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)

  const duplicateFlags = getDuplicateFlags(items)
  const visibleItems = items.slice(0, visibleCount)
  const remainingCount = Math.max(0, items.length - visibleItems.length)
  const nextBatchSize = Math.min(TILE_BATCH_STEP, remainingCount)

  // Cancel active drag cleanly on Escape without letting Escape bubble up to clear the file.
  useEffect(() => {
    if (dragIndex === null) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setDragIndex(null)
        setDropIndex(null)
        onDraggingChange(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [dragIndex, onDraggingChange])

  const handleDragStart = (event: DragEvent<HTMLElement>, index: number) => {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
    setDragIndex(index)
    setDropIndex(index)
    onDraggingChange(true)
  }

  const handleDragOver = (event: DragEvent<HTMLElement>, index: number) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (dropIndex !== index) {
      setDropIndex(index)
    }
  }

  const handleDrop = (event: DragEvent<HTMLElement>, targetIndex: number) => {
    event.preventDefault()
    const rawFrom = event.dataTransfer.getData('text/plain')
    const parsedFrom = rawFrom !== '' ? Number(rawFrom) : dragIndex
    const fromIndex =
      typeof parsedFrom === 'number' && Number.isInteger(parsedFrom) ? parsedFrom : dragIndex

    setDragIndex(null)
    setDropIndex(null)
    onDraggingChange(false)

    if (fromIndex !== null && fromIndex !== targetIndex) {
      onReorder(fromIndex, targetIndex)
    }
  }

  const handleDragEnd = () => {
    setDragIndex(null)
    setDropIndex(null)
    onDraggingChange(false)
  }

  const toolbarBtnClass =
    'px-2.5 py-1.5 rounded-lg text-xs font-medium text-foreground/85 bg-surface border border-border hover:bg-surface-2 hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer'

  return (
    <div className="flex flex-col gap-4 min-w-0">
      {/* Top workspace toolbar */}
      <section
        aria-label="Workspace actions"
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`text-xs font-medium tabular-nums mr-1 ${
              items.length > MAX_SOURCE_PAGES ? 'text-danger' : 'text-muted'
            }`}
          >
            {items.length} {items.length === 1 ? 'page' : 'pages'} in output
            {items.length > MAX_SOURCE_PAGES ? ` (limit ${MAX_SOURCE_PAGES})` : ''}
          </span>
          <button
            type="button"
            onClick={onReverse}
            disabled={items.length < 2}
            className={toolbarBtnClass}
          >
            Reverse
          </button>
          <button
            type="button"
            onClick={onResetOrder}
            disabled={numPages === null || isOriginalOrder}
            className={toolbarBtnClass}
          >
            Reset
          </button>
          <button
            type="button"
            onClick={onUndo}
            disabled={!canUndo}
            className={toolbarBtnClass}
          >
            Undo
          </button>
          <button
            type="button"
            onClick={onToggleAdvanced}
            aria-expanded={advancedOpen}
            aria-controls="organize-advanced-panel"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
              advancedOpen
                ? 'bg-accent-subtle text-accent-text border-accent/40'
                : 'text-foreground/85 bg-surface border-border hover:bg-surface-2 hover:text-foreground'
            }`}
          >
            <span>Advanced page order</span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>

        <button
          type="button"
          onClick={onSubmit}
          disabled={submitDisabled || isSubmitting}
          className="px-4 py-2 rounded-lg text-[13px] font-semibold bg-accent text-accent-foreground hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition-colors cursor-pointer"
        >
          Organize PDF
        </button>
      </section>

      {/* Collapsible Advanced page order input */}
      {advancedOpen && (
        <section
          id="organize-advanced-panel"
          aria-label="Advanced page order"
          className="rounded-xl border border-card-border bg-surface p-3.5 sm:p-4 shadow-sm"
        >
          <div className="flex flex-col gap-1.5 min-w-0">
            <label
              htmlFor="organize-order"
              className="flex items-baseline justify-between gap-2 text-[13px] font-semibold"
            >
              <span>Page order</span>
              <span className="text-xs text-muted font-normal">e.g. 2, 1, 4, 2</span>
            </label>
            <input
              id="organize-order"
              type="text"
              value={advancedInput}
              onChange={(event) => onAdvancedInputChange(event.target.value)}
              onFocus={() => onEditingChange(true)}
              onBlur={() => onEditingChange(false)}
              aria-invalid={Boolean(orderError)}
              placeholder="Enter comma-separated page numbers (e.g. 1, 3, 2, 4)"
              className={`w-full h-10 px-3 rounded-lg border bg-background text-foreground placeholder-muted font-mono text-sm focus:outline-none transition-colors ${
                orderError ? 'border-danger focus:border-danger' : 'border-border focus:border-accent'
              }`}
            />
            <p className="text-xs text-muted leading-relaxed">
              Missing pages are omitted. Repeating a number duplicates that page. Changes sync live with the board below.
            </p>
          </div>
        </section>
      )}

      {/* Full-width thumbnail board */}
      <section
        aria-label="PDF page board"
        className="w-full rounded-xl bg-surface border border-card-border p-4 sm:p-5 shadow-sm"
      >
        {numPages === null && items.length === 0 ? (
          <div className="flex flex-col gap-4" aria-busy="true">
            <p className="text-xs text-muted">Loading page thumbnails…</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
              {Array.from({ length: 4 }, (_, index) => (
                <div
                  key={index}
                  className="rounded-xl bg-background border border-border p-2.5 flex flex-col gap-2.5 animate-pulse-soft"
                >
                  <div className="h-4 w-24 rounded bg-surface-2" />
                  <div className="aspect-[3/4] w-full rounded-lg bg-surface-2" />
                  <div className="h-6 w-full rounded bg-surface-2" />
                </div>
              ))}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="py-12 flex flex-col items-center justify-center text-center gap-3">
            <p className="text-sm font-medium text-foreground">No pages in output sequence</p>
            <p className="text-xs text-muted max-w-sm">
              Restore individual pages from the omitted tray below or reset to the original document order.
            </p>
            {numPages !== null && numPages > 0 && (
              <button
                type="button"
                onClick={onResetOrder}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-surface-2 border border-border text-foreground hover:border-accent hover:text-accent transition-colors cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Restore all pages</span>
              </button>
            )}
          </div>
        ) : (
          <>
            <div
              className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4"
              data-testid="organize-page-grid"
            >
              {visibleItems.map((item, idx) => {
                const isDuplicate = duplicateFlags[idx]
                const isDragged = dragIndex === idx
                const isDropTarget =
                  dropIndex === idx && dragIndex !== null && dragIndex !== idx

                return (
                  <article
                    key={item.id}
                    draggable
                    data-testid={`page-tile-${idx}`}
                    data-source-page={item.pageNum}
                    data-drop-target={isDropTarget ? 'true' : undefined}
                    onDragStart={(event) => handleDragStart(event, idx)}
                    onDragOver={(event) => handleDragOver(event, idx)}
                    onDrop={(event) => handleDrop(event, idx)}
                    onDragEnd={handleDragEnd}
                    className={`rounded-xl bg-background border p-2.5 flex flex-col gap-2.5 transition-all ${
                      isDragged ? 'opacity-50 scale-[0.98]' : ''
                    } ${
                      isDropTarget
                        ? 'border-accent ring-2 ring-accent/40 bg-accent-subtle'
                        : isDuplicate
                          ? 'border-warning/60 shadow-sm'
                          : 'border-border hover:border-muted/50'
                    }`}
                  >
                    {/* Tile header: drag grip + position/source + optional Copy badge */}
                    <div className="flex items-center justify-between gap-1 text-[10px] sm:text-[11px] text-muted px-0.5 min-w-0">
                      <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
                        <GripVertical
                          className="h-3.5 w-3.5 text-muted/70 cursor-grab active:cursor-grabbing shrink-0"
                          aria-hidden="true"
                        />
                        <span className="font-mono font-medium tabular-nums text-foreground/90 truncate">
                          Pos {idx + 1} · Src {item.pageNum}
                        </span>
                      </div>
                      {isDuplicate && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-warning-subtle text-warning border border-warning/30 shrink-0">
                          Copy
                        </span>
                      )}
                    </div>

                    {/* Crisp white PDF page thumbnail */}
                    <div
                      onClick={() => onZoom(item.pageNum)}
                      className="relative aspect-[3/4] w-full rounded-lg bg-white border border-border/70 shadow-inner overflow-hidden cursor-pointer group select-none"
                    >
                      <SharedPdfPageCanvas
                        doc={pdfDoc.doc}
                        pageCount={pdfDoc.pageCount}
                        loading={pdfDoc.loading}
                        error={pdfDoc.error}
                        page={item.pageNum}
                        title={`Page ${item.pageNum}`}
                      />
                      <div className="absolute inset-0 bg-overlay/60 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity pointer-events-none">
                        <div className="p-2 rounded-full bg-accent text-accent-foreground shadow-md">
                          <ZoomIn className="h-4 w-4" aria-hidden="true" />
                        </div>
                      </div>
                    </div>

                    {/* Tile footer actions: Move prev/next on left; Duplicate, Zoom, Delete on right */}
                    <div className="flex items-center justify-between pt-1 border-t border-border/60">
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => onMove(idx, -1)}
                          disabled={idx === 0}
                          aria-label={`Move position ${idx + 1} (page ${item.pageNum}) previous`}
                          title="Move previous"
                          className="p-1.5 rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onMove(idx, 1)}
                          disabled={idx === items.length - 1}
                          aria-label={`Move position ${idx + 1} (page ${item.pageNum}) next`}
                          title="Move next"
                          className="p-1.5 rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                        >
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>

                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => onDuplicate(idx)}
                          aria-label={`Duplicate page ${item.pageNum} at position ${idx + 1}`}
                          title="Duplicate"
                          className="p-1.5 rounded-md text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onZoom(item.pageNum)}
                          aria-label={`Zoom page ${item.pageNum}`}
                          title="Zoom"
                          className="p-1.5 rounded-md text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                        >
                          <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDelete(idx)}
                          aria-label={`Delete position ${idx + 1} (page ${item.pageNum})`}
                          title="Delete"
                          className="p-1.5 rounded-md text-muted hover:text-danger hover:bg-danger-subtle transition-colors cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>

            {/* Pagination bar for large documents */}
            {remainingCount > 0 && (
              <div className="mt-4 pt-4 border-t border-border flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-muted tabular-nums">
                  Showing {visibleItems.length} of {items.length} pages
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onLoadMore}
                    className={toolbarBtnClass}
                  >
                    Load {nextBatchSize} more
                  </button>
                  <button
                    type="button"
                    onClick={onShowAll}
                    className={toolbarBtnClass}
                  >
                    Show all ({items.length})
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {/* Interactive Omitted pages restore tray */}
        {omittedPages.length > 0 && (
          <div
            data-testid="omitted-pages-tray"
            className="mt-5 pt-4 border-t border-border flex flex-wrap items-center gap-2.5"
          >
            <span className="text-xs font-medium text-muted">Omitted pages</span>
            {omittedPages.map((page) => (
              <button
                key={page}
                type="button"
                onClick={() => onRestore(page)}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-medium text-foreground bg-surface-2 border border-border hover:border-accent hover:text-accent transition-colors cursor-pointer"
              >
                <span>+ Restore Page {page}</span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
