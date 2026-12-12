'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  FilePlus2,
  LayoutGrid,
  ListFilter,
  Plus,
  RotateCcw,
  Undo2,
} from 'lucide-react'
import FilePickerButton from '@/components/FilePickerButton'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { usePdfDocumentCache } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import ZoomDialog from '@/components/tool/ZoomDialog'
import OrganizerTile from '@/components/organize/OrganizerTile'
import {
  rotateTurn,
  shortFileLabel,
  type OmittedPage,
  type OrganizerItem,
  type QuarterTurn,
  type SourcePdf,
} from '@/components/organize/types'
import { useFileJob } from '@/hooks/useFileJob'
import { buildMultiFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatBytes, formatPages } from '@/lib/format'
import {
  MAX_TOTAL_UPLOAD_MB,
  exceedsUploadBudget,
  fitToBudget,
  totalBytes,
} from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'

const MAX_OUTPUT_PAGES = 3000
/** Tiles mounted per load-more batch (ported from #53): at the 300-page source
 * cap (or 3000 via duplication) rendering every tile up front means thousands
 * of DOM articles/buttons/tab stops; canvases lazy-load but DOM cost does not. */
const TILE_BATCH_STEP = 24

type OrganizePlanEntry =
  | { file: number; page: number; rotation: QuarterTurn }
  | { type: 'blank'; rotation?: QuarterTurn }

type OrganizeArgs = { files: File[]; plan: string }

const organizeSubmitter = ({ files, plan }: OrganizeArgs) =>
  submitJob('/api/v1/organize', buildMultiFileFormData(files, { plan }))

interface ZoomTarget {
  fileId: string
  fileLabel: string
  page: number
  rotation: QuarterTurn
}

export default function OrganizePage() {
  const [sources, setSources] = useState<SourcePdf[]>([])
  const [items, setItems] = useState<OrganizerItem[]>([])
  const [undoStack, setUndoStack] = useState<OrganizerItem[][]>([])
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [showRangeBar, setShowRangeBar] = useState(false)
  const [rangeInput, setRangeInput] = useState('')
  const [rangeTargetFileId, setRangeTargetFileId] = useState<string>('')
  const [omittedExpanded, setOmittedExpanded] = useState(true)
  const [localBudgetNotice, setLocalBudgetNotice] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(TILE_BATCH_STEP)
  const [zoomTarget, setZoomTarget] = useState<ZoomTarget | null>(null)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const fileCounterRef = useRef(0)
  const tileCounterRef = useRef(0)
  const hydratedFileIdsRef = useRef<Set<string>>(new Set())

  const nextUid = useCallback(() => {
    tileCounterRef.current += 1
    return `tile-${tileCounterRef.current}`
  }, [])

  const docCache = usePdfDocumentCache(sources)
  const job = useFileJob<OrganizeArgs>(organizeSubmitter)

  const sourceFiles = useMemo(() => sources.map((source) => source.file), [sources])
  const totalSize = useMemo(() => totalBytes(sourceFiles), [sourceFiles])
  const overBudget = exceedsUploadBudget(sourceFiles)

  const sourceIndexById = useMemo(() => {
    const map = new Map<string, number>()
    sources.forEach((source, index) => map.set(source.id, index))
    return map
  }, [sources])

  const sourceById = useMemo(() => {
    const map = new Map<string, SourcePdf>()
    sources.forEach((source) => map.set(source.id, source))
    return map
  }, [sources])

  // Populate every page of newly parsed PDFs immediately (zero typing required).
  useEffect(() => {
    const additions: OrganizerItem[] = []
    for (const source of sources) {
      if (hydratedFileIdsRef.current.has(source.id)) continue
      const cached = docCache[source.id]
      if (!cached || cached.loading || cached.pageCount <= 0) continue
      hydratedFileIdsRef.current.add(source.id)
      for (let page = 1; page <= cached.pageCount; page += 1) {
        additions.push({
          uid: nextUid(),
          kind: 'page',
          fileId: source.id,
          page,
          rotation: 0,
        })
      }
    }
    if (additions.length > 0) {
      setItems((previous) => [...previous, ...additions])
    }
  }, [sources, docCache, nextUid])

  // Keep the range-spec file selector pointed at a live file.
  useEffect(() => {
    if (sources.length === 0) {
      setRangeTargetFileId('')
    } else if (!sources.some((s) => s.id === rangeTargetFileId)) {
      setRangeTargetFileId(sources[0].id)
    }
  }, [sources, rangeTargetFileId])

  const commitItems = useCallback((updater: (previous: OrganizerItem[]) => OrganizerItem[]) => {
    setItems((previous) => {
      const next = updater(previous)
      if (next === previous) return previous
      setUndoStack((stack) => [...stack.slice(-29), previous])
      return next
    })
  }, [])

  // Single budget-aware entry point used by BOTH the toolbar picker and the
  // ToolShell dropzone: the drop path previously appended unconditionally, so
  // over-30MB sets were only blocked at submit — after parsing/rendering every
  // page. fitToBudget runs first here for every path.
  const handleFilesAccepted = useCallback(
    (incoming: File[]) => {
      const pdfs = incoming.filter(
        (file) => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'),
      )
      if (pdfs.length === 0) return
      const { accepted, skipped } = fitToBudget(sourceFiles, pdfs)
      if (accepted.length > 0) {
        const added: SourcePdf[] = accepted.map((file) => {
          fileCounterRef.current += 1
          return {
            id: `pdf-${fileCounterRef.current}`,
            file,
            label: shortFileLabel(file.name),
          }
        })
        setSources((previous) => [...previous, ...added])
      }
      setLocalBudgetNotice(
        skipped.length > 0
          ? `${skipped.length} file${skipped.length === 1 ? '' : 's'} not added — ${
              skipped.length === 1 ? 'it' : 'they'
            } would push this request over the ${MAX_TOTAL_UPLOAD_MB} MB limit.`
          : null,
      )
    },
    [sourceFiles],
  )

  const handleResetAll = useCallback(() => {
    setSources([])
    setItems([])
    setUndoStack([])
    setDragIndex(null)
    setDragOverIndex(null)
    setShowRangeBar(false)
    setRangeInput('')
    setLocalBudgetNotice(null)
    setVisibleCount(TILE_BATCH_STEP)
    setZoomTarget(null)
    setIsPreviewOpen(false)
    hydratedFileIdsRef.current.clear()
    job.reset()
  }, [job])

  const handleResetOrder = useCallback(() => {
    const baseline: OrganizerItem[] = []
    for (const source of sources) {
      const count = docCache[source.id]?.pageCount ?? 0
      for (let page = 1; page <= count; page += 1) {
        baseline.push({
          uid: nextUid(),
          kind: 'page',
          fileId: source.id,
          page,
          rotation: 0,
        })
      }
    }
    commitItems(() => baseline)
  }, [sources, docCache, nextUid, commitItems])

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack
      const previous = stack[stack.length - 1]
      setItems(previous)
      return stack.slice(0, -1)
    })
  }, [])

  const handleAddBlankPage = useCallback(() => {
    commitItems((previous) => [
      ...previous,
      { uid: nextUid(), kind: 'blank', rotation: 0 },
    ])
  }, [commitItems, nextUid])

  const handleInsertBlankAfter = useCallback(
    (index: number) => {
      commitItems((previous) => {
        const next = [...previous]
        next.splice(index + 1, 0, { uid: nextUid(), kind: 'blank', rotation: 0 })
        return next
      })
    },
    [commitItems, nextUid],
  )

  const handleMove = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return
      commitItems((previous) => {
        if (fromIndex >= previous.length || toIndex >= previous.length) return previous
        const next = [...previous]
        const [moved] = next.splice(fromIndex, 1)
        next.splice(toIndex, 0, moved)
        return next
      })
    },
    [commitItems],
  )

  const handleMoveLeft = useCallback(
    (index: number) => {
      if (index > 0) handleMove(index, index - 1)
    },
    [handleMove],
  )

  const handleMoveRight = useCallback(
    (index: number) => {
      handleMove(index, index + 1)
    },
    [handleMove],
  )

  const handleRotate = useCallback(
    (uid: string, delta: 90 | -90) => {
      commitItems((previous) =>
        previous.map((item) =>
          item.uid === uid ? { ...item, rotation: rotateTurn(item.rotation, delta) } : item,
        ),
      )
    },
    [commitItems],
  )

  const handleRotateLeft = useCallback((uid: string) => handleRotate(uid, -90), [handleRotate])
  const handleRotateRight = useCallback((uid: string) => handleRotate(uid, 90), [handleRotate])

  const handleDuplicate = useCallback(
    (index: number) => {
      commitItems((previous) => {
        const target = previous[index]
        if (!target) return previous
        const copy: OrganizerItem = { ...target, uid: nextUid() }
        const next = [...previous]
        next.splice(index + 1, 0, copy)
        return next
      })
    },
    [commitItems, nextUid],
  )

  const handleDelete = useCallback(
    (index: number) => {
      commitItems((previous) => previous.filter((_, idx) => idx !== index))
    },
    [commitItems],
  )

  const handleRestoreOmitted = useCallback(
    (omitted: OmittedPage) => {
      commitItems((previous) => [
        ...previous,
        {
          uid: nextUid(),
          kind: 'page',
          fileId: omitted.fileId,
          page: omitted.page,
          rotation: 0,
        },
      ])
    },
    [commitItems, nextUid],
  )

  const handleZoom = useCallback(
    (item: OrganizerItem) => {
      if (item.kind !== 'page') return
      const source = sourceById.get(item.fileId)
      setZoomTarget({
        fileId: item.fileId,
        fileLabel: source?.label ?? 'Document',
        page: item.page,
        rotation: item.rotation,
      })
    },
    [sourceById],
  )

  const handleDragStart = useCallback((index: number, event: DragEvent<HTMLElement>) => {
    setDragIndex(index)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
  }, [])

  const handleDragOver = useCallback((index: number, event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDragOverIndex(index)
  }, [])

  const handleDrop = useCallback(
    (targetIndex: number, event: DragEvent<HTMLElement>) => {
      event.preventDefault()
      const from = dragIndex ?? Number(event.dataTransfer.getData('text/plain'))
      if (Number.isInteger(from) && from !== targetIndex) {
        handleMove(from, targetIndex)
      }
      setDragIndex(null)
      setDragOverIndex(null)
    },
    [dragIndex, handleMove],
  )

  const handleDragEnd = useCallback(() => {
    setDragIndex(null)
    setDragOverIndex(null)
  }, [])

  // Range spec parser (synced with frontend/src/lib/pageRanges.ts)
  const targetFileId = rangeTargetFileId || sources[0]?.id || ''
  const targetDoc = targetFileId ? docCache[targetFileId] : undefined
  const targetTotalPages =
    targetDoc && !targetDoc.loading && targetDoc.pageCount > 0 ? targetDoc.pageCount : undefined
  const parsedRange = useMemo(
    () => (rangeInput.trim() ? parsePageSpec(rangeInput, targetTotalPages) : null),
    [rangeInput, targetTotalPages],
  )

  const handleApplyRange = useCallback(() => {
    if (!targetFileId || !parsedRange || !parsedRange.valid) return
    const replacement: OrganizerItem[] = parsedRange.pages.map((page) => ({
      uid: nextUid(),
      kind: 'page',
      fileId: targetFileId,
      page,
      rotation: 0,
    }))
    commitItems((previous) => {
      if (sources.length <= 1) return replacement
      const withoutTarget = previous.filter(
        (item) => item.kind !== 'page' || item.fileId !== targetFileId,
      )
      return [...withoutTarget, ...replacement]
    })
  }, [targetFileId, parsedRange, nextUid, commitItems, sources.length])

  // Deleted original pages available to restore
  const omittedPages = useMemo<OmittedPage[]>(() => {
    const present = new Set<string>()
    for (const item of items) {
      if (item.kind === 'page') {
        present.add(`${item.fileId}:${item.page}`)
      }
    }
    const omitted: OmittedPage[] = []
    sources.forEach((source, fileIndex) => {
      const count = docCache[source.id]?.pageCount ?? 0
      for (let page = 1; page <= count; page += 1) {
        if (!present.has(`${source.id}:${page}`)) {
          omitted.push({
            fileId: source.id,
            fileIndex,
            label: source.label,
            page,
          })
        }
      }
    })
    return omitted
  }, [items, sources, docCache])

  const encryptedSources = useMemo(
    () => sources.filter((source) => docCache[source.id]?.isEncrypted),
    [sources, docCache],
  )
  const failedSources = useMemo(
    () =>
      sources.filter((source) => {
        const entry = docCache[source.id]
        return Boolean(entry?.error && !entry.isEncrypted)
      }),
    [sources, docCache],
  )
  const anyLoading = useMemo(
    () => sources.some((source) => docCache[source.id]?.loading ?? true),
    [sources, docCache],
  )

  const exceedsOutputCap = items.length > MAX_OUTPUT_PAGES
  const visibleItems = items.slice(0, visibleCount)
  const remainingTileCount = Math.max(0, items.length - visibleItems.length)
  const submitDisabled =
    items.length === 0 ||
    overBudget ||
    exceedsOutputCap ||
    encryptedSources.length > 0 ||
    job.isSubmitting

  const handleSubmit = useCallback(async () => {
    if (submitDisabled || sourceFiles.length === 0) return
    const plan: OrganizePlanEntry[] = []
    for (const item of items) {
      if (item.kind === 'blank') {
        plan.push(
          item.rotation !== 0 ? { type: 'blank', rotation: item.rotation } : { type: 'blank' },
        )
      } else {
        const fileIndex = sourceIndexById.get(item.fileId)
        if (fileIndex === undefined) continue
        plan.push({
          file: fileIndex,
          page: item.page,
          rotation: item.rotation,
        })
      }
    }
    if (plan.length === 0) return
    await job.submit({ files: sourceFiles, plan: JSON.stringify(plan) })
  }, [submitDisabled, sourceFiles, items, sourceIndexById, job])

  const workspace = (
    <div className="flex min-w-0 flex-col gap-3.5">
      {/* Top Document Action Bar */}
      <section
        aria-label="Document controls"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-card-border bg-surface px-3.5 py-2.5 shadow-sm"
      >
        {/* Left: File & Output Summary */}
        <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
          <span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
          <span className="text-foreground">
            {sources.length} {sources.length === 1 ? 'file' : 'files'}
          </span>
          <span aria-hidden="true">·</span>
          <span className={overBudget ? 'font-mono text-danger' : 'font-mono tabular-nums'}>
            {formatBytes(totalSize)} of {MAX_TOTAL_UPLOAD_MB} MB
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-semibold text-foreground">
            {formatPages(items.length)} in output
          </span>
        </div>

        {/* Middle: Workspace Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton
            accept="application/pdf,.pdf"
            multiple
            ariaLabel="Add PDF"
            onFilesSelected={handleFilesAccepted}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add PDF</span>
          </FilePickerButton>

          <button
            type="button"
            onClick={handleAddBlankPage}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
          >
            <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>+ Blank page</span>
          </button>

          <div className="mx-0.5 hidden h-4 w-px bg-border sm:block" aria-hidden="true" />

          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Undo</span>
          </button>

          <button
            type="button"
            onClick={handleResetOrder}
            disabled={sources.length === 0}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset</span>
          </button>

          <button
            type="button"
            aria-pressed={showRangeBar}
            onClick={() => setShowRangeBar((open) => !open)}
            className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
              showRangeBar
                ? 'border-accent bg-accent-subtle text-accent-text'
                : 'border-border bg-background/60 text-muted hover:text-foreground'
            }`}
          >
            <ListFilter className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Range spec</span>
          </button>
        </div>

        {/* Right: Primary CTA */}
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={submitDisabled}
          className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-accent px-4 text-xs font-semibold text-accent-foreground shadow-sm transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm"
        >
          <span>Organize PDF</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </section>

      {/* Collapsible Range Spec Bar */}
      {showRangeBar && (
        <section
          aria-label="Page range specification"
          className="flex flex-col gap-2 rounded-xl border border-card-border bg-surface px-3.5 py-3 shadow-sm sm:flex-row sm:items-center"
        >
          {sources.length > 1 && (
            <label className="flex items-center gap-2 text-xs font-medium text-muted">
              <span className="shrink-0">File:</span>
              <select
                value={targetFileId}
                onChange={(e) => setRangeTargetFileId(e.target.value)}
                className="h-9 rounded-lg border border-input-border bg-background px-2.5 text-xs font-medium text-foreground focus:border-accent focus:outline-none"
              >
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.file.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="flex flex-1 flex-col gap-1 min-w-0 sm:flex-row sm:items-center sm:gap-2">
            <label htmlFor="organize-range-spec" className="sr-only">
              Page range specification
            </label>
            <input
              id="organize-range-spec"
              type="text"
              value={rangeInput}
              onChange={(e) => setRangeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && parsedRange?.valid) {
                  e.preventDefault()
                  handleApplyRange()
                }
              }}
              placeholder="Enter page range (e.g. 1-10, 15-20 or all)"
              className="h-9 flex-1 rounded-lg border border-input-border bg-background px-3 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
            />
            <button
              type="button"
              onClick={handleApplyRange}
              disabled={!parsedRange?.valid}
              className="inline-flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-accent px-3.5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              Apply range
            </button>
          </div>
          {parsedRange && !parsedRange.valid && parsedRange.error && (
            <p className="text-xs font-medium text-danger sm:ml-2">{parsedRange.error}</p>
          )}
          {parsedRange?.valid && (
            <p className="text-xs text-muted sm:ml-2">
              Selects {formatPages(parsedRange.pages.length)}
            </p>
          )}
        </section>
      )}

      {localBudgetNotice && <AlertBanner>{localBudgetNotice}</AlertBanner>}

      {encryptedSources.length > 0 && (
        <AlertBanner>
          {encryptedSources.map((s) => s.file.name).join(', ')} is password-protected.{' '}
          <Link href="/unlock" className="underline font-semibold">
            Unlock it first
          </Link>{' '}
          before organizing its pages.
        </AlertBanner>
      )}

      {failedSources.length > 0 && (
        <AlertBanner>
          Could not read {failedSources.map((s) => s.file.name).join(', ')}. The file may be
          corrupt or unsupported.
        </AlertBanner>
      )}

      {exceedsOutputCap && (
        <AlertBanner>
          Output has {items.length} pages, which exceeds the {MAX_OUTPUT_PAGES.toLocaleString()}{' '}
          page limit per request. Remove some pages before exporting.
        </AlertBanner>
      )}

      {/* Full-Width Thumbnail Workspace Card */}
      <section
        aria-label="Page organizer workspace"
        className="overflow-hidden rounded-2xl border border-card-border bg-surface shadow-sm"
      >
        <ScrollableRegion
          variant="custom"
          aria-label="Reorganized page preview"
          className="max-h-[62vh] overflow-y-auto p-4 sm:p-5"
        >
          {items.length > 0 ? (
            <>
              <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                {visibleItems.map((item, index) => {
                const isPage = item.kind === 'page'
                const source = isPage ? sourceById.get(item.fileId) : undefined
                const fileIndex = isPage ? (sourceIndexById.get(item.fileId) ?? 0) : -1
                const doc = isPage ? (docCache[item.fileId]?.doc ?? null) : null
                return (
                  <OrganizerTile
                    key={item.uid}
                    item={item}
                    index={index}
                    total={items.length}
                    doc={doc}
                    fileIndex={fileIndex}
                    fileLabel={source?.label ?? 'Document'}
                    isDragging={dragIndex === index}
                    isDragTarget={dragOverIndex === index && dragIndex !== index}
                    onDragStart={handleDragStart}
                    onDragOver={handleDragOver}
                    onDrop={handleDrop}
                    onDragEnd={handleDragEnd}
                    onMoveLeft={handleMoveLeft}
                    onMoveRight={handleMoveRight}
                    onRotateLeft={handleRotateLeft}
                    onRotateRight={handleRotateRight}
                    onDuplicate={handleDuplicate}
                    onZoom={handleZoom}
                    onDelete={handleDelete}
                    onInsertBlankAfter={handleInsertBlankAfter}
                  />
                )
                })}
              </div>
              {remainingTileCount > 0 && (
                <div className="mt-3 flex items-center justify-between">
                  <span className="text-[11px] text-muted">
                    Showing {visibleItems.length} of {items.length} pages
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleCount((count) => count + TILE_BATCH_STEP)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-3 text-xs font-medium text-foreground hover:bg-background"
                  >
                    Load {Math.min(TILE_BATCH_STEP, remainingTileCount)} more
                  </button>
                </div>
              )}
            </>
          ) : anyLoading ? (
            <div className="flex min-h-[260px] flex-col items-center justify-center gap-2 text-center text-xs text-muted">
              <LayoutGrid className="h-7 w-7 animate-pulse text-muted/50" aria-hidden="true" />
              <span>Loading PDF pages…</span>
            </div>
          ) : (
            <div className="flex min-h-[260px] flex-col items-center justify-center gap-3 text-center text-xs text-muted">
              <LayoutGrid className="h-7 w-7 text-muted/50" aria-hidden="true" />
              <p className="max-w-[34ch]">
                No pages in the output yet. Restore omitted pages below, insert a blank page, or
                reset to restore the original order.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleAddBlankPage}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-3 text-xs font-medium text-foreground hover:bg-background"
                >
                  + Blank page
                </button>
                {omittedPages.length > 0 && (
                  <button
                    type="button"
                    onClick={handleResetOrder}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground hover:bg-accent-hover"
                  >
                    Restore all pages
                  </button>
                )}
              </div>
            </div>
          )}
        </ScrollableRegion>

        {/* Collapsible Omitted Pages Strip */}
        {(omittedPages.length > 0 || items.length > 10) && (
          <div className="border-t border-border bg-background/60 px-4 py-3 sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {omittedPages.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setOmittedExpanded((expanded) => !expanded)}
                  aria-expanded={omittedExpanded}
                  className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground"
                >
                  <span>Omitted pages ({omittedPages.length})</span>
                  {omittedExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span className="text-xs text-muted">All uploaded pages included</span>
              )}

              {items.length > 10 && (
                <span className="text-[11px] text-muted">
                  Scroll grid to view all {items.length} pages
                </span>
              )}
            </div>

            {omittedPages.length > 0 && omittedExpanded && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {omittedPages.map((omitted) => (
                  <button
                    key={`${omitted.fileId}-${omitted.page}`}
                    type="button"
                    onClick={() => handleRestoreOmitted(omitted)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-accent hover:bg-surface"
                  >
                    <Undo2 className="h-3 w-3 text-accent" aria-hidden="true" />
                    <span>
                      Restore{' '}
                      {sources.length > 1
                        ? `${omitted.label} · p.${omitted.page}`
                        : `p.${omitted.page}`}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )

  return (
    <>
      <ToolShell
        icon={<LayoutGrid className="h-5 w-5" />}
        title="Organize PDF"
        subtitle="Reorder, rotate, duplicate, delete, or combine PDF pages visually."
        files={sourceFiles}
        onFilesAccepted={handleFilesAccepted}
        onReset={handleResetAll}
        onRetry={job.reset}
        fileMeta={items.length > 0 ? `${formatPages(items.length)} in output` : undefined}
        job={job}
        onSubmit={handleSubmit}
        submitDisabled={submitDisabled}
        dropzoneText="Drop one or more PDF files here, or click to select"
        dropzoneHint={`All pages appear immediately as interactive thumbnails. Up to ${MAX_TOTAL_UPLOAD_MB} MB total across all PDFs.`}
        workspace={workspace}
        busyMessage="Organizing PDF pages..."
        doneTitle="PDF Reorganized!"
        doneBody="Your reorganized PDF file is ready. Click below to download."
        downloadLabel="Download Organized PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Organization Failed"
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('organized', sourceFiles[0]?.name)}
        />
      )}

      <ZoomDialog
        open={zoomTarget !== null}
        onClose={() => setZoomTarget(null)}
        title={
          zoomTarget
            ? `${zoomTarget.fileLabel} · Page ${zoomTarget.page}${
                zoomTarget.rotation ? ` (${zoomTarget.rotation}°)` : ''
              }`
            : 'Page preview'
        }
        subtitle="Inspect page layout and rotation in high resolution."
      >
        {zoomTarget && (
          <PdfThumbnailCanvas
            doc={docCache[zoomTarget.fileId]?.doc ?? null}
            page={zoomTarget.page}
            rotation={zoomTarget.rotation}
            title={`${zoomTarget.fileLabel} Page ${zoomTarget.page} Zoom Preview`}
            eager
            className="p-3"
          />
        )}
      </ZoomDialog>
    </>
  )
}
