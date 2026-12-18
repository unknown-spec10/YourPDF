'use client'

import dynamic from 'next/dynamic'
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Layers, Plus, ZoomIn, FileText, ArrowLeftRight, ListOrdered, ArrowUpDown, GripVertical } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import OrderedListToolbar, { compareFileNames } from '@/components/tool/OrderedListToolbar'
import ReorderControls from '@/components/tool/ReorderControls'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useDragReorder } from '@/hooks/useDragReorder'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrlMap } from '@/hooks/useObjectUrlMap'
import { moveAt, swapAt, useOrderedList } from '@/hooks/useOrderedList'
import { submitJob, buildMultiFileFormData } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { parsePageSpec } from '@/lib/pageRanges'
import { formatBytes, formatPages } from '@/lib/format'
import { MAX_MERGE_PLAN_BLOCKS, MAX_MERGE_PLAN_PAGES } from '@/lib/limits'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCountsWithStatus } from '@/components/pdf/usePdfDocument'
import { PREVIEW_TILE_LIMIT, PreviewOverflowTile } from '@/components/tool/PreviewPane'
import {
  PREVIEW_ZOOM_OVERLAY_CLASS,
  PreviewTriggerButton,
} from '@/components/tool/PreviewTriggerButton'

const InlinePdfUnlockCard = dynamic(() => import('@/components/pdf/InlinePdfUnlockCard'), {
  ssr: false,
  loading: () => (
    <div className="w-full rounded-xl border border-card-border bg-surface p-4 text-center text-xs text-muted">
      Loading unlock form…
    </div>
  ),
})

type MergeArgs = { files: File[]; plan?: string; addBookmarks?: boolean }

const mergeSubmitter = ({ files, plan, addBookmarks }: MergeArgs) => {
  const params: Record<string, string | boolean> = {}
  if (plan) params.plan = plan
  if (addBookmarks) params.add_bookmarks = true
  return submitJob(
    '/api/v1/merge',
    buildMultiFileFormData(files, Object.keys(params).length > 0 ? params : undefined),
  )
}

type MergeMode = 'simple' | 'custom'

interface SequenceBlock {
  id: string
  fileKey: string
  pages: string
}

const FILE_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16']

const fileColor = (index: number): string => FILE_COLORS[((index % FILE_COLORS.length) + FILE_COLORS.length) % FILE_COLORS.length]

interface ZoomTarget {
  fileUrl: string
  page: number
  title: string
  subtitle: string
}

export default function MergePage() {
  const {
    entries: fileEntries,
    items: files,
    append: appendFiles,
    move: moveFile,
    moveUp: moveFileUp,
    moveDown: moveFileDown,
    sortBy: sortFilesBy,
    remove: removeFile,
    removeByKey: removeFileByKey,
    replaceByKey: replaceFileByKey,
    reset: resetFiles,
  } = useOrderedList<File>()
  const [mode, setMode] = useState<MergeMode>('simple')
  const [addBookmarks, setAddBookmarks] = useState(false)
  const [hasEditedPlan, setHasEditedPlan] = useState(false)
  const [focusedBlockInputId, setFocusedBlockInputId] = useState<string | null>(null)
  const fileKeys = useMemo(() => fileEntries.map((entry) => entry.key), [fileEntries])
  // URLs follow the file list by key; the hook revokes a departed file's URL and everything
  // on unmount, so no page-local revoke bookkeeping is needed.
  const fileUrls = useObjectUrlMap(files, (_, index) => fileEntries[index]?.key ?? String(index))
  const pageCountEntries = useMemo(
    () =>
      fileEntries.map(({ key, item }) => ({
        key,
        url: fileUrls[key],
        file: item,
      })),
    [fileEntries, fileUrls],
  )
  const { counts: pageCounts, encryptedKeys } = usePdfPageCountsWithStatus(pageCountEntries)
  const hasEncryptedFiles = fileKeys.some((key) => Boolean(encryptedKeys[key]))
  const [blocks, setBlocks] = useState<SequenceBlock[]>([])
  // "Interleave pages" emits one block per page of every file, and the API refuses a plan above
  // MAX_MERGE_PLAN_BLOCKS blocks, so the preset says why instead of building one it cannot send.
  const countsKnown = fileKeys.every((key) => pageCounts[key] !== undefined)
  const interleaveSections = fileKeys.reduce((sum, key) => sum + (pageCounts[key] ?? 1), 0)
  const interleaveTooLarge = countsKnown && interleaveSections > MAX_MERGE_PLAN_BLOCKS
  const [addFileKey, setAddFileKey] = useState<string>('')
  const [zoom, setZoom] = useState<ZoomTarget | null>(null)
  const blockCounter = useRef(0)

  const job = useFileJob<MergeArgs>(mergeSubmitter)

  // Keep the "add block" selector pointed at a live file.
  useEffect(() => {
    if (fileKeys.length === 0) {
      setAddFileKey('')
    } else if (!fileKeys.includes(addFileKey)) {
      setAddFileKey(fileKeys[0])
    }
  }, [fileKeys, addFileKey])

  const makeBlock = (fileKey: string, pages: string): SequenceBlock => ({
    id: `block-${Date.now()}-${blockCounter.current++}`,
    fileKey,
    pages,
  })

  const handleFilesAccepted = (next: File[]) => {
    const added = appendFiles(next)
    if (added.length === 0) return
    setBlocks((prev) => [...prev, ...added.map(({ key }) => makeBlock(key, 'all'))])
  }

  const [formError, setFormError] = useState<string | null>(null)

  const handleFileUnlocked = useCallback(
    (key: string, unlockedFile: File) => {
      replaceFileByKey(key, unlockedFile)
      setFormError(null)
    },
    [replaceFileByKey],
  )

  const handleRemove = (index: number) => {
    const key = fileEntries[index]?.key
    removeFile(index)
    setHasEditedPlan(true)
    if (key !== undefined) {
      setBlocks((prev) => prev.filter((b) => b.fileKey !== key))
    }
  }

  const handleAddBlock = () => {
    const key = addFileKey || fileKeys[0]
    if (!key) return
    setHasEditedPlan(true)
    setBlocks((prev) => [...prev, makeBlock(key, 'all')])
  }

  const handleBlockPagesChange = (id: string, pages: string) => {
    setHasEditedPlan(true)
    setBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, pages } : b)))
  }

  const handleBlockMoveUp = (index: number) => {
    setHasEditedPlan(true)
    setBlocks((prev) => swapAt(prev, index, index - 1))
  }

  const handleBlockMoveDown = (index: number) => {
    setHasEditedPlan(true)
    setBlocks((prev) => swapAt(prev, index, index + 1))
  }

  const handleBlockMove = useCallback((fromIndex: number, toIndex: number) => {
    setHasEditedPlan(true)
    setBlocks((prev) => moveAt(prev, fromIndex, toIndex))
  }, [])

  const handleSortFilesAsc = useCallback(() => {
    setHasEditedPlan(true)
    sortFilesBy((a, b) => compareFileNames(a.name, b.name))
  }, [sortFilesBy])

  const handleSortFilesDesc = useCallback(() => {
    setHasEditedPlan(true)
    sortFilesBy((a, b) => compareFileNames(b.name, a.name))
  }, [sortFilesBy])

  const fileNameByKey = useMemo(() => {
    const map = new Map<string, string>()
    for (const entry of fileEntries) {
      map.set(entry.key, entry.item.name)
    }
    return map
  }, [fileEntries])

  const handleSortBlocksAsc = useCallback(() => {
    setBlocks((prev) => {
      if (prev.length < 2) return prev
      return [...prev].sort((a, b) =>
        compareFileNames(fileNameByKey.get(a.fileKey) ?? '', fileNameByKey.get(b.fileKey) ?? ''),
      )
    })
  }, [fileNameByKey])

  const handleSortBlocksDesc = useCallback(() => {
    setBlocks((prev) => {
      if (prev.length < 2) return prev
      return [...prev].sort((a, b) =>
        compareFileNames(fileNameByKey.get(b.fileKey) ?? '', fileNameByKey.get(a.fileKey) ?? ''),
      )
    })
  }, [fileNameByKey])

  const handleFileMove = useCallback(
    (fromIndex: number, toIndex: number) => {
      setHasEditedPlan(true)
      moveFile(fromIndex, toIndex)
    },
    [moveFile],
  )

  const canStartFileDrag = useCallback(
    (index: number, event: DragEvent<HTMLElement>) => {
      const key = fileEntries[index]?.key
      if (
        (key && encryptedKeys[key]) ||
        (event.target instanceof HTMLElement &&
          event.target.closest('input, textarea, select, button, a, form'))
      ) {
        return false
      }
      return true
    },
    [fileEntries, encryptedKeys],
  )

  const {
    dragIndex: fileDragIndex,
    dragOverIndex: fileDragOverIndex,
    handleDragEnd: resetFileDrag,
    getItemProps: getFileDragProps,
  } = useDragReorder(handleFileMove, { canDragStart: canStartFileDrag })

  const canStartBlockDrag = useCallback(
    (index: number, event: DragEvent<HTMLElement>) => {
      const block = blocks[index]
      if (
        (block && (focusedBlockInputId === block.id || encryptedKeys[block.fileKey])) ||
        (event.target instanceof HTMLElement &&
          event.target.closest('input, textarea, select, button, a, form'))
      ) {
        return false
      }
      return true
    },
    [blocks, focusedBlockInputId, encryptedKeys],
  )

  const {
    dragIndex: blockDragIndex,
    dragOverIndex: blockDragOverIndex,
    handleDragEnd: resetBlockDrag,
    getItemProps: getBlockDragProps,
  } = useDragReorder(handleBlockMove, { canDragStart: canStartBlockDrag })

  const handleBlockRemove = (id: string) => {
    setHasEditedPlan(true)
    const target = blocks.find((b) => b.id === id)
    if (!target) {
      setBlocks((prev) => prev.filter((b) => b.id !== id))
      return
    }
    const nextBlocks = blocks.filter((b) => b.id !== id)
    setBlocks(nextBlocks)
    // Dropping the last block of a file drops the file itself; the URL map follows the
    // file list, so removal here is just state (the hook revokes the URL).
    const stillUsed = nextBlocks.some((b) => b.fileKey === target.fileKey)
    if (!stillUsed) {
      const key = target.fileKey
      removeFileByKey(key)
    }
  }

  const handlePresetAppend = () => {
    setBlocks(fileKeys.map((key) => makeBlock(key, 'all')))
  }

  const handlePresetReverse = () => {
    setBlocks([...fileKeys].reverse().map((key) => makeBlock(key, 'all')))
  }

  const handlePresetInterleave = () => {
    if (fileKeys.length === 0 || interleaveTooLarge) return
    const totals = fileKeys.map((key) => pageCounts[key] ?? 1)
    const maxPages = Math.max(...totals, 0)
    if (maxPages <= 0) {
      setBlocks(fileKeys.map((key) => makeBlock(key, 'all')))
      return
    }
    const next: SequenceBlock[] = []
    for (let p = 1; p <= maxPages; p++) {
      fileKeys.forEach((key, fi) => {
        const total = totals[fi] ?? 1
        if (p <= total) next.push(makeBlock(key, String(p)))
      })
    }
    setBlocks(next)
  }

  const fileIndexByKey = (key: string): number => fileKeys.indexOf(key)

  const blockDetails = blocks.map((block) => {
    const fileIndex = fileIndexByKey(block.fileKey)
    const file = fileIndex >= 0 ? files[fileIndex] : undefined
    const total = pageCounts[block.fileKey]
    // The merge endpoint parses this spec with open-start ranges allowed (-3).
    const parsed = parsePageSpec(block.pages, total, { allowOpenStart: true })
    return { block, fileIndex, file, total, parsed }
  })

  const countsLoading = blockDetails.some((d) => d.total === undefined && !encryptedKeys[d.block.fileKey])
  const hasInvalidBlock = blockDetails.some((d) => !d.parsed.valid)
  const totalOutputPages = blockDetails.reduce((sum, d) => sum + (d.parsed.valid ? d.parsed.pages.length : 0), 0)

  // Mirror the server plan budgets so an over-cap plan is refused in the UI with an
  // explanation instead of after upload (e.g. Interleave can build >200 blocks).
  const simpleTotalPages =
    fileEntries.length > 0 && fileEntries.every((e) => pageCounts[e.key] !== undefined)
      ? fileEntries.reduce((sum, e) => sum + (pageCounts[e.key] ?? 0), 0)
      : null
  const planCapError =
    mode === 'custom'
      ? blocks.length > MAX_MERGE_PLAN_BLOCKS
        ? `This plan has ${blocks.length} blocks; the limit is ${MAX_MERGE_PLAN_BLOCKS}. Remove some blocks or merge in smaller batches.`
        : totalOutputPages > MAX_MERGE_PLAN_PAGES
          ? `This plan produces ${formatPages(totalOutputPages)}; the limit is ${formatPages(MAX_MERGE_PLAN_PAGES)} per merge.`
          : null
      : simpleTotalPages !== null && simpleTotalPages > MAX_MERGE_PLAN_PAGES
        ? `These files total ${formatPages(simpleTotalPages)}; the limit is ${formatPages(MAX_MERGE_PLAN_PAGES)} per merge.`
        : null

  const outputTiles: Array<{ key: string; fileKey: string; fileIndex: number; page: number; resultIndex: number }> = []
  blockDetails.forEach((d) => {
    if (!d.parsed.valid) return
    d.parsed.pages.forEach((page) => {
      outputTiles.push({
        key: `${d.block.id}-${page}-${outputTiles.length}`,
        fileKey: d.block.fileKey,
        fileIndex: d.fileIndex,
        page,
        resultIndex: outputTiles.length + 1,
      })
    })
  })
  const visibleTiles = outputTiles.slice(0, PREVIEW_TILE_LIMIT)
  const hiddenCount = Math.max(0, outputTiles.length - visibleTiles.length)


  const handleSubmit = async () => {
    setFormError(null)
    if (hasEncryptedFiles) {
      setFormError('Unlock password-protected PDFs before merging.')
      return
    }
    if (files.length < 2) {
      setFormError('Please select at least 2 PDF files to merge.')
      return
    }
    if (planCapError) {
      setFormError(planCapError)
      return
    }
    if (mode === 'custom') {
      if (blocks.length === 0) {
        setFormError('Add at least one sequence block to merge.')
        return
      }
      if (countsLoading) {
        setFormError('Still reading page counts. Please wait a moment and try again.')
        return
      }
      const badIndex = blockDetails.findIndex((d) => !d.parsed.valid || d.fileIndex < 0)
      if (badIndex >= 0) {
        setFormError(blockDetails[badIndex].parsed.error ?? 'One or more page ranges are invalid.')
        return
      }
      const plan = blockDetails.map((d) => ({ file: d.fileIndex, pages: d.block.pages.trim() }))
      // The shell's error state renders whatever the server or the network failure was;
      // a second modal blaming "server connection" was both redundant and often wrong.
      await job.submit({ files, plan: JSON.stringify(plan), addBookmarks })
      return
    }
      // The shell's error state renders the real failure; a second modal blaming the
      // server connection was redundant and often wrong.
      await job.submit({ files, addBookmarks })
  }

  const handleReset = () => {
    // Clearing the file list is enough: the URL map and page-count hook follow it and clean up.
    resetFiles()
    setBlocks([])
    setAddFileKey('')
    setAddBookmarks(false)
    setHasEditedPlan(false)
    resetFileDrag()
    resetBlockDrag()
    setFocusedBlockInputId(null)
    setZoom(null)
    setFormError(null)
    job.reset()
  }

  const inProgress = job.isSubmitting || job.isDone || job.isError

  const modeToggle = (
    <SegmentedControl
      ariaLabel="Merge mode"
      options={[
        {
          value: 'simple',
          label: 'Simple Merge',
          description: 'Append each file whole, in order',
        },
        {
          value: 'custom',
          label: 'Custom Sequence',
          description: 'Pick pages per file, in any order',
        },
      ]}
      value={mode}
      onChange={setMode}
      groupClassName="grid grid-cols-2 gap-2 sm:gap-3"
      optionClassName={(selected) =>
        `py-2 sm:py-3 px-3 sm:px-4 rounded-lg text-sm font-semibold border transition-all cursor-pointer text-center flex flex-col gap-0.5 sm:gap-1 ${
          selected
            ? 'bg-accent/10 border-accent text-accent-text'
            : 'border-border bg-surface hover:bg-background'
        }`
      }
      optionLabelClassName="font-bold"
      descriptionClassName="text-xs text-muted font-normal"
    />
  )

  const openFileZoom = (index: number) => {
    const key = fileKeys[index]
    const url = key !== undefined ? fileUrls[key] : undefined
    if (!key || !url) return
    const total = pageCounts[key]
    setZoom({
      fileUrl: url,
      page: 1,
      title: files[index]?.name ?? `File ${index + 1}`,
      subtitle: total !== undefined ? `First page · ${formatPages(total)} total` : 'First page preview',
    })
  }

  const openTileZoom = (tile: { fileKey: string; fileIndex: number; page: number; resultIndex: number }) => {
    const url = fileUrls[tile.fileKey]
    if (!url) return
    const name = tile.fileIndex >= 0 ? files[tile.fileIndex]?.name : undefined
    setZoom({
      fileUrl: url,
      page: tile.page,
      title: `Output page ${tile.resultIndex} · source page ${tile.page}`,
      subtitle: name ?? 'Merged source file',
    })
  }

  return (
    <>
      <ToolShell
        icon={<Layers className="h-5 w-5" />}
        title="Merge PDF"
        subtitle="Combine multiple PDF files into one document in seconds."
        accept={{ 'application/pdf': ['.pdf'] }}
        dropzoneText="Drop your PDFs here"
        dropzoneHint="Add two or more PDFs to begin. You will arrange the order visually, then merge and download."
        files={files}
        onFilesAccepted={handleFilesAccepted}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={hasEditedPlan || mode === 'custom' || addBookmarks}
        fileMeta={`${files.length} PDF${files.length === 1 ? '' : 's'} · ${
          mode === 'custom' ? `${formatPages(totalOutputPages)} planned` : 'whole files'
        }`}
        job={job}
        validationError={formError ?? planCapError}
        busyMessage="Merging PDF files..."
        doneTitle="Merge Completed!"
        doneBody="Your combined PDF file is ready. Click below to download."
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('merged', files[0]?.name)}
        errorTitle="Merge Failed"
        workspace={
              <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] gap-4 sm:gap-6 lg:items-start">
                {/* Stage 01 — Plan: mode toggle plus the sequence editor (single arrangement place) */}
              <section className="animate-panel-enter flex min-w-0 flex-col gap-3 sm:gap-4">
                {modeToggle}

                {mode === 'custom' && (
                <div className="flex flex-col gap-2.5 sm:gap-4 rounded-xl border border-border bg-background p-2.5 sm:p-4 lg:border-0 lg:bg-transparent lg:p-0">
                  <p className="text-xs text-muted leading-relaxed">
                    Each block pulls pages from one file, in order. Use <code className="bg-surface px-1 py-0.5 rounded text-accent font-semibold">all</code>, ranges like <code className="bg-surface px-1 py-0.5 rounded text-accent font-semibold">1-3, 5</code>, or open-ended <code className="bg-surface px-1 py-0.5 rounded text-accent font-semibold">3-</code>.
                  </p>

                  <div className="flex flex-col gap-2 sm:gap-3">
                    {blockDetails.length === 0 && (
                      <div className="rounded-xl border border-dashed border-border bg-surface p-4 text-center">
                        <p className="text-xs text-muted leading-relaxed">No blocks yet. Use a preset above or add a section below to build your sequence.</p>
                      </div>
                    )}
                    {blockDetails.map(({ block, file, fileIndex, total, parsed }, blockIndex) => {
                      const isLocked = Boolean(encryptedKeys[block.fileKey])
                      const invalid = !isLocked && !parsed.valid
                      const url = fileUrls[block.fileKey]
                      const color = fileColor(fileIndex)
                      const isDragging = blockDragIndex === blockIndex
                      const isDragTarget = blockDragOverIndex === blockIndex
                      const isEditingRange = focusedBlockInputId === block.id || isLocked
                      const showBlockUnlock =
                        isLocked &&
                        Boolean(file) &&
                        blockDetails.findIndex((entry) => entry.block.fileKey === block.fileKey) ===
                          blockIndex
                      return (
                        <div
                          key={block.id}
                          {...getBlockDragProps(blockIndex, { disabled: isEditingRange })}
                          data-testid={`merge-block-row-${blockIndex}`}
                          className={`flex flex-col gap-2 rounded-xl border p-2.5 sm:p-3 bg-surface transition-colors ${
                            isDragTarget
                              ? 'border-accent ring-2 ring-accent/25'
                              : invalid
                                ? 'border-danger'
                                : 'border-border'
                          } ${isDragging ? 'opacity-60 cursor-grabbing' : isEditingRange ? '' : 'cursor-grab'}`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              aria-hidden="true"
                              className={`shrink-0 transition-colors ${
                                isDragTarget || isDragging
                                  ? 'text-accent cursor-grabbing'
                                  : 'text-muted/70 cursor-grab'
                              }`}
                            >
                              <GripVertical className="h-4 w-4" aria-hidden="true" />
                            </span>
                            <PreviewTriggerButton
                              onClick={() => fileIndex >= 0 && openFileZoom(fileIndex)}
                              aria-label={`Zoom first page of ${file?.name ?? 'block'}`}
                              className="relative w-11 sm:w-12 shrink-0 aspect-[3/4] rounded-lg border border-card-border bg-background overflow-hidden"
                            >
                              {url ? (
                                <>
                                  <PdfPagePreview
                                    source={url}
                                    title={`${file?.name ?? 'block'} first page`}
                                  />
                                  <span className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                                    <span className="p-1.5 rounded-full bg-accent/90 text-accent-foreground shadow-lg">
                                      <ZoomIn className="h-3.5 w-3.5" />
                                    </span>
                                  </span>
                                </>
                              ) : (
                                <span className="w-full h-full flex items-center justify-center text-muted">
                                  <FileText className="h-5 w-5" />
                                </span>
                              )}
                            </PreviewTriggerButton>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: color }} />
                                <p className="text-sm font-semibold text-foreground truncate">
                                  <span className="text-muted font-normal mr-1">#{blockIndex + 1} ·</span>
                                  {file?.name ?? 'Removed file'}
                                </p>
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                <span
                                  className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                                    isLocked
                                      ? 'border-danger/30 bg-danger-subtle text-danger'
                                      : 'border-accent/20 bg-accent/10 text-accent-text'
                                  }`}
                                >
                                  {isLocked
                                    ? 'Password-protected'
                                    : total !== undefined
                                      ? formatPages(total)
                                      : 'Reading pages…'}
                                </span>
                                {file && <span className="text-xs text-muted">{formatBytes(file.size)}</span>}
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-row items-center gap-1.5 sm:gap-2">
                            <FormField
                              label={`Page range for block ${blockIndex + 1} (${file?.name ?? 'Removed file'})`}
                              srOnlyLabel
                              className="min-w-0 flex-1"
                              invalid={invalid}
                              describedBy={invalid ? `${block.id}-error` : undefined}
                            >
                              {(fieldProps) => (
                                <input
                                  {...fieldProps}
                                  type="text"
                                  draggable={false}
                                  value={block.pages}
                                  onFocus={() => setFocusedBlockInputId(block.id)}
                                  onBlur={() =>
                                    setFocusedBlockInputId((current) => (current === block.id ? null : current))
                                  }
                                  onDragStart={(e) => {
                                    e.preventDefault()
                                    e.stopPropagation()
                                  }}
                                  onChange={(e) => handleBlockPagesChange(block.id, e.target.value)}
                                  placeholder="all, 1-3, 5"
                                  className={`w-full min-w-0 h-9 px-2.5 rounded-lg border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm ${invalid ? 'border-danger' : 'border-input-border'}`}
                                />
                              )}
                            </FormField>
                            <p className={`text-xs font-semibold shrink-0 ${invalid ? 'text-danger' : 'text-muted'}`}>
                              {parsed.valid ? formatPages(parsed.pages.length) : 'Invalid'}
                            </p>
                            <ReorderControls
                              index={blockIndex}
                              count={blocks.length}
                              onMoveUp={() => handleBlockMoveUp(blockIndex)}
                              onMoveDown={() => handleBlockMoveDown(blockIndex)}
                              onRemove={() => handleBlockRemove(block.id)}
                              moveUpLabel={`Move block ${blockIndex + 1} (${file?.name ?? 'Removed file'}) up`}
                              moveDownLabel={`Move block ${blockIndex + 1} (${file?.name ?? 'Removed file'}) down`}
                              removeLabel={`Remove block ${blockIndex + 1} (${file?.name ?? 'Removed file'})`}
                              moveUpTitle="Move block up"
                              moveDownTitle="Move block down"
                              removeTitle="Remove block"
                            />
                          </div>

                          {invalid && (
                            <p id={`${block.id}-error`} className="text-xs text-danger leading-relaxed">{parsed.error}</p>
                          )}
                          {showBlockUnlock && file && (
                            <InlinePdfUnlockCard
                              compact
                              file={file}
                              route="/merge"
                              actionVerb="merging"
                              onUnlocked={(unlockedFile) =>
                                handleFileUnlocked(block.fileKey, unlockedFile)
                              }
                              onChooseAnotherFile={() => {
                                if (fileIndex >= 0) handleRemove(fileIndex)
                              }}
                              chooseAnotherLabel="Remove file"
                              className="mt-1"
                            />
                          )}
                        </div>
                      )
                    })}
                  </div>

                  {files.length > 0 && (
                    <div className="flex flex-col sm:flex-row gap-2">
                      <FormField
                        label="File for new section"
                        srOnlyLabel
                        className="w-full sm:flex-1"
                      >
                        {(fieldProps) => (
                          <select
                            {...fieldProps}
                            value={addFileKey || fileKeys[0] || ''}
                            onChange={(e) => setAddFileKey(e.target.value)}
                            className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-foreground focus:outline-none focus:border-accent transition-colors text-sm cursor-pointer"
                          >
                            {fileEntries.map(({ key, item: file }) => (
                              <option key={key} value={key}>
                                {file.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </FormField>
                      <button
                        type="button"
                        onClick={handleAddBlock}
                        className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-border px-4 text-sm font-semibold hover:bg-surface transition-colors cursor-pointer shrink-0"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>Add section</span>
                      </button>
                    </div>
                  )}

                  {!inProgress && mode === 'custom' && (hasInvalidBlock || countsLoading || blocks.length === 0) && (
                    <p className="text-xs text-muted leading-relaxed">
                      {countsLoading
                        ? 'Reading page counts before merge…'
                        : blocks.length === 0
                          ? 'Add at least one sequence block to merge.'
                          : 'Fix the highlighted page ranges before merging.'}
                    </p>
                  )}
                  </div>
                  )}
                  {mode === 'simple' && (
                    <div className="flex flex-col gap-2 sm:gap-3">
                      <OrderedListToolbar
                        count={fileEntries.length}
                        onSortAsc={handleSortFilesAsc}
                        onSortDesc={handleSortFilesDesc}
                      />
                      {fileEntries.map(({ key, item: file }, index) => {
                        const url = fileUrls[key]
                        const total = pageCounts[key]
                        const isLocked = Boolean(encryptedKeys[key])
                        const color = fileColor(index)
                        const isDragging = fileDragIndex === index
                        const isDragTarget = fileDragOverIndex === index
                        return (
                          <div
                            key={key}
                            {...getFileDragProps(index, { disabled: isLocked })}
                            data-testid={`merge-file-row-${index}`}
                            className={`flex flex-col gap-2 rounded-xl border p-2.5 sm:p-3 bg-surface transition-colors ${
                              isLocked ? '' : 'select-none'
                            } ${
                              isDragTarget
                                ? 'border-accent ring-2 ring-accent/25'
                                : isLocked
                                  ? 'border-danger/40'
                                  : 'border-border hover:bg-surface-2/40'
                            } ${isDragging ? 'opacity-60 cursor-grabbing' : isLocked ? '' : 'cursor-grab'}`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                aria-hidden="true"
                                className={`shrink-0 transition-colors ${
                                  isDragTarget || isDragging
                                    ? 'text-accent cursor-grabbing'
                                    : 'text-muted/70 cursor-grab'
                                }`}
                              >
                                <GripVertical className="h-4 w-4" aria-hidden="true" />
                              </span>
                              <PreviewTriggerButton
                                onClick={() => openFileZoom(index)}
                                aria-label={`Zoom first page of ${file.name}`}
                                className="relative w-11 sm:w-12 shrink-0 aspect-[3/4] rounded-lg border border-card-border bg-background overflow-hidden"
                              >
                                {url ? (
                                  <>
                                    <PdfPagePreview
                                      source={url}
                                      title={`${file.name} first page`}
                                    />
                                    <span className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                                      <span className="p-1.5 rounded-full bg-accent/90 text-accent-foreground shadow-lg">
                                        <ZoomIn className="h-3.5 w-3.5" />
                                      </span>
                                    </span>
                                  </>
                                ) : (
                                  <span className="w-full h-full flex items-center justify-center text-muted">
                                    <FileText className="h-5 w-5" />
                                  </span>
                                )}
                              </PreviewTriggerButton>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: color }} />
                                  <p className="text-sm font-semibold text-foreground truncate">
                                    <span className="text-muted font-normal mr-1">#{index + 1} ·</span>
                                    {file.name}
                                  </p>
                                </div>
                                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                  <span
                                    className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                                      isLocked
                                        ? 'border-danger/30 bg-danger-subtle text-danger'
                                        : 'border-accent/20 bg-accent/10 text-accent-text'
                                    }`}
                                  >
                                    {isLocked
                                      ? 'Password-protected'
                                      : total !== undefined
                                        ? formatPages(total)
                                        : 'Reading pages…'}
                                  </span>
                                  <span className="text-xs text-muted">{formatBytes(file.size)}</span>
                                  <span className="text-xs font-semibold text-muted">Whole file · all pages</span>
                                </div>
                              </div>
                              <ReorderControls
                                index={index}
                                count={fileEntries.length}
                                onMoveUp={() => {
                                  moveFileUp(index)
                                  setHasEditedPlan(true)
                                }}
                                onMoveDown={() => {
                                  moveFileDown(index)
                                  setHasEditedPlan(true)
                                }}
                                onRemove={() => handleRemove(index)}
                                moveUpLabel={`Move ${file.name} up`}
                                moveDownLabel={`Move ${file.name} down`}
                                removeLabel={`Remove ${file.name}`}
                                removeTitle="Remove file"
                              />
                            </div>
                            {isLocked && (
                              <InlinePdfUnlockCard
                                file={file}
                                onUnlocked={(unlockedFile) => handleFileUnlocked(key, unlockedFile)}
                                onChooseAnotherFile={() => handleRemove(index)}
                                route="/merge"
                                actionVerb="merging"
                                compact
                              />
                            )}
                          </div>
                        )
                      })}
                      {files.length < 2 && (
                        <div className="rounded-xl border border-dashed border-border bg-surface p-4 text-center">
                          <p className="text-xs text-muted leading-relaxed">Add at least one more PDF to enable merging. Two or more files are required.</p>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* Stage 02 - Result: live output plus the merge action */}
                <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
                  <div className="flex flex-col gap-3 sm:gap-4 rounded-xl border border-border bg-background p-3 sm:p-4 lg:bg-surface">
                    {mode === 'custom' && (
                      <>
                        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-muted mr-1">Presets</span>
                          <button
                            type="button"
                            onClick={handlePresetAppend}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                          >
                            <ListOrdered className="h-3.5 w-3.5 text-accent" />
                            <span>Append files in order</span>
                          </button>
                          <button
                            type="button"
                            onClick={handlePresetInterleave}
                            disabled={interleaveTooLarge}
                            title={
                              interleaveTooLarge
                                ? `Interleaving these files needs ${interleaveSections} sections; the limit is ${MAX_MERGE_PLAN_BLOCKS}.`
                                : undefined
                            }
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <ArrowLeftRight className="h-3.5 w-3.5 text-accent" />
                            <span>Interleave pages</span>
                          </button>
                          {interleaveTooLarge && (
                            <p className="text-xs text-warning leading-relaxed">
                              Interleaving these files would need {interleaveSections} sections; the limit is{' '}
                              {MAX_MERGE_PLAN_BLOCKS}. Merge fewer files, or use “Append files in order”.
                            </p>
                          )}
                          <button
                            type="button"
                            onClick={handlePresetReverse}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                          >
                            <ArrowUpDown className="h-3.5 w-3.5 text-accent" />
                            <span>Reverse file order</span>
                          </button>
                          <button
                            type="button"
                            onClick={handleSortBlocksAsc}
                            disabled={blocks.length < 2}
                            className="inline-flex h-8 items-center rounded-lg border border-border px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            Sort A-Z
                          </button>
                          <button
                            type="button"
                            onClick={handleSortBlocksDesc}
                            disabled={blocks.length < 2}
                            className="inline-flex h-8 items-center rounded-lg border border-border px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            Sort Z-A
                          </button>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-bold uppercase tracking-wider text-muted">Live output</p>
                          <p className="text-xs font-semibold text-accent">
                            {countsLoading ? 'Reading…' : outputTiles.length > 0 ? formatPages(outputTiles.length) : 'No pages yet'}
                          </p>
                        </div>
                        <div className="flex flex-col gap-2 sm:gap-3 rounded-xl border border-card-border bg-surface p-3 sm:p-4 lg:border-0 lg:bg-transparent lg:p-0">
                    {outputTiles.length > 0 ? (
                      <div className="flex gap-2 overflow-x-auto pb-1 sm:grid sm:grid-cols-3 sm:overflow-visible sm:pb-0 xl:grid-cols-4">
                        {visibleTiles.map((tile) => {
                          const url = fileUrls[tile.fileKey]
                          const color = fileColor(tile.fileIndex)
                          return (
                            <PreviewTriggerButton
                              key={tile.key}
                              onClick={() => openTileZoom(tile)}
                              aria-label={`Zoom output page ${tile.resultIndex}, file ${(tile.fileIndex ?? 0) + 1} page ${tile.page}`}
                              className="relative aspect-[3/4] w-24 sm:w-auto shrink-0 p-2 rounded-lg border border-border bg-background hover:border-accent hover:shadow-md flex flex-col justify-between items-center transition-all"
                            >
                              <div className="text-[9px] font-bold text-muted uppercase tracking-wider mb-1">
                                Output {tile.resultIndex}
                              </div>
                              <div className="relative w-full flex-1 rounded border border-card-border bg-surface overflow-hidden mb-1.5 shadow-inner">
                                {url ? (
                                  <>
                                    <PdfPagePreview
                                      source={url}
                                      page={tile.page}
                                      title={`Output page ${tile.resultIndex}`}
                                    />
                                    <div className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                                      <div className="p-2 rounded-full bg-accent/90 text-accent-foreground shadow-lg">
                                        <ZoomIn className="h-4 w-4" />
                                      </div>
                                    </div>
                                  </>
                                ) : (
                                  <div className="w-full h-full flex items-center justify-center text-[10px] text-muted">N/A</div>
                                )}
                              </div>
                              <div className="flex w-full items-center justify-between px-1 text-[9px] font-bold text-muted gap-1">
                                <span className="inline-flex items-center gap-1 min-w-0">
                                  <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
                                  <span className="truncate">File {(tile.fileIndex ?? 0) + 1} · p{tile.page}</span>
                                </span>
                                <span className="shrink-0">Zoom</span>
                              </div>
                            </PreviewTriggerButton>
                          )
                        })}
                        {hiddenCount > 0 && (
                          <div className="w-24 shrink-0 sm:w-auto">
                            <PreviewOverflowTile count={hiddenCount} label="more pages in the planned output" />
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center text-center text-xs text-muted p-4 sm:p-6 gap-2">
                        <Layers className="h-8 w-8 text-muted/30" />
                        <span>{countsLoading ? 'Reading page counts to render the planned output…' : 'Fix block ranges above to preview the planned output here.'}</span>
                      </div>
                    )}
                        </div>
                      </>
                    )}

              <section className="animate-panel-enter sticky bottom-2 z-10 flex flex-col gap-3 rounded-xl border-t border-border bg-surface/95 px-3 pt-3 pb-2 backdrop-blur-sm sm:gap-4 sm:pt-4">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={addBookmarks}
                    onChange={(e) => setAddBookmarks(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-border accent-accent cursor-pointer"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs sm:text-sm font-semibold text-foreground">
                      Generate table of contents bookmarks
                    </span>
                    <span className="block text-xs text-muted mt-0.5 leading-relaxed">
                      {mode === 'custom'
                        ? 'Adds one clickable bookmark per sequence block.'
                        : 'Adds one clickable bookmark per source file.'}
                    </span>
                  </span>
                </label>
                <button
                  onClick={handleSubmit}
                  disabled={
                    files.length < 2 ||
                    hasEncryptedFiles ||
                    job.isSubmitting ||
                    planCapError !== null ||
                    (mode === 'custom' && (hasInvalidBlock || countsLoading || blocks.length === 0))
                  }
                  className="w-full h-11 sm:h-12 flex items-center justify-center rounded-xl bg-accent text-accent-foreground font-semibold hover:bg-accent-hover hover:scale-[1.01] active:scale-[0.99] motion-reduce:transform-none motion-reduce:scale-100 motion-reduce:transition-none disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 cursor-pointer"
                >
                  {job.isSubmitting
                    ? 'Initializing...'
                    : mode === 'custom'
                      ? `Merge sequence (${formatPages(totalOutputPages)})`
                      : `Merge ${files.length} ${files.length === 1 ? 'PDF' : 'PDFs'}`}
                </button>
                {hasEncryptedFiles ? (
                  <p className="text-xs text-muted text-center leading-relaxed">
                    Unlock password-protected PDFs above before merging.
                  </p>
                ) : files.length < 2 ? (
                  <p className="text-xs text-muted text-center leading-relaxed">Add at least 2 PDFs to enable the merge button.</p>
                ) : null}
                </section>
                </div>
              </div>
              </div>
        }
      />

      {/* Click-to-zoom source page modal */}
      <ZoomDialog
        open={zoom !== null}
        onClose={() => setZoom(null)}
        title={zoom?.title ?? 'Page preview'}
        subtitle={zoom?.subtitle}
      >
        {zoom && (
          <PdfPagePreview
            source={zoom.fileUrl}
            page={zoom.page}
            title={zoom.title}
          />
        )}
      </ZoomDialog>
    </>
  )
}
