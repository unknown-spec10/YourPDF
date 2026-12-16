'use client'

import AppLink from '@/components/AppLink'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import {
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  FilePlus2,
  LayoutGrid,
  ListFilter,
  Lock,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Trash2,
  Undo2,
  Unlock,
  X,
} from 'lucide-react'
import FilePickerButton from '@/components/FilePickerButton'
import EncryptedPdfBanner, { useUnlockHandoff } from '@/components/pdf/EncryptedPdfBanner'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { usePdfDocumentCache } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell, { ToolShellResetButton } from '@/components/tool/ToolShell'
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
import { useMediaQuery } from '@/hooks/useMediaQuery'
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
const MAX_HISTORY = 30
/** Tiles mounted per load-more batch (ported from #53): at the 300-page source
 * cap (or 3000 via duplication) rendering every tile up front means thousands
 * of DOM articles/buttons/tab stops; canvases lazy-load but DOM cost does not. */
const TILE_BATCH_STEP = 24

interface HistoryState {
  past: OrganizerItem[][]
  present: OrganizerItem[]
  future: OrganizerItem[][]
}

const INITIAL_HISTORY: HistoryState = {
  past: [],
  present: [],
  future: [],
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('dialog[open]')) return true
  if (target.isContentEditable || target.closest('[contenteditable="true"]')) return true
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const input = target as HTMLInputElement
    return input.type !== 'checkbox' && input.type !== 'radio'
  }
  return false
}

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
  const [history, setHistory] = useState<HistoryState>(INITIAL_HISTORY)
  const [selectedUids, setSelectedUids] = useState<Set<string>>(() => new Set())
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const isMobileTile = useMediaQuery('(max-width: 767px)') ?? false
  const [showRangeBar, setShowRangeBar] = useState(false)
  const [rangeInput, setRangeInput] = useState('')
  const [rangeTargetFileId, setRangeTargetFileId] = useState<string>('')
  const [omittedExpanded, setOmittedExpanded] = useState(true)
  const [localBudgetNotice, setLocalBudgetNotice] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(TILE_BATCH_STEP)
  const [zoomTarget, setZoomTarget] = useState<ZoomTarget | null>(null)

  const items = history.present
  const undoStack = history.past
  const redoStack = history.future

  const itemsRef = useRef(items)
  const lastSelectedUidRef = useRef<string | null>(null)
  const dragIndexRef = useRef<number | null>(null)

  // Layout effect (not passive) so a shift-click landing right after an items commit
  // computes its range against the fresh array, not the pre-commit one.
  useLayoutEffect(() => {
    itemsRef.current = items
  }, [items])

  const itemUidSet = useMemo(() => new Set(items.map((item) => item.uid)), [items])
  const activeSelectedUids = useMemo(() => {
    if (selectedUids.size === 0) return selectedUids
    const next = new Set<string>()
    for (const uid of selectedUids) {
      if (itemUidSet.has(uid)) next.add(uid)
    }
    return next.size === selectedUids.size ? selectedUids : next
  }, [selectedUids, itemUidSet])
  const selectedCount = activeSelectedUids.size

  // Prune stale UIDs from selection state whenever items change (delete, reset, undo, redo).
  useEffect(() => {
    setSelectedUids((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const uid of prev) {
        if (itemUidSet.has(uid)) {
          next.add(uid)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    if (lastSelectedUidRef.current && !itemUidSet.has(lastSelectedUidRef.current)) {
      lastSelectedUidRef.current = null
    }
  }, [itemUidSet])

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
      // Hydration is a new timeline branch, like commitItems: keeping `future` would let Redo
      // restore the pre-addition snapshot and silently drop the just-added file's pages.
      setHistory((previous) => ({
        ...previous,
        present: [...previous.present, ...additions],
        future: [],
      }))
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
    setHistory((previous) => {
      const next = updater(previous.present)
      if (next === previous.present) return previous
      return {
        past: [...previous.past.slice(-(MAX_HISTORY - 1)), previous.present],
        present: next,
        future: [],
      }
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
    setHistory(INITIAL_HISTORY)
    setSelectedUids(new Set())
    lastSelectedUidRef.current = null
    dragIndexRef.current = null
    setDragIndex(null)
    setDragOverIndex(null)
    setShowRangeBar(false)
    setRangeInput('')
    setLocalBudgetNotice(null)
    setVisibleCount(TILE_BATCH_STEP)
    setZoomTarget(null)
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
    setSelectedUids(new Set())
    lastSelectedUidRef.current = null
    commitItems(() => baseline)
  }, [sources, docCache, nextUid, commitItems])

  const handleUndo = useCallback(() => {
    setHistory((previous) => {
      if (previous.past.length === 0) return previous
      const restored = previous.past[previous.past.length - 1]
      return {
        past: previous.past.slice(0, -1),
        present: restored,
        future: [...previous.future.slice(-(MAX_HISTORY - 1)), previous.present],
      }
    })
  }, [])

  const handleRedo = useCallback(() => {
    setHistory((previous) => {
      if (previous.future.length === 0) return previous
      const restored = previous.future[previous.future.length - 1]
      return {
        past: [...previous.past.slice(-(MAX_HISTORY - 1)), previous.present],
        present: restored,
        future: previous.future.slice(0, -1),
      }
    })
  }, [])

  const handleToggleSelect = useCallback((uid: string, shiftKey: boolean) => {
    const lastSelectedUid = lastSelectedUidRef.current
    if (shiftKey && lastSelectedUid) {
      const currentItems = itemsRef.current
      const anchorIndex = currentItems.findIndex((item) => item.uid === lastSelectedUid)
      const targetIndex = currentItems.findIndex((item) => item.uid === uid)
      if (anchorIndex !== -1 && targetIndex !== -1) {
        const start = Math.min(anchorIndex, targetIndex)
        const end = Math.max(anchorIndex, targetIndex)
        setSelectedUids((previous) => {
          const next = new Set(previous)
          for (let idx = start; idx <= end; idx += 1) {
            next.add(currentItems[idx].uid)
          }
          return next
        })
        lastSelectedUidRef.current = uid
        return
      }
    }
    setSelectedUids((previous) => {
      const next = new Set(previous)
      if (next.has(uid)) {
        next.delete(uid)
      } else {
        next.add(uid)
      }
      return next
    })
    lastSelectedUidRef.current = uid
  }, [])

  const handleSelectAll = useCallback(() => {
    setSelectedUids(new Set(items.map((item) => item.uid)))
    lastSelectedUidRef.current = items.length > 0 ? items[items.length - 1].uid : null
  }, [items])

  const handleClearSelection = useCallback(() => {
    setSelectedUids(new Set())
    lastSelectedUidRef.current = null
  }, [])

  const handleSelectOdd = useCallback(() => {
    const oddUids = items.filter((_, idx) => idx % 2 === 0).map((item) => item.uid)
    setSelectedUids(new Set(oddUids))
    lastSelectedUidRef.current = oddUids.length > 0 ? oddUids[oddUids.length - 1] : null
  }, [items])

  const handleSelectEven = useCallback(() => {
    const evenUids = items.filter((_, idx) => idx % 2 === 1).map((item) => item.uid)
    setSelectedUids(new Set(evenUids))
    lastSelectedUidRef.current = evenUids.length > 0 ? evenUids[evenUids.length - 1] : null
  }, [items])

  const handleInvertSelection = useCallback(() => {
    setSelectedUids((previous) => {
      const next = new Set<string>()
      for (const item of items) {
        if (!previous.has(item.uid)) next.add(item.uid)
      }
      return next
    })
    lastSelectedUidRef.current = null
  }, [items])

  const handleBulkRotate = useCallback(
    (delta: 90 | -90) => {
      if (activeSelectedUids.size === 0) return
      const selected = new Set(activeSelectedUids)
      commitItems((previous) => {
        let changed = false
        const next = previous.map((item) => {
          if (!selected.has(item.uid)) return item
          changed = true
          return { ...item, rotation: rotateTurn(item.rotation, delta) }
        })
        return changed ? next : previous
      })
    },
    [activeSelectedUids, commitItems],
  )

  const handleBulkDuplicate = useCallback(() => {
    if (activeSelectedUids.size === 0) return
    const selected = new Set(activeSelectedUids)
    commitItems((previous) => {
      const next: OrganizerItem[] = []
      let changed = false
      for (const item of previous) {
        next.push(item)
        if (selected.has(item.uid)) {
          changed = true
          next.push({ ...item, uid: nextUid() })
        }
      }
      return changed ? next : previous
    })
  }, [activeSelectedUids, commitItems, nextUid])

  const handleBulkInsertBlankAfter = useCallback(() => {
    if (activeSelectedUids.size === 0) return
    const selected = new Set(activeSelectedUids)
    commitItems((previous) => {
      const next: OrganizerItem[] = []
      let changed = false
      for (const item of previous) {
        next.push(item)
        if (selected.has(item.uid)) {
          changed = true
          next.push({ uid: nextUid(), kind: 'blank', rotation: 0 })
        }
      }
      return changed ? next : previous
    })
  }, [activeSelectedUids, commitItems, nextUid])

  const handleReverseSelected = useCallback(() => {
    if (activeSelectedUids.size < 2) return
    const selected = new Set(activeSelectedUids)
    commitItems((previous) => {
      const indices: number[] = []
      for (let i = 0; i < previous.length; i += 1) {
        if (selected.has(previous[i].uid)) indices.push(i)
      }
      if (indices.length < 2) return previous
      const next = [...previous]
      for (let i = 0; i < indices.length; i += 1) {
        next[indices[i]] = previous[indices[indices.length - 1 - i]]
      }
      return next
    })
  }, [activeSelectedUids, commitItems])

  const handleReverseOrder = useCallback(() => {
    if (activeSelectedUids.size >= 2) {
      handleReverseSelected()
      return
    }
    commitItems((previous) => {
      if (previous.length < 2) return previous
      return [...previous].reverse()
    })
  }, [activeSelectedUids.size, handleReverseSelected, commitItems])

  const handleDeleteSelected = useCallback(() => {
    if (activeSelectedUids.size === 0) return
    const selected = new Set(activeSelectedUids)
    commitItems((previous) => {
      const next = previous.filter((item) => !selected.has(item.uid))
      return next.length === previous.length ? previous : next
    })
    setSelectedUids(new Set())
    lastSelectedUidRef.current = null
  }, [activeSelectedUids, commitItems])

  // Keyboard shortcuts: Undo, Redo, Select all, Delete selected, Clear selection.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (zoomTarget !== null || job.isDone || job.isSubmitting) return
      if (isEditableKeyboardTarget(event.target) || isEditableKeyboardTarget(document.activeElement)) {
        return
      }
      if (event.altKey) return

      const mod = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()

      if (mod && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) {
          handleRedo()
        } else {
          handleUndo()
        }
        return
      }

      if (mod && !event.shiftKey && key === 'y') {
        event.preventDefault()
        handleRedo()
        return
      }

      if (mod && !event.shiftKey && key === 'a') {
        if (items.length > 0) {
          event.preventDefault()
          handleSelectAll()
        }
        return
      }

      // Delete only: Backspace with a tile focused is too easy an accidental page loss.
      if (!mod && event.key === 'Delete') {
        if (selectedCount > 0) {
          event.preventDefault()
          handleDeleteSelected()
        }
        return
      }

      if (!mod && event.key === 'Escape') {
        if (selectedCount > 0) {
          event.preventDefault()
          handleClearSelection()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    zoomTarget,
    job.isDone,
    job.isSubmitting,
    items.length,
    selectedCount,
    handleUndo,
    handleRedo,
    handleSelectAll,
    handleDeleteSelected,
    handleClearSelection,
  ])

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
    dragIndexRef.current = index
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
      const from = dragIndexRef.current ?? Number(event.dataTransfer.getData('text/plain'))
      if (Number.isInteger(from) && from !== targetIndex) {
        handleMove(from, targetIndex)
      }
      dragIndexRef.current = null
      setDragIndex(null)
      setDragOverIndex(null)
    },
    [handleMove],
  )

  const handleDragEnd = useCallback(() => {
    dragIndexRef.current = null
    setDragIndex(null)
    setDragOverIndex(null)
  }, [])

  // Range spec parser (synced with frontend/src/lib/pageRanges.ts)
  const targetFileId = rangeTargetFileId || sources[0]?.id || ''
  const targetDoc = targetFileId ? docCache[targetFileId] : undefined
  const targetTotalPages =
    targetDoc && !targetDoc.loading && targetDoc.pageCount > 0 ? targetDoc.pageCount : undefined
  const parsedRange = useMemo(
    () =>
      rangeInput.trim()
        ? parsePageSpec(rangeInput, targetTotalPages, { allowDescending: true })
        : null,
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
  const unlockHandoff = useUnlockHandoff('/organize')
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
    <div className="flex min-w-0 flex-col gap-2.5 sm:gap-3.5">
      {/* Unified Document Summary & Action Bar */}
      <section
        aria-label="Document controls"
        className="flex flex-col gap-2 rounded-xl border border-card-border bg-surface px-3 py-2.5 shadow-sm sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 sm:px-3.5"
      >
        {/* Top Row (Mobile): File & Output Summary + Primary CTA + Clear */}
        <div className="flex items-center justify-between gap-2 sm:contents">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-medium text-muted sm:order-1 sm:gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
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

          <div className="flex shrink-0 items-center gap-1.5 sm:order-3">
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={submitDisabled}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground shadow-sm transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 sm:gap-2 sm:px-4 sm:text-sm"
            >
              <span>Organize PDF</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <ToolShellResetButton
              aria-label="Remove all files"
              title="Remove all files"
              className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-danger-subtle hover:text-danger"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </ToolShellResetButton>
          </div>
        </div>

        {/* Workspace Actions: single scrollable row on mobile, wrapping on desktop */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar sm:order-2 sm:flex-wrap sm:overflow-visible">
          <FilePickerButton
            accept="application/pdf,.pdf"
            multiple
            ariaLabel="Add PDF"
            onFilesSelected={handleFilesAccepted}
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add PDF</span>
          </FilePickerButton>

          <button
            type="button"
            onClick={handleAddBlankPage}
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
          >
            <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>+ Blank page</span>
          </button>

          <div className="mx-0.5 hidden h-4 w-px bg-border sm:block" aria-hidden="true" />

          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo (Ctrl+Z)"
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Undo</span>
          </button>

          <button
            type="button"
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo (Ctrl+Shift+Z)"
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Redo</span>
          </button>

          <button
            type="button"
            onClick={handleReverseOrder}
            disabled={items.length < 2}
            aria-label="Reverse order"
            title={selectedCount >= 2 ? 'Reverse selected pages' : 'Reverse all pages'}
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reverse</span>
          </button>

          <button
            type="button"
            onClick={handleResetOrder}
            disabled={sources.length === 0}
            className="inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset</span>
          </button>

          <button
            type="button"
            aria-pressed={showRangeBar}
            onClick={() => setShowRangeBar((open) => !open)}
            className={`inline-flex h-9 sm:h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
              showRangeBar
                ? 'border-accent bg-accent-subtle text-accent-text'
                : 'border-border bg-background/60 text-muted hover:text-foreground'
            }`}
          >
            <ListFilter className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Range spec</span>
          </button>
        </div>
      </section>

      {/* Selection Presets (when 0 tiles selected) or Contextual Bulk Action Bar (when 1+ tiles selected) */}
      {items.length > 0 && selectedCount === 0 && (
        <div
          aria-label="Selection presets"
          className="flex flex-wrap items-center gap-1.5 px-1 text-xs text-muted"
        >
          <span className="mr-1 font-medium">Select:</span>
          <button
            type="button"
            onClick={handleSelectAll}
            className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            All
          </button>
          <button
            type="button"
            onClick={handleSelectOdd}
            className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            Odd
          </button>
          <button
            type="button"
            onClick={handleSelectEven}
            disabled={items.length < 2}
            className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            Even
          </button>
          <button
            type="button"
            onClick={handleInvertSelection}
            className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            Invert
          </button>
        </div>
      )}

      {selectedCount > 0 && (
        <section
          aria-label="Bulk page actions"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-accent/45 bg-surface px-3.5 py-2 shadow-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="selection-count-badge"
              className="rounded-full border border-accent/40 bg-accent-subtle px-2.5 py-0.5 text-xs font-semibold tabular-nums text-accent-text"
            >
              {selectedCount} selected
            </span>
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={handleSelectAll}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                All
              </button>
              <button
                type="button"
                onClick={handleSelectOdd}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                Odd
              </button>
              <button
                type="button"
                onClick={handleSelectEven}
                disabled={items.length < 2}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                Even
              </button>
              <button
                type="button"
                onClick={handleInvertSelection}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                Invert
              </button>
              <button
                type="button"
                onClick={handleClearSelection}
                aria-label="Clear selection"
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                Clear
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleBulkRotate(-90)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rotate left</span>
            </button>
            <button
              type="button"
              onClick={() => handleBulkRotate(90)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rotate right</span>
            </button>
            <button
              type="button"
              onClick={handleBulkDuplicate}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Duplicate</span>
            </button>
            <button
              type="button"
              onClick={handleBulkInsertBlankAfter}
              aria-label="Insert blank after selected"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background"
            >
              <span>+ Blank after</span>
            </button>
            <button
              type="button"
              onClick={handleReverseSelected}
              disabled={selectedCount < 2}
              aria-label="Reverse selected"
              title={
                selectedCount < 2
                  ? 'Select at least 2 pages to reverse'
                  : 'Reverse order of selected pages'
              }
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-background disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>Reverse</span>
            </button>
            <button
              type="button"
              onClick={handleDeleteSelected}
              aria-label="Delete selected"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-danger/35 bg-danger-subtle px-2.5 text-xs font-medium text-danger transition-colors hover:bg-danger/20"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Delete</span>
            </button>
          </div>
        </section>
      )}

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
              placeholder="Enter page range (e.g. 1-10, 10-1, 15-20 or all)"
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

      {encryptedSources.length === 1 && (
        <div className="rounded-2xl border border-card-border bg-surface px-4 shadow-sm">
          <EncryptedPdfBanner
            compact
            file={encryptedSources[0].file}
            returnRoute="/organize"
            onReset={sources.length === 1 ? handleResetAll : undefined}
            message={`${encryptedSources[0].file.name} is password-protected. Unlock it first before organizing its pages.`}
          />
        </div>
      )}

      {encryptedSources.length > 1 && (
        <div className="flex flex-col gap-3 rounded-2xl border border-card-border bg-surface p-4 shadow-sm">
          <AlertBanner tone="danger" icon={Lock}>
            {encryptedSources.map((s) => s.file.name).join(', ')} are password-protected. Unlock
            each file one at a time before organizing its pages.
          </AlertBanner>
          <div className="flex flex-wrap items-center gap-2">
            {encryptedSources.map((source) => (
              <button
                key={source.id}
                type="button"
                disabled={unlockHandoff.busy}
                onClick={() => void unlockHandoff.handoff(source.file, source.id)}
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-accent px-3.5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {unlockHandoff.busyKey === source.id
                    ? 'Opening Unlock PDF…'
                    : `Unlock ${source.file.name}`}
                </span>
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">
            Your file opens in Unlock PDF and returns to Organize PDF once unlocked.
          </p>
          {unlockHandoff.error && (
            <div className="flex flex-col items-start gap-1.5">
              <AlertBanner tone="warning" className="w-full">
                {unlockHandoff.error}
              </AlertBanner>
              <AppLink
                href={unlockHandoff.unlockHref}
                className="text-xs font-semibold text-accent-text underline underline-offset-2 hover:text-accent"
              >
                Open Unlock PDF
              </AppLink>
            </div>
          )}
        </div>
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
          className="max-h-[62vh] overflow-y-auto p-3 sm:p-5"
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
                    isMobileTile={isMobileTile}
                    isSelected={activeSelectedUids.has(item.uid)}
                    isDragging={dragIndex === index}
                    isDragTarget={dragOverIndex === index && dragIndex !== index}
                    onToggleSelect={handleToggleSelect}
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
        hasUnsavedChanges={undoStack.length > 0 && !job.isDone}
        escapeClears={selectedCount === 0}
        hideFileBar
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
        enablePdfPreview
        previewFileName={outputFileName('organized', sourceFiles[0]?.name)}
        errorTitle="Organization Failed"
      />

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
