'use client'

import { useEffect, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FilePlus2,
  FileText,
  MoreHorizontal,
  Move,
  Plus,
  RotateCcw,
  RotateCw,
  Trash2,
  ZoomIn,
} from 'lucide-react'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import type { OrganizerItem } from './types'

export interface OrganizerTileProps {
  item: OrganizerItem
  index: number
  total: number
  doc: PDFDocumentProxy | null
  fileIndex: number
  fileLabel: string
  isSelected: boolean
  isDragging: boolean
  isDragTarget: boolean
  onToggleSelect: (uid: string, shiftKey: boolean) => void
  onDragStart: (index: number, event: DragEvent<HTMLElement>) => void
  onDragOver: (index: number, event: DragEvent<HTMLElement>) => void
  onDrop: (index: number, event: DragEvent<HTMLElement>) => void
  onDragEnd: () => void
  onMoveLeft: (index: number) => void
  onMoveRight: (index: number) => void
  onRotateLeft: (uid: string) => void
  onRotateRight: (uid: string) => void
  onDuplicate: (index: number) => void
  onZoom: (item: OrganizerItem) => void
  onDelete: (index: number) => void
  onInsertBlankAfter: (index: number) => void
}

export default function OrganizerTile({
  item,
  index,
  total,
  doc,
  fileIndex,
  fileLabel,
  isSelected,
  isDragging,
  isDragTarget,
  onToggleSelect,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveLeft,
  onMoveRight,
  onRotateLeft,
  onRotateRight,
  onDuplicate,
  onZoom,
  onDelete,
  onInsertBlankAfter,
}: OrganizerTileProps) {
  const shiftKeyRef = useRef(false)
  const menuContainerRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const isMobileTile = useMediaQuery('(max-width: 767px)') ?? false
  const isBlank = item.kind === 'blank'
  const isSecondaryFile = !isBlank && fileIndex > 0
  const isHighlighted = isDragging || isDragTarget

  // Close the overflow menu when the viewport crosses to the desktop tile layout,
  // so it cannot resurrect stale when returning to mobile.
  useEffect(() => {
    if (!isMobileTile) setMenuOpen(false)
  }, [isMobileTile])

  useEffect(() => {
    if (!menuOpen) return
    // Move focus into the menu on open (first enabled item) per the menu pattern.
    menuContainerRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
      ?.focus()
    const handlePointerDown = (event: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMenuOpen(false)
        menuTriggerRef.current?.focus()
        return
      }
      if (event.key === 'Tab') {
        setMenuOpen(false)
        return
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
        return
      }
      const items = Array.from(
        menuContainerRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled])',
        ) ?? [],
      )
      if (items.length === 0) return
      event.preventDefault()
      const activeIndex = items.indexOf(document.activeElement as HTMLElement)
      let nextIndex = activeIndex
      if (event.key === 'ArrowDown') nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length
      else if (event.key === 'ArrowUp')
        nextIndex = activeIndex < 0 ? items.length - 1 : (activeIndex - 1 + items.length) % items.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = items.length - 1
      items[nextIndex]?.focus()
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [menuOpen])

  const badgeText = isBlank ? 'Inserted' : `${fileLabel} · p.${item.page}`

  return (
    <div className="group/slot relative flex items-stretch min-w-0">
      <article
        draggable
        onDragStart={(e) => onDragStart(index, e)}
        onDragOver={(e) => onDragOver(index, e)}
        onDrop={(e) => onDrop(index, e)}
        onDragEnd={onDragEnd}
        data-testid={`organizer-tile-${index}`}
        data-selected={isSelected ? 'true' : 'false'}
        className={`relative flex w-full min-w-0 flex-col gap-2 rounded-xl p-2.5 transition-colors select-none ${
          isHighlighted
            ? 'border-2 border-accent bg-surface shadow-md ring-2 ring-accent/20 cursor-grabbing'
            : isSelected
              ? 'border-2 border-accent bg-surface shadow-sm cursor-grab'
              : 'border border-card-border bg-background/90 hover:border-border cursor-grab'
        }`}
      >
        {/* Header: Checkbox + Position, drag indicator, rotation badge, source badge */}
        <div className="flex items-center justify-between gap-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <label
              className="flex items-center gap-1.5 cursor-pointer select-none min-w-0"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onClick={(e) => {
                  shiftKeyRef.current = e.shiftKey
                }}
                onChange={() => {
                  const shift = shiftKeyRef.current
                  shiftKeyRef.current = false
                  onToggleSelect(item.uid, shift)
                }}
                aria-label={`Select position ${index + 1}`}
                className="h-4 w-4 shrink-0 cursor-pointer rounded border border-input-border bg-background accent-accent dark:[color-scheme:dark] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              />
              <span
                className={`text-[11px] font-semibold tabular-nums ${
                  isHighlighted ? 'text-accent-text' : 'text-foreground'
                }`}
              >
                Pos {index + 1}
              </span>
            </label>
            {isHighlighted && (
              <span
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-accent-subtle text-accent-text"
                aria-hidden="true"
              >
                <Move className="h-2.5 w-2.5" />
              </span>
            )}
            {item.rotation !== 0 && (
              <span className="shrink-0 rounded border border-warning/35 bg-warning-subtle px-1 py-0.2 font-mono text-[10px] font-semibold text-warning">
                {item.rotation}°
              </span>
            )}
          </div>

          <span
            title={badgeText}
            className={`max-w-[54%] truncate rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isSecondaryFile
                ? 'border border-success/35 bg-success-subtle font-semibold text-success'
                : 'bg-surface-2 text-muted'
            }`}
          >
            {badgeText}
          </span>
        </div>

        {/* Thumbnail stage */}
        {isBlank ? (
          <div className="aspect-[3/4] flex flex-col items-center justify-center gap-1.5 rounded-md border-2 border-dashed border-border bg-surface/60 text-muted">
            <FileText className="h-5 w-5 text-muted/70" aria-hidden="true" />
            <span className="text-[11px] font-medium">Blank page</span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onZoom(item)}
            aria-label={`Zoom ${fileLabel} page ${item.page}`}
            className="group/preview relative aspect-[3/4] w-full overflow-hidden rounded-md border border-border/60 bg-surface-2/70 p-1.5 text-left transition-colors hover:border-accent cursor-pointer"
          >
            <PdfThumbnailCanvas
              doc={doc}
              page={item.page}
              rotation={item.rotation}
              title={`${fileLabel} page ${item.page}`}
              className="p-1"
            />
            <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-overlay opacity-0 transition-opacity group-hover/preview:opacity-100">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-accent text-accent-foreground shadow-sm">
                <ZoomIn className="h-4 w-4" aria-hidden="true" />
              </span>
            </span>
          </button>
        )}

        {/* Controls: compact 36x36px primary actions + overflow menu below md; full inline bar on desktop */}
        {isMobileTile ? (
          <div className="flex items-center justify-between gap-1.5 pt-0.5 text-muted">
            <button
              type="button"
              onClick={() => onRotateRight(item.uid)}
              aria-label={`Rotate position ${index + 1} clockwise`}
              title="Rotate right 90°"
              className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-2/70 text-foreground transition-colors hover:bg-surface-2"
            >
              <RotateCw className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => onDelete(index)}
              aria-label={`Delete position ${index + 1}`}
              title="Delete page"
              className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-2/70 text-muted transition-colors hover:border-danger/40 hover:bg-danger-subtle hover:text-danger"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>

            <div ref={menuContainerRef} className="relative">
              <button
                ref={menuTriggerRef}
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                aria-label={`More actions for position ${index + 1}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-testid={`tile-more-actions-${index}`}
                title="More actions"
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-2/70 text-foreground transition-colors hover:bg-surface-2"
              >
                <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  data-tile-menu="open"
                  aria-label={`Position ${index + 1} actions`}
                  className={`absolute z-30 flex w-44 flex-col gap-0.5 rounded-xl border border-card-border bg-surface p-1 shadow-lg ${
                    index < 2 ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
                  } ${index % 2 === 0 ? 'left-0' : 'right-0'}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={index === 0}
                    onClick={() => {
                      setMenuOpen(false)
                      onMoveLeft(index)
                    }}
                    aria-label={`Move position ${index + 1} earlier`}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    <span>Move earlier</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={index === total - 1}
                    onClick={() => {
                      setMenuOpen(false)
                      onMoveRight(index)
                    }}
                    aria-label={`Move position ${index + 1} later`}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    <span>Move later</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      onRotateLeft(item.uid)
                    }}
                    aria-label={`Rotate position ${index + 1} counter-clockwise`}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                  >
                    <RotateCcw className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    <span>Rotate left 90°</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      onDuplicate(index)
                    }}
                    aria-label={`Duplicate position ${index + 1}`}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                  >
                    <Copy className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    <span>Duplicate page</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      onInsertBlankAfter(index)
                    }}
                    aria-label={`Insert blank page after position ${index + 1}`}
                    data-testid={`tile-insert-blank-inline-${index}`}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                  >
                    <FilePlus2 className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    <span>Insert blank after</span>
                  </button>
                  {!isBlank && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false)
                        onZoom(item)
                      }}
                      aria-label={`Inspect position ${index + 1} in zoom view`}
                      className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                    >
                      <ZoomIn className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                      <span>Zoom preview</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-x-0.5 gap-y-1 pt-0.5 text-muted">
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => onMoveLeft(index)}
                disabled={index === 0}
                aria-label={`Move position ${index + 1} earlier`}
                title="Move earlier"
                className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onMoveRight(index)}
                disabled={index === total - 1}
                aria-label={`Move position ${index + 1} later`}
                title="Move later"
                className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => onRotateLeft(item.uid)}
              aria-label={`Rotate position ${index + 1} counter-clockwise`}
              title="Rotate left 90°"
              className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => onRotateRight(item.uid)}
              aria-label={`Rotate position ${index + 1} clockwise`}
              title="Rotate right 90°"
              className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => onDuplicate(index)}
              aria-label={`Duplicate position ${index + 1}`}
              title="Duplicate page"
              className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {!isBlank && (
              <button
                type="button"
                onClick={() => onZoom(item)}
                aria-label={`Inspect position ${index + 1} in zoom view`}
                title="Zoom preview"
                className="rounded p-1 transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
              >
                <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => onDelete(index)}
              aria-label={`Delete position ${index + 1}`}
              title="Delete page"
              className="rounded p-1 transition-colors hover:bg-danger-subtle hover:text-danger cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </article>

      {/* Insert-between blank page affordance (desktop hover) */}
      {!isMobileTile && (
        <button
          type="button"
          onClick={() => onInsertBlankAfter(index)}
          aria-label={`Insert blank page after position ${index + 1}`}
          title="Insert blank page here"
          data-testid={`tile-insert-blank-desktop-${index}`}
          className="hidden md:flex absolute -right-3 top-1/2 z-10 h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full bg-accent text-accent-foreground opacity-0 shadow-md ring-2 ring-surface transition-all hover:scale-110 hover:bg-accent-hover focus:opacity-100 group-hover/slot:opacity-100 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
