'use client'

import dynamic from 'next/dynamic'
import { usePathname, useRouter } from 'next/navigation'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Accept } from 'react-dropzone'
import {
  AlertTriangle,
  FileArchive,
  FileText,
  Loader2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  SlidersHorizontal,
  Unlock,
  Wrench,
  X,
} from 'lucide-react'

import DropZone, { type RejectedFile } from '@/components/DropZone'
import ErrorBoundary from '@/components/ErrorBoundary'
import FilePickerButton from '@/components/FilePickerButton'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import ProgressBar from '@/components/ProgressBar'
import AlertBanner from '@/components/tool/AlertBanner'
import { type ZipChainState } from '@/components/tool/ChainBar'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import MobileSettingsSheet from '@/components/tool/MobileSettingsSheet'
import ToolPageLayout from '@/components/tool/ToolPageLayout'
import WorkspaceDropOverlay, { type WorkspaceDropOverlayVariant } from '@/components/tool/WorkspaceDropOverlay'
import { dedupeFilename, useBatchJob, type BatchConfig, type BatchItem } from '@/hooks/useBatchJob'
import { useBatchZipStem } from '@/hooks/useBatchZipStem'
import { useDirtyGuard, type DirtyGuardPrompt, type UseDirtyGuardResult } from '@/hooks/useDirtyGuard'
import { useEditableFileName } from '@/hooks/useEditableFileName'
import { useAppStore } from '@/lib/store'
import { useJobFocus } from '@/hooks/useJobFocus'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { formatBytes } from '@/lib/format'
import { getDragFileCount, hasDraggedFiles, isWindowDragLeave } from '@/lib/fileDrag'
import { formatFileRejectionNotice } from '@/lib/fileRejections'
import { outputFileName } from '@/lib/filenames'
import { handoffResultFile, handoffResultFiles } from '@/lib/chainHandoff'
import { clearHandoff, stashFile, takeFiles } from '@/lib/handoff'
import { isEditableTarget } from '@/lib/keyboard'
import { normalizeToolRoute, resolveReturnTool } from '@/lib/toolRoutes'
import {
  MAX_BATCH_FILES,
  MAX_CLIENT_UNZIP_BYTES,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_TOTAL_UPLOAD_MB,
  UPLOAD_LIMIT_MESSAGE,
  exceedsUploadBudget,
  fitToBudget,
  totalBytes,
} from '@/lib/limits'
import { isZipBlob } from '@/lib/zipBlob'

const PdfPreviewModal = dynamic(() => import('@/components/PdfPreviewModal'), {
  ssr: false,
  loading: () => (
    <div
      role="status"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="rounded-xl border border-card-border bg-surface px-4 py-3 text-sm text-muted shadow-lg">
        Loading PDF preview…
      </div>
    </div>
  ),
})

const InlinePdfUnlockCard = dynamic(() => import('@/components/pdf/InlinePdfUnlockCard'), {
  ssr: false,
  loading: () => (
    <div role="status" className="w-full max-w-md rounded-xl border border-card-border bg-surface p-4 text-center text-sm text-muted">
      Loading unlock form…
    </div>
  ),
})

const ResultCompare = dynamic(() => import('@/components/compare/ResultCompare'), {
  ssr: false,
  loading: () => (
    <div role="status" className="w-full rounded-xl border border-card-border bg-surface p-6 text-center text-sm text-muted">
      Loading comparison…
    </div>
  ),
})

const BatchWorkspace = dynamic(() => import('@/components/tool/BatchWorkspace'), {
  ssr: false,
  loading: () => (
    <div role="status" className="rounded-xl border border-card-border bg-surface p-6 text-center text-sm text-muted">
      Loading batch workspace…
    </div>
  ),
})

const ResultCompletionCard = dynamic(() => import('@/components/tool/ResultCompletionCard'), {
  ssr: false,
  loading: () => (
    <div role="status" className="flex w-full flex-col items-center gap-3 py-8 text-center text-sm text-muted">
      Loading result…
    </div>
  ),
})

/**
 * Everything a tool page renders except its own controls.
 *
 * The drop zone, the selected-file bar, the settings/preview grid, the submit button and the
 * progress / success / error states were copied into all 27 pages — which is why a single fix
 * (a 50% progress bar, an alert that blamed the network, a missing retry) had to be applied 27
 * times. This owns all of it; a page supplies its header copy, its settings panel, its preview
 * and the copy for the three states.
 *
 * Deliberately *presentational*: the job state comes from `useFileJob` in the page, so pages that
 * need something unusual (multi-file planners, canvas editors) can still reach for the hook
 * directly without adopting this shell.
 */

interface JobState {
  isSubmitting: boolean
  isDone: boolean
  isError: boolean
  submitError: string | null
  /** Machine-readable error code from the server (e.g. `ENCRYPTED_PDF`), if any. */
  errorCode?: string | null
  downloadUrl: string | null
  resultBlob?: Blob | null
  /** Reset only the job result, keeping the selected file and settings. */
  reset?: () => void
  /** Advisory note from a response header (e.g. a signature was invalidated). */
  notice?: string | null
  fileName: string | null
}

interface ToolShellBaseProps {
  // Header
  icon: ReactNode
  title: string
  subtitle: string

  // Drop zone
  accept?: Accept
  dropzoneText?: string
  dropzoneHint?: ReactNode
  /** Reports whether the batch queue is currently active (used for deferred option fetches). */
  onBatchModeChange?: (active: boolean) => void
  /** Reports file additions, removals, and replacements in the batch queue (not status updates). */
  onBatchFilesChange?: (files: File[]) => void

  // Selected file(s): pass `file` for a single-file tool, `files` for a multi-file one.
  file?: File | null
  files?: File[]
  onFileAccepted?: (file: File) => void
  /** Optional callback invoked when `ToolShell`'s inline unlock decrypts a locked PDF. Defaults to `onFileAccepted`. */
  onFileUnlocked?: (unlockedFile: File) => void
  /** Optional verb for the inline unlock card ("Enter the password to unlock and continue <verb> in place."). */
  unlockActionVerb?: string
  onFilesAccepted?: (files: File[]) => void
  onReset: () => void
  /** Shown under the filename in the file bar, e.g. "12.4 MB · 90°". */
  fileMeta?: ReactNode
  /** MIME used by the "Replace" file input; must match the drop zone's accept list. */
  replaceAccept?: string

  // Job
  job: JobState
  onSubmit?: () => void
  submitLabel?: string
  submitDisabled?: boolean
  submitHint?: ReactNode
  /**
   * A validation refusal raised by the page's own submit handler, shown inline next to the
   * button, announced once. Replaces the `alert()` calls a blocking dialog used to open for
   * "add at least two files" — feedback that belongs beside the control, not over the page.
   */
  validationError?: string | null

  // Workspace
  /** Optional slim context strip rendered above the active workspace (e.g. returnTo handoff notice). */
  contextBanner?: ReactNode
  settings?: ReactNode
  preview?: { title: string; aside?: ReactNode; children: ReactNode }
  /**
   * Compact viewport (`< lg`) layout mode:
   * - `'form-first'` (default): renders `settings` inline above `preview` with a sticky bottom submit bar.
   * - `'canvas-first'`: keeps `preview` prominent with `mobileQuickBar` and moves `settings` into `MobileSettingsSheet`.
   */
  mobileLayout?: 'form-first' | 'canvas-first'
  /**
   * Optional compact control strip rendered above the preview on viewports below `lg`
   * (for example, Sign PDF's horizontal field tool pills).
   */
  mobileQuickBar?: ReactNode
  /** Label for the mobile sticky bottom bar settings button and sheet header. Defaults to "Settings". */
  mobileSettingsLabel?: string
  /**
   * Optional controlled open state for the mobile settings bottom sheet. Pair with
   * `onMobileSettingsOpenChange` using a stable callback (e.g. a state setter) that
   * honours the prop; ToolShell suppresses duplicate notifications for the same value.
   */
  mobileSettingsOpen?: boolean
  /** Callback invoked when the mobile settings bottom sheet opens or closes. */
  onMobileSettingsOpenChange?: (open: boolean) => void
  /**
   * Omit the top selected-file bar when the workspace renders its own unified file summary bar
   * (such as Organize PDF).
   */
  hideFileBar?: boolean
  /**
   * Full-width workspace that replaces the settings/preview grid, for a tool whose interaction
   * is not a settings column (the merge planner). The page then keeps its own submit button, so
   * this mode renders no submit button of its own.
   */
  workspace?: ReactNode

  // State copy
  busyMessage: string
  doneTitle: string
  doneBody: ReactNode
  downloadLabel: string
  doneActions?: ReactNode
  /** Opt in to the built-in "Preview PDF" button and PdfPreviewModal lightbox on the success screen. */
  enablePdfPreview?: boolean
  /**
   * Optional filename passed to `PdfPreviewModal` when `enablePdfPreview` is true.
   * Falls back to `resolvedFileName` (the user-editable output filename) when omitted.
   */
  previewFileName?: string
  /** Media to show in the success card — a result image, for the image tools. */
  doneMedia?: ReactNode
  /**
   * Optional before/after panel on the success screen, rendered between the result copy and the
   * action buttons. It is purely client-side: the original File and the result Blob are already
   * in the page, so this never triggers another upload.
   */
  doneCompare?: ReactNode
  /**
   * Opt in to the standard PDF `<ResultCompare>` toggle on the success screen when `doneCompare`
   * is unset and both `file` and `job.resultBlob` exist.
   */
  enableResultCompare?: boolean
  /**
   * Replaces the whole success card. For a tool that answers with something other than a file
   * (extract-text returns JSON), there is no download CTA to render and the page owns the result.
   */
  doneContent?: ReactNode
  errorTitle: string
  /** Clears the job but keeps the file, so "Try again" does not cost another upload. */
  onRetry?: () => void
  /** Opt in to Esc-to-clear; disabled by default so a stray Escape cannot wipe active work. */
  escapeClears?: boolean
  /**
   * When true, removing or clearing files opens a confirmation dialog before discarding edits,
   * tab close/reload is guarded via `beforeunload`, and in-app navigation via `AppLink` or the
   * Tools menu opens the global leave confirmation dialog.
   */
  hasUnsavedChanges?: boolean
  /**
   * Optional handler invoked on Escape before ToolShell's own Escape behavior.
   * Return `true` when a local panel/overlay handled Escape so ToolShell leaves the workspace intact.
   */
  onEscapeOverlay?: () => boolean
  /**
   * Editor-native mode: opens the workspace immediately without requiring an uploaded `File`
   * and omits the top selected-file bar.
   */
  editorMode?: boolean
}

type ToolShellBatchProps =
  | {
      /** Opt into per-file batch mode. Requires `batch` and `onBatchEscalate`. One file keeps the single-file UX. */
      supportsBatch: true
      batch: BatchConfig
      /** Invoked when single-file mode escalates into batch mode without calling `onReset`. */
      onBatchEscalate: () => void
      /**
       * Optional confirmation prompt shown before escalating from single-file mode into batch mode
       * when per-file or per-page edits would be lost or collapsed. Omit or pass `null` when
       * single-file settings carry cleanly into batch mode.
       */
      batchEscalateGuardPrompt?: DirtyGuardPrompt | null
    }
  | {
      supportsBatch?: false
      batch?: BatchConfig
      onBatchEscalate?: () => void
      batchEscalateGuardPrompt?: DirtyGuardPrompt | null
    }

export type ToolShellProps = ToolShellBaseProps & ToolShellBatchProps

/**
 * Stand-in config for the tools that do not support batch mode.
 *
 * `useBatchJob` cannot be called conditionally, so every single-file tool still runs the hook —
 * with this frozen object, not a fresh literal per render (which used to re-fire the hook's
 * config effect on every keystroke).
 */
const NO_BATCH: BatchConfig = {
  endpoint: '',
  buildFormData: () => new FormData(),
  operation: 'batch',
}

const DEFAULT_PDF_ACCEPT: Accept = { 'application/pdf': ['.pdf'] }

const UNLOCK_ACTION_VERBS: Record<string, string> = {
  '/compress': 'compressing',
  '/rotate': 'rotating',
  '/split': 'splitting',
  '/watermark': 'watermarking',
  '/add-page-numbers': 'numbering',
  '/protect': 'protecting',
  '/repair': 'repairing',
  '/metadata': 'editing metadata',
  '/ocr': 'running OCR',
  '/flatten': 'flattening',
  '/extract-text': 'extracting text',
  '/pdf-to-docx': 'converting',
  '/pdf-to-xlsx': 'converting',
  '/pdf-to-pptx': 'converting',
  '/pdf-to-images': 'converting',
  '/pdf-to-markdown': 'converting',
  '/edit': 'editing',
  '/redact': 'redacting',
  '/sign': 'signing',
  '/crop-pdf': 'cropping',
  '/organize': 'organizing',
  '/bookmarks': 'editing bookmarks',
  '/compare': 'comparing',
  '/merge': 'merging',
  '/nup': 'arranging pages per sheet',
  '/workflows': 'running your workflow',
}

function acceptsPdf(accept?: Accept): boolean {
  if (!accept) return true
  return Object.entries(accept).some(([mime, patterns]) => {
    if (mime === 'application/pdf') return true
    const list: readonly string[] = Array.isArray(patterns) ? patterns : [patterns]
    return list.some((pattern) => pattern.toLowerCase() === '.pdf')
  })
}


const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'summary',
  '[role="button"]',
  '[role="group"][tabindex]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="combobox"]',
].join(', ')

function fileSignature(candidate: File): string {
  return `${candidate.name}:${candidate.size}:${candidate.lastModified}`
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR))
}

function hasBlockingShellOverlay(): boolean {
  return Boolean(
    document.querySelector('dialog[open]') ||
      document.querySelector('[data-chain-popover="open"]') ||
      document.querySelector('[data-tile-menu="open"]'),
  )
}

function shouldIgnoreShellEvent(
  event: Event,
  options?: {
    busy?: boolean
    ignoreEditableTarget?: boolean
  },
): boolean {
  if (event.defaultPrevented || hasBlockingShellOverlay()) {
    return true
  }
  if (options?.busy) {
    return true
  }
  if (options?.ignoreEditableTarget && isEditableTarget(event.target)) {
    return true
  }
  return false
}

interface ToolShellGuardContextValue {
  requestReset: () => void
  guardAction: UseDirtyGuardResult['guardAction']
}

const ToolShellGuardContext = createContext<ToolShellGuardContextValue | null>(null)

/**
 * Access `ToolShell`'s shared dirty-state guard (`requestReset` and `guardAction`) from
 * custom `hideFileBar` or `editorMode` workspaces rendered inside `ToolShell`.
 */
export function useToolShellGuard(): ToolShellGuardContextValue | null {
  return useContext(ToolShellGuardContext)
}

function buildReplacePrompt(
  currentFile: File,
  incomingFile: File,
  toolTitle: string,
): DirtyGuardPrompt {
  return {
    title: 'Discard unsaved edits?',
    description: `Replacing ${currentFile.name} with ${incomingFile.name} will discard your unsaved changes in ${toolTitle}. You cannot undo this action.`,
    confirmLabel: 'Discard and replace',
    cancelLabel: 'Keep editing',
  }
}

export default function ToolShell({
  icon,
  title,
  subtitle,
  accept,
  dropzoneText,
  dropzoneHint,
  supportsBatch = false,
  batch,
  onBatchEscalate,
  batchEscalateGuardPrompt,
  onBatchModeChange,
  onBatchFilesChange,
  file,
  files,
  onFileAccepted,
  onFileUnlocked,
  unlockActionVerb,
  onFilesAccepted,
  onReset,
  fileMeta,
  replaceAccept = 'application/pdf,.pdf',
  job,
  onSubmit,
  submitLabel,
  submitDisabled = false,
  submitHint,
  validationError,
  contextBanner,
  settings,
  preview,
  mobileLayout = 'form-first',
  mobileQuickBar,
  mobileSettingsLabel = 'Settings',
  mobileSettingsOpen: controlledMobileSettingsOpen,
  onMobileSettingsOpenChange,
  hideFileBar = false,
  workspace,
  busyMessage,
  doneTitle,
  doneBody,
  downloadLabel,
  doneActions,
  enablePdfPreview = false,
  previewFileName,
  doneMedia,
  doneCompare,
  enableResultCompare = false,
  doneContent,
  errorTitle,
  onRetry,
  escapeClears = false,
  hasUnsavedChanges = false,
  onEscapeOverlay,
  editorMode = false,
}: ToolShellProps) {
  const { isSubmitting, isDone, isError, submitError, downloadUrl, fileName, resultBlob, notice } = job
  const [shareStatus, setShareStatus] = useState<string | null>(null)
  const [fileNotice, setFileNotice] = useState<string | null>(null)
  const [windowDrag, setWindowDrag] = useState<{ fileCount: number; blocked: boolean } | null>(null)
  const windowDragActiveRef = useRef(false)
  const clearWindowDrag = useCallback(() => {
    windowDragActiveRef.current = false
    setWindowDrag(null)
  }, [])
  const [batchChainError, setBatchChainError] = useState<string | null>(null)
  const [batchUnlockInFlight, setBatchUnlockInFlight] = useState(false)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [uncontrolledMobileSettingsOpen, setUncontrolledMobileSettingsOpen] = useState(false)
  const isMobileSettingsControlled = controlledMobileSettingsOpen !== undefined
  const mobileSettingsOpen = isMobileSettingsControlled
    ? controlledMobileSettingsOpen
    : uncontrolledMobileSettingsOpen
  // Tracks the last effective value and the last notified value so a controlled
  // parent that ignores (or delays honouring) the callback does not receive repeated
  // notifications for the same value every time the callback identity changes. When
  // the prop itself changes (parent honoured the callback or set it programmatically),
  // both trackers reset to the new effective value.
  const mobileSettingsOpenRef = useRef(mobileSettingsOpen)
  const lastNotifiedMobileSettingsRef = useRef(mobileSettingsOpen)
  useEffect(() => {
    if (mobileSettingsOpenRef.current !== mobileSettingsOpen) {
      mobileSettingsOpenRef.current = mobileSettingsOpen
      lastNotifiedMobileSettingsRef.current = mobileSettingsOpen
    }
  })
  const setMobileSettingsOpen = useCallback(
    (nextOpen: boolean) => {
      if (mobileSettingsOpenRef.current === nextOpen) return
      if (lastNotifiedMobileSettingsRef.current === nextOpen) return
      lastNotifiedMobileSettingsRef.current = nextOpen
      if (!isMobileSettingsControlled) {
        setUncontrolledMobileSettingsOpen(nextOpen)
      }
      onMobileSettingsOpenChange?.(nextOpen)
    },
    [isMobileSettingsControlled, onMobileSettingsOpenChange],
  )
  const mobileSettingsTriggerRef = useRef<HTMLButtonElement>(null)
  const compactViewport = useMediaQuery('(max-width: 1023px)')
  const mediaResolved = compactViewport !== null
  const isCompactViewport = compactViewport ?? false
  const router = useRouter()
  const pathname = usePathname()
  const isMulti = Array.isArray(files)
  // Stable identity matters: `selected` feeds the budget checks and `addFiles`, which the paste
  // and handoff listeners read through a ref.
  const selected = useMemo(() => {
    if (isMulti) return files!
    return file ? [file] : []
  }, [isMulti, files, file])
  const totalSize = totalBytes(selected)
  const batchEnabled = supportsBatch && Boolean(batch)
  const batchConfig = useMemo<BatchConfig>(
    () =>
      batch
        ? {
            ...batch,
            accept: batch.accept ?? accept ?? DEFAULT_PDF_ACCEPT,
          }
        : NO_BATCH,
    [batch, accept],
  )
  const batchJob = useBatchJob(batchConfig)
  const batchMode = batchEnabled && batchJob.items.length > 0
  const lastBatchFilesRef = useRef<File[] | null>(null)
  useEffect(() => {
    const files = batchJob.items.map((item) => item.file)
    const previous = lastBatchFilesRef.current
    if (
      previous &&
      previous.length === files.length &&
      previous.every((file, index) => file === files[index])
    ) {
      return
    }
    lastBatchFilesRef.current = files
    onBatchFilesChange?.(files)
  }, [batchJob.items, onBatchFilesChange])
  useEffect(() => {
    onBatchModeChange?.(batchMode)
  }, [batchMode, onBatchModeChange])
  const hasFiles = selected.length > 0 || batchMode
  const isActive = editorMode || hasFiles
  const overBudget = exceedsUploadBudget(selected)
  const isWorkspace = isActive && !batchMode && !isDone && !isError && !isSubmitting
  const useMobilePreviewFirst =
    mediaResolved &&
    isCompactViewport &&
    mobileLayout === 'canvas-first' &&
    Boolean(preview) &&
    !workspace
  const useMobileFormFirst =
    mediaResolved && isCompactViewport && mobileLayout === 'form-first' && !workspace
  const useMobileBatchLayout = batchMode && mediaResolved && isCompactViewport
  const canUseMobileSheet =
    (isWorkspace && (!mediaResolved || useMobilePreviewFirst)) ||
    (batchMode && Boolean(settings) && (!mediaResolved || isCompactViewport))
  const closeMobileSettings = useCallback(
    () => setMobileSettingsOpen(false),
    [setMobileSettingsOpen],
  )

  useEffect(() => {
    const sheetBlocked = !canUseMobileSheet
    if (!sheetBlocked) {
      // A fresh allowed-open episode: the next blocked transition must notify again,
      // even if a previous episode's close was ignored by the controlled parent.
      lastNotifiedMobileSettingsRef.current = mobileSettingsOpenRef.current
      return
    }
    if (mobileSettingsOpen) {
      setMobileSettingsOpen(false)
    }
  }, [canUseMobileSheet, mobileSettingsOpen, setMobileSettingsOpen])

  const hasDoneView = isDone && Boolean(doneContent || downloadUrl)
  const canShowPdfPreview = Boolean(enablePdfPreview && isDone && !doneContent && downloadUrl)

  useEffect(() => {
    if (!canShowPdfPreview) {
      setIsPreviewOpen(false)
    }
  }, [canShowPdfPreview])
  const shellRef = useRef<HTMLDivElement>(null)
  const dropzoneRef = useRef<HTMLDivElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const doneContentRef = useRef<HTMLDivElement>(null)
  const doneHeadingRef = useRef<HTMLHeadingElement>(null)
  const errorHeadingRef = useRef<HTMLHeadingElement>(null)

  useJobFocus({
    isSubmitting: !batchMode && isSubmitting,
    isDone: !batchMode && hasDoneView,
    isError: !batchMode && isError,
    containerRef: shellRef,
    targets: {
      // The default completion card is lazy-loaded: target its heading so focus waits for the
      // card to mount instead of landing on the wrapper and never moving to the heading.
      done: doneContent ? doneContentRef : doneHeadingRef,
      error: errorHeadingRef,
      idle: isActive ? [workspaceRef, dropzoneRef] : [dropzoneRef, workspaceRef],
    },
  })

  const errorDetail = submitError || 'An unexpected error occurred during processing.'
  const showError = !batchMode && isError
  const politeStatusMessage = !batchMode
    ? isSubmitting
      ? busyMessage
      : hasDoneView
        ? `${title}: ${doneTitle}`
        : ''
    : ''
  const route = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '')
  const {
    recovery,
    clearRecoveryErrors,
    unlockBusy,
    unlockError,
    clearUnlockError,
    handoffToUnlock,
    repairBusy,
    repairError,
    clearRepairError,
    handoffToRepair,
    chainBusy: handoffChainBusy,
    chainError: handoffChainError,
    clearChainError,
    chainResultFiles,
    ocrError,
    clearOcrError,
    busyOcrItemId,
    handoffToOcr,
  } = useToolHandoffs(route)
  const normalizedRoute = normalizeToolRoute(route)
  const isUnlockRoute = normalizedRoute === '/unlock'
  const isRepairRoute = normalizedRoute === '/repair'
  const isOcrRoute = normalizedRoute === '/ocr'
  const isPdfTool = useMemo(() => acceptsPdf(accept), [accept])
  const canInlineUnlockSingleFile = Boolean(onFileUnlocked || onFileAccepted)
  const singlePdfForEncryptionCheck =
    isWorkspace && !isMulti && !batchMode && !editorMode && !isUnlockRoute && isPdfTool && file
      ? file
      : null
  const singlePdfUrl = useObjectUrl(singlePdfForEncryptionCheck)
  const pdfCheckSource =
    singlePdfUrl ??
    (singlePdfForEncryptionCheck &&
    (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function')
      ? singlePdfForEncryptionCheck
      : null)
  const { isEncrypted: isSinglePdfEncrypted } = usePdfDocument(pdfCheckSource)
  const isLockedWorkspace =
    isWorkspace &&
    Boolean(file) &&
    isSinglePdfEncrypted &&
    !isUnlockRoute &&
    canInlineUnlockSingleFile
  const effectiveSubmitDisabled = submitDisabled || isLockedWorkspace
  const handleMobileSheetSubmit = useCallback(() => {
    if (!onSubmit || isSubmitting || effectiveSubmitDisabled || overBudget) return
    if (!isMobileSettingsControlled) {
      setUncontrolledMobileSettingsOpen(false)
    }
    onMobileSettingsOpenChange?.(false)
    onSubmit()
  }, [
    onSubmit,
    isSubmitting,
    effectiveSubmitDisabled,
    overBudget,
    isMobileSettingsControlled,
    onMobileSettingsOpenChange,
  ])
  const resolvedUnlockActionVerb =
    unlockActionVerb ?? UNLOCK_ACTION_VERBS[normalizedRoute] ?? 'processing'
  const unlockCandidateFile = selected.length === 1 ? selected[0] : null
  const canUnlockHandoff =
    showError &&
    job.errorCode === 'ENCRYPTED_PDF' &&
    !isUnlockRoute &&
    Boolean(unlockCandidateFile)
  const canInlineUnlockError = canUnlockHandoff && canInlineUnlockSingleFile
  const canRepairHandoff =
    showError &&
    job.errorCode === 'CORRUPT_PDF' &&
    !isRepairRoute &&
    Boolean(unlockCandidateFile)
  const hasErrorHandoff = canUnlockHandoff || canRepairHandoff
  const unlockReturnTool = useMemo(() => resolveReturnTool(route), [route])
  const repairReturnTool = useMemo(() => resolveReturnTool(route, '/repair'), [route])
  const {
    currentStem,
    extension,
    resolvedFileName,
    setStem: setCurrentStem,
    resetStem,
  } = useEditableFileName({
    downloadUrl,
    fileName,
    mimeType: resultBlob?.type,
  })

  const fileResetKey = useMemo(
    () => selected.map((item) => `${item.name}:${item.size}:${item.lastModified}`).join('|'),
    [selected],
  )
  const previewResetKeys = useMemo(
    () => (isMulti ? [route, fileResetKey] : [route, file, fileResetKey]),
    [route, isMulti, file, fileResetKey],
  )
  const isBatchCompletedAndDownloaded =
    batchMode &&
    batchJob.summary.total > 0 &&
    batchJob.summary.done === batchJob.summary.total &&
    batchJob.undownloadedDoneCount === 0
  const [settingsEditedAfterBatchDone, setSettingsEditedAfterBatchDone] = useState(false)
  const completedBatchBaselineRef = useRef<{
    settings: unknown
    hasUnsavedChanges: boolean
  } | null>(null)
  useEffect(() => {
    if (!isBatchCompletedAndDownloaded) {
      completedBatchBaselineRef.current = null
      if (settingsEditedAfterBatchDone) setSettingsEditedAfterBatchDone(false)
      return
    }
    const baseline = completedBatchBaselineRef.current
    if (!baseline) {
      completedBatchBaselineRef.current = { settings, hasUnsavedChanges }
      if (settingsEditedAfterBatchDone) setSettingsEditedAfterBatchDone(false)
      return
    }
    if (
      !settingsEditedAfterBatchDone &&
      (settings !== baseline.settings || hasUnsavedChanges !== baseline.hasUnsavedChanges)
    ) {
      setSettingsEditedAfterBatchDone(true)
    }
  }, [
    isBatchCompletedAndDownloaded,
    settings,
    hasUnsavedChanges,
    settingsEditedAfterBatchDone,
  ])
  const isDirty =
    (hasUnsavedChanges &&
      isActive &&
      (isBatchCompletedAndDownloaded ? settingsEditedAfterBatchDone : !isDone)) ||
    batchJob.hasUnprotectedResults
  const dirtyReason =
    batchJob.undownloadedDoneCount > 0
      ? 'batch-results'
      : batchJob.isRunning
        ? 'batch-running'
        : 'edits'
  const {
    guardAction,
    dismiss: dismissDirtyGuard,
    dialogProps: dirtyDialogProps,
  } = useDirtyGuard({
    isDirty,
    route,
    toolTitle: title,
    reason: dirtyReason,
    undownloadedBatchCount: batchJob.undownloadedDoneCount,
    fileName: !isMulti && !batchMode && selected[0] ? selected[0].name : null,
  })
  const reset = useCallback(() => {
    dismissDirtyGuard()
    batchJob.reset()
    setShareStatus(null)
    setFileNotice(null)
    clearRecoveryErrors()
    clearChainError()
    setBatchChainError(null)
    resetStem()
    setIsPreviewOpen(false)
    void clearHandoff(route)
    onReset()
  }, [
    dismissDirtyGuard,
    batchJob,
    clearRecoveryErrors,
    clearChainError,
    resetStem,
    route,
    onReset,
  ])
  const requestReset = useCallback(() => {
    if (batchJob.isRunning) {
      guardAction(
        {
          title: 'Stop batch and clear queue?',
          description: `Files are still processing in ${title}. Clearing the queue will cancel remaining files.`,
          confirmLabel: 'Stop and clear',
          cancelLabel: 'Keep processing',
        },
        reset,
        { force: true },
      )
      return
    }
    guardAction(
      {
        title:
          batchJob.undownloadedDoneCount > 0
            ? 'Discard undownloaded batch results?'
            : 'Discard unsaved edits?',
        description:
          batchJob.undownloadedDoneCount > 0
            ? `${batchJob.undownloadedDoneCount} finished ${
                batchJob.undownloadedDoneCount === 1 ? 'file has' : 'files have'
              } not been downloaded yet in ${title}. Clearing the queue will discard ${
                batchJob.undownloadedDoneCount === 1 ? 'it' : 'them'
              }.`
            : !isMulti && !batchMode && selected[0]
              ? `Removing ${selected[0].name} will discard your unsaved changes in ${title}. You cannot undo this action.`
              : isMulti && selected.length > 0
                ? `Removing all ${selected.length} files will discard your unsaved changes in ${title}. You cannot undo this action.`
                : `Clearing this workspace will discard your unsaved changes in ${title}. You cannot undo this action.`,
        confirmLabel:
          batchJob.undownloadedDoneCount > 0
            ? 'Discard and clear'
            : isMulti
              ? 'Discard and remove all'
              : editorMode
                ? 'Discard and clear'
                : 'Discard and remove',
        cancelLabel: batchJob.undownloadedDoneCount > 0 ? 'Keep results' : 'Keep editing',
      },
      reset,
    )
  }, [
    batchJob.isRunning,
    batchJob.undownloadedDoneCount,
    guardAction,
    title,
    reset,
    isMulti,
    batchMode,
    selected,
    editorMode,
  ])
  const guardContextValue = useMemo<ToolShellGuardContextValue>(
    () => ({ requestReset, guardAction }),
    [requestReset, guardAction],
  )
  const retry = useCallback(() => {
    clearRecoveryErrors()
    if (onRetry) onRetry()
    else reset()
  }, [clearRecoveryErrors, onRetry, reset])
  const applySingleFileReplacement = useCallback(
    (
      candidate: File,
      options?: {
        preferUnlockCallback?: boolean
        allowFilesFallback?: boolean
      },
    ) => {
      clearRecoveryErrors()
      setFileNotice(null)
      void clearHandoff(route)
      if (isError) {
        ;(job.reset ?? onRetry)?.()
      }
      if (options?.preferUnlockCallback && onFileUnlocked) {
        onFileUnlocked(candidate)
      } else if (onFileAccepted) {
        onFileAccepted(candidate)
      } else if (options?.allowFilesFallback && onFilesAccepted) {
        onFilesAccepted([candidate])
      }
    },
    [
      clearRecoveryErrors,
      route,
      isError,
      job.reset,
      onRetry,
      onFileUnlocked,
      onFileAccepted,
      onFilesAccepted,
    ],
  )
  const applySingleFileReplacementRef = useRef(applySingleFileReplacement)
  useEffect(() => {
    applySingleFileReplacementRef.current = applySingleFileReplacement
  }, [applySingleFileReplacement])
  const handleInlineUnlocked = useCallback(
    (unlockedFile: File) => {
      applySingleFileReplacement(unlockedFile, { preferUnlockCallback: true })
    },
    [applySingleFileReplacement],
  )
  // Adjust settings must keep file+settings: default to the job's own reset,
  // never onRetry (several pages wire onRetry to file-clearing resets).
  const handleAdjustSettings = useCallback(() => {
    setShareStatus(null)
    setIsPreviewOpen(false)
    ;(job.reset ?? onRetry)?.()
  }, [job.reset, onRetry])

  const resolvedDoneCompare =
    doneCompare ??
    (enableResultCompare && file && resultBlob ? (
      <ResultCompare
        beforeFile={file}
        afterBlob={resultBlob}
        beforeLabel={`Before • ${formatBytes(file.size)}`}
        afterLabel={`After • ${formatBytes(resultBlob.size)}`}
      />
    ) : null)

  // DropZone calls this for files it refused in a mixed drop, and the file-picker inputs
  // and paste handler below call it too — they used to bypass the accept/size checks. The notice
  // lives here because the drop zone is unmounted as soon as any valid file is accepted.
  const rejectFiles = useCallback(
    (rejections: RejectedFile[]) => {
      const notice = formatFileRejectionNotice(rejections, {
        accept,
        maxSizeMb: MAX_FILE_SIZE_MB,
      })
      if (notice) setFileNotice(notice)
    },
    [accept],
  )

  // react-dropzone validates its own drops, but the "Add files"/"Replace" inputs call these
  // callbacks directly. Apply the same accept list here so no path can queue an alien file.
  const matchesAccept = useCallback(
    (file: File): boolean =>
      Object.entries(accept ?? { 'application/pdf': ['.pdf'] }).some(([mime, patterns]) => {
        const list: readonly string[] = Array.isArray(patterns) ? patterns : [patterns]
        const extension = `.${file.name.split('.').pop()?.toLowerCase() ?? ''}`
        if (list.some((pattern) => pattern.toLowerCase() === extension)) return true
        if (mime.endsWith('/*')) return file.type.startsWith(mime.slice(0, -1))
        return file.type === mime
      }),
    [accept],
  )

  const acceptedOnly = useCallback(
    (incoming: File[]) => {
      const accepted = incoming.filter(matchesAccept)
      const rejected: RejectedFile[] = incoming
        .filter((file) => !matchesAccept(file))
        .map((file) => ({ file, reason: 'invalid-type' }))
      rejectFiles(rejected)
      return accepted
    },
    [matchesAccept, rejectFiles],
  )

  const validateIncoming = useCallback(
    (incoming: File[]) => {
      const accepted: File[] = []
      const rejected: RejectedFile[] = []
      for (const candidate of incoming) {
        if (!matchesAccept(candidate)) {
          rejected.push({ file: candidate, reason: 'invalid-type' })
        } else if (candidate.size > MAX_FILE_SIZE_BYTES) {
          rejected.push({ file: candidate, reason: 'too-large' })
        } else {
          accepted.push(candidate)
        }
      }
      rejectFiles(rejected)
      return accepted
    },
    [matchesAccept, rejectFiles],
  )

  const escalateToBatch = useCallback(
    (raw: File[]) => {
      setFileNotice(null)
      if (!batchEnabled || isMulti || !file) return
      const incoming = validateIncoming(raw)
      if (incoming.length === 0) return
      const loadedSignature = fileSignature(file)
      const nonDuplicates = incoming.filter(
        (candidate) => fileSignature(candidate) !== loadedSignature,
      )
      if (nonDuplicates.length === 0) {
        const duplicateMessage = `${incoming.length} duplicate file${incoming.length === 1 ? '' : 's'} ignored.`
        setFileNotice((prev) => (prev ? `${prev} ${duplicateMessage}` : duplicateMessage))
        return
      }
      const applyEscalate = () => {
        void clearHandoff(route)
        batchJob.addFiles([file, ...incoming])
        onBatchEscalate?.()
      }
      if (batchEscalateGuardPrompt) {
        guardAction(batchEscalateGuardPrompt, applyEscalate, { force: true })
        return
      }
      applyEscalate()
    },
    [
      batchEnabled,
      isMulti,
      file,
      validateIncoming,
      route,
      batchJob,
      onBatchEscalate,
      batchEscalateGuardPrompt,
      guardAction,
    ],
  )

  // The shell owns the batch queue so a >1 drop never reaches a single-file page hook. A
  // one-file drop still calls the page's existing `onFileAccepted`, preserving preview/chaining.
  const addIncoming = useCallback(
    (raw: File[]) => {
      // Escalation to batch is explicit-action-only ("Add more files"): drops and pastes
      // onto a single-file workspace keep the replace behavior below.
      setFileNotice(null)
      const incoming = validateIncoming(raw)
      if (incoming.length === 0) return
      if (batchEnabled && (batchMode || incoming.length > 1)) {
        if (!batchMode) void clearHandoff(route)
        batchJob.addFiles(incoming)
        return
      }
      if (onFileAccepted) onFileAccepted(incoming[0])
      else if (onFilesAccepted) onFilesAccepted([incoming[0]])
    },
    [
      batchEnabled,
      batchMode,
      validateIncoming,
      batchJob,
      onFileAccepted,
      onFilesAccepted,
      route,
    ],
  )

  const batchZipName = outputFileName(
    batch?.operation ?? 'batch',
    batchJob.items[0]?.file.name ?? 'files',
    '.zip',
  )
  const {
    zipStem: batchZipStem,
    resolvedZipName: resolvedBatchZipName,
    setZipStem: setBatchZipStem,
  } = useBatchZipStem({
    zipName: batchZipName,
    fallbackStem: 'batch_files',
  })
  const effectiveBatchUnlockInFlight = batchMode && batchUnlockInFlight
  const batchRunnable = batchJob.summary.queued + batchJob.summary.cancelled
  const batchCanStart = !submitDisabled && !effectiveBatchUnlockInFlight
  const batchActionLabel =
    batchRunnable === 0
      ? 'Process'
      : `${batchJob.summary.cancelled > 0 ? 'Resume' : 'Process'} ${batchRunnable} file${
          batchRunnable === 1 ? '' : 's'
        }`
  const handleMobileBatchSheetSubmit = useCallback(() => {
    if (batchJob.isRunning || !batchCanStart || batchRunnable === 0) return
    closeMobileSettings()
    void batchJob.start()
  }, [batchJob, batchCanStart, batchRunnable, closeMobileSettings])

  // The per-file cap in DropZone cannot see the other files, so a multi-file tool could
  // assemble 3×12 MB and only find out from the server. Refuse the files that would cross the
  // request budget and say so, instead of accepting them and failing later.
  const [budgetNotice, setBudgetNotice] = useState<string | null>(null)
  const addFiles = useCallback(
    (raw: File[]) => {
      setFileNotice(null)
      if (!isMulti || !onFilesAccepted) {
        const incoming = validateIncoming(raw)
        if (incoming[0] && onFileAccepted) onFileAccepted(incoming[0])
        return
      }
      const incoming = acceptedOnly(raw)
      if (incoming.length === 0) return
      const { accepted, skipped } = fitToBudget(selected, incoming)
      if (accepted.length) onFilesAccepted(accepted)
      setBudgetNotice(
        skipped.length
          ? `${skipped.length} file${skipped.length === 1 ? '' : 's'} not added — ${
              skipped.length === 1 ? 'it' : 'they'
            } would push this request over the ${MAX_TOTAL_UPLOAD_MB} MB limit.`
          : null,
      )
    },
    [acceptedOnly, validateIncoming, isMulti, onFilesAccepted, onFileAccepted, selected],
  )

  // Keep the latest `addFiles` and `addIncoming` reachable from stable listeners without
  // re-binding them. The dep arrays are explicit so refs only refresh when callbacks change.
  const addFilesRef = useRef(addFiles)
  useEffect(() => {
    addFilesRef.current = addFiles
  }, [addFiles])
  const addIncomingRef = useRef(addIncoming)
  useEffect(() => {
    addIncomingRef.current = addIncoming
  }, [addIncoming])

  const onEscapeOverlayRef = useRef(onEscapeOverlay)
  useEffect(() => {
    onEscapeOverlayRef.current = onEscapeOverlay
  }, [onEscapeOverlay])

  const [chainBusy, setChainBusy] = useState<string | null>(null)
  const [zipChainState, setZipChainState] = useState<ZipChainState | null>(null)
  const effectiveChainBusy = chainBusy ?? handoffChainBusy
  const effectiveBatchChainError = batchChainError ?? handoffChainError

  const isZipResult = Boolean(resultBlob && isZipBlob(resultBlob, resolvedFileName))

  useEffect(() => {
    if (!isDone || doneContent || !resultBlob || !isZipResult) {
      setZipChainState(null)
      return
    }
    if (resultBlob.size > MAX_CLIENT_UNZIP_BYTES) {
      setZipChainState({
        status: 'unavailable',
        reason:
          'This ZIP archive exceeds the 50 MB in-browser unpacking limit. Download the ZIP first to open files in another tool.',
      })
      return
    }

    let cancelled = false
    setZipChainState({ status: 'unpacking' })

    void (async () => {
      try {
        const [zipUnpack, toolsMod] = await Promise.all([
          import('@/lib/zipUnpack'),
          import('@/lib/tools'),
        ])
        if (cancelled) return

        // Inspect only ZIP Central Directory headers so ChainBar renders without decompressing
        // archive payloads until the user clicks a target tool.
        const manifest = await zipUnpack.inspectZipManifest(resultBlob, {
          maxBytes: MAX_CLIENT_UNZIP_BYTES,
          maxEntries: MAX_BATCH_FILES,
          filterEntry: (path) =>
            toolsMod.detectInputFile(
              zipUnpack.inferZipEntryMime(path),
              zipUnpack.zipEntryBaseName(path),
            ) !== null,
        })
        if (cancelled) return

        if (!manifest.ok) {
          setZipChainState({
            status: 'unavailable',
            reason:
              manifest.reason === 'too-many-entries'
                ? `This ZIP archive contains more than ${MAX_BATCH_FILES} chainable files, which exceeds the ${MAX_BATCH_FILES}-file batch handoff limit. Download the ZIP first to process them in smaller batches.`
                : manifest.reason === 'compressed-too-large' ||
                    manifest.reason === 'uncompressed-too-large'
                  ? 'This ZIP archive expands beyond the 50 MB in-browser unpacking limit. Download the ZIP first to open files in another tool.'
                  : 'Could not inspect this ZIP archive in your browser. Download the ZIP first to open files in another tool.',
          })
          return
        }

        const chainableEntries = manifest.entries
        const skippedCount = manifest.skippedCount

        if (chainableEntries.length === 0) {
          // Download-only fallback when an archive contains no chainable files.
          setZipChainState(null)
          return
        }
        if (chainableEntries.some((entry) => entry.size > MAX_FILE_SIZE_BYTES)) {
          setZipChainState({
            status: 'unavailable',
            reason: `One or more files in this ZIP archive exceed the ${MAX_FILE_SIZE_MB} MB per-file limit. Download the ZIP first to open them manually.`,
          })
          return
        }

        const usedNames = new Set<string>()
        const chainableFiles = chainableEntries.map((entry) => ({
          name: dedupeFilename(entry.name, usedNames),
          type: entry.mimeType,
          size: entry.size,
        }))

        if (chainableFiles.length > 1) {
          const compatible = toolsMod.getBatchChainableTools({
            route,
            files: chainableFiles.map((extracted) => ({
              mimeType: extracted.type,
              fileName: extracted.name,
            })),
            totalBytes: chainableFiles.reduce((sum, file) => sum + file.size, 0),
          }).all
          if (compatible.length === 0) {
            setZipChainState({
              status: 'unavailable',
              reason:
                'This ZIP archive contains mixed file types that cannot be chained together. Download the ZIP first to open them individually.',
            })
            return
          }
        }

        setZipChainState({ status: 'ready', files: chainableFiles, skippedCount })
      } catch {
        if (cancelled) return
        setZipChainState({
          status: 'unavailable',
          reason:
            'Could not inspect this ZIP archive in your browser. Download the ZIP first to open files in another tool.',
        })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [isDone, doneContent, resultBlob, isZipResult, route])

  // Chaining re-uses the same IndexedDB handoff as drag-to-card: stash the result for the next
  // route, then navigate. The next tool opens with the file(s) already loaded.
  const chainTo = async (target: string) => {
    setChainBusy(target)
    setShareStatus(null)
    try {
      if (zipChainState?.status === 'ready') {
        if (!resultBlob) {
          setShareStatus(
            'Could not prepare these files for the next tool — download the ZIP and open them manually.',
          )
          return
        }
        const [zipUnpack, toolsMod] = await Promise.all([
          import('@/lib/zipUnpack'),
          import('@/lib/tools'),
        ])
        const unpacked = await zipUnpack.unpackZipEntries(resultBlob, {
          maxBytes: MAX_CLIENT_UNZIP_BYTES,
          maxEntries: MAX_BATCH_FILES,
          filterEntry: (path) =>
            toolsMod.detectInputFile(
              zipUnpack.inferZipEntryMime(path),
              zipUnpack.zipEntryBaseName(path),
            ) !== null,
        })
        if (!unpacked.ok) {
          setShareStatus(
            unpacked.reason === 'compressed-too-large' ||
              unpacked.reason === 'uncompressed-too-large'
              ? 'This ZIP archive expands beyond the 50 MB in-browser unpacking limit — download the ZIP and open them manually.'
              : unpacked.reason === 'too-many-entries'
                ? `These files exceed the handoff limit (max ${MAX_BATCH_FILES} files, ${MAX_FILE_SIZE_MB} MB each) — download the ZIP and open them manually.`
                : 'Could not prepare these files for the next tool — download the ZIP and open them manually.',
          )
          return
        }
        const usedNames = new Set<string>()
        const extractedFiles = unpacked.entries.map((entry) => {
          const uniqueName = dedupeFilename(entry.name, usedNames)
          return new File([entry.bytes], uniqueName, { type: entry.mimeType })
        })
        if (extractedFiles.length === 0) {
          setShareStatus(
            'Could not prepare these files for the next tool — download the ZIP and open them manually.',
          )
          return
        }
        const handed = await handoffResultFiles(target, extractedFiles, (href) => {
          useAppStore.getState().clearDirtyWorkspace(route)
          router.push(href)
        })
        if (!handed) {
          setShareStatus(
            `These files exceed the handoff limit (max ${MAX_BATCH_FILES} files, ${MAX_FILE_SIZE_MB} MB each) — download the ZIP and open them manually.`,
          )
        }
        return
      }
      const handed = await handoffResultFile(target, resultBlob, resolvedFileName, (href) => {
        useAppStore.getState().clearDirtyWorkspace(route)
        router.push(href)
      })
      if (!handed) {
        setShareStatus(
          'This result is too large for another tool (30 MB limit) — download it and open it there manually.',
        )
      }
    } catch {
      // IndexedDB quota/unavailable: surface instead of failing silently.
      setShareStatus(
        zipChainState?.status === 'ready'
          ? 'Could not prepare these files for the next tool — download the ZIP and open them manually.'
          : 'Could not prepare this result for the next tool — download it and open it there manually.',
      )
    } finally {
      setChainBusy(null)
    }
  }

  const chainBatchItem = useCallback(
    async (item: BatchItem, target: string) => {
      if (!item.resultBlob || item.resultBlob.size > MAX_FILE_SIZE_BYTES) return
      const name = item.downloadName ?? item.file.name
      const fileToStash = new File([item.resultBlob], name, {
        type: item.resultBlob.type || 'application/octet-stream',
      })
      setChainBusy(`${item.id}:${target}`)
      setBatchChainError(null)
      try {
        await stashFile(target, fileToStash)
        useAppStore.getState().clearDirtyWorkspace(route)
        router.push(target)
      } catch {
        setBatchChainError(
          'Could not prepare this file for the next tool — download it below and open the target tool manually.',
        )
      } finally {
        setChainBusy(null)
      }
    },
    [route, router],
  )

  const chainBatchAll = useCallback(
    async (items: BatchItem[], target: string) => {
      const filesToStash = items
        .filter((item): item is BatchItem & { resultBlob: Blob } => item.status === 'done' && Boolean(item.resultBlob))
        .map((item) => {
          const name = item.downloadName ?? item.file.name
          return new File([item.resultBlob], name, {
            type: item.resultBlob.type || 'application/octet-stream',
          })
        })
      if (filesToStash.length === 0) return
      setBatchChainError(null)
      await chainResultFiles({
        target,
        files: filesToStash,
        busyKey: `all:${target}`,
      })
    },
    [chainResultFiles],
  )

  // Files dropped on a tool card (or chained from a previous result/batch/ZIP) were stashed for
  // this route before navigation. Pick them up once, so the tool opens already loaded.
  useEffect(() => {
    let cancelled = false
    void takeFiles(window.location.pathname).then((handed) => {
      if (cancelled || handed.length === 0) return
      if (batchEnabled) {
        addIncomingRef.current(handed)
      } else {
        addFilesRef.current(handed)
      }
    })
    return () => {
      cancelled = true
    }
  }, [batchEnabled])

  // Keyboard affordances, defined once for every tool page:
  //   Esc        — clear the selection
  //   Ctrl/Cmd+S — save the finished result instead of the browser's "save page" dialog
  //   Enter      — run the tool when focus is not in a field or on an interactive control
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && windowDragActiveRef.current) {
        clearWindowDrag()
        if (!hasBlockingShellOverlay()) {
          event.preventDefault()
        }
        return
      }

      // A native <dialog> owns Escape, Ctrl/Cmd+S and Enter while it is open. This listener runs
      // in the capture phase so it sees the open dialog *before* the dialog's own bubble handler
      // closes it — checking `dialog[open]` on the bubble phase was too late (the lightbox's Escape
      // handler closed the dialog first, so the guard saw no dialog and wiped the finished job).
      if (shouldIgnoreShellEvent(event)) {
        return
      }

      const typing = isEditableTarget(event.target)

      if (event.key === 'Escape') {
        if (!typing && onEscapeOverlayRef.current?.()) {
          event.preventDefault()
          return
        }
        if (!typing && isActive && !isSubmitting && !batchJob.isRunning && escapeClears) {
          requestReset()
        }
        return
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        if (batchMode) {
          event.preventDefault()
          if (
            !typing &&
            !effectiveBatchUnlockInFlight &&
            !isInteractiveTarget(event.target) &&
            batchJob.summary.done > 0 &&
            !batchJob.isZipping
          ) {
            void batchJob.downloadAllZip(resolvedBatchZipName)
          }
          return
        }
        if (downloadUrl) {
          event.preventDefault()
          const link = document.createElement('a')
          link.href = downloadUrl
          link.download = resolvedFileName
          link.click()
          return
        }
      }

      if (
        event.key === 'Enter' &&
        !event.isComposing &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !typing &&
        isActive &&
        !isInteractiveTarget(event.target)
      ) {
        if (batchMode) {
          if (!batchJob.isRunning && batchCanStart && batchRunnable > 0) {
            event.preventDefault()
            void batchJob.start()
          }
          return
        }
        if (
          !isError &&
          !isSubmitting &&
          !effectiveSubmitDisabled &&
          !isDone &&
          !overBudget &&
          onSubmit
        ) {
          event.preventDefault()
          onSubmit()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    isActive,
    batchMode,
    isError,
    isSubmitting,
    batchJob,
    batchCanStart,
    batchRunnable,
    effectiveBatchUnlockInFlight,
    resolvedBatchZipName,
    effectiveSubmitDisabled,
    isDone,
    downloadUrl,
    resolvedFileName,
    requestReset,
    onSubmit,
    overBudget,
    escapeClears,
    clearWindowDrag,
  ])

  const handlePaste = useCallback(
    (pasted: File[]) => {
      if (isMulti) {
        addFiles(pasted)
        return
      }
      setFileNotice(null)
      const incoming = validateIncoming(pasted)
      if (incoming.length === 0) return
      if (batchEnabled && batchMode) {
        batchJob.addFiles(incoming)
        return
      }
      if (batchEnabled && incoming.length > 1) {
        const applyBatch = () => {
          clearRecoveryErrors()
          if (isError) {
            ;(job.reset ?? onRetry)?.()
          }
          void clearHandoff(route)
          batchJob.addFiles(incoming)
          if (selected[0]) {
            onBatchEscalate?.()
          }
        }
        if (selected[0]) {
          guardAction(
            {
              title: 'Discard unsaved edits?',
              description: `Replacing ${selected[0].name} with ${incoming.length} files will discard your unsaved changes in ${title}. You cannot undo this action.`,
              confirmLabel: 'Discard and replace',
              cancelLabel: 'Keep editing',
            },
            applyBatch,
          )
        } else {
          applyBatch()
        }
        return
      }
      const candidate = incoming[0]
      const applyCandidate = () => {
        applySingleFileReplacementRef.current(candidate, { allowFilesFallback: true })
      }
      if (selected[0]) {
        guardAction(buildReplacePrompt(selected[0], candidate, title), applyCandidate)
      } else if (editorMode) {
        guardAction(
          {
            title: 'Discard unsaved edits?',
            description: `Loading ${candidate.name} will discard your unsaved changes in ${title}. You cannot undo this action.`,
            confirmLabel: 'Discard and replace',
            cancelLabel: 'Keep editing',
          },
          applyCandidate,
        )
      } else {
        applyCandidate()
      }
    },
    [
      isMulti,
      addFiles,
      validateIncoming,
      batchEnabled,
      batchMode,
      batchJob,
      selected,
      guardAction,
      route,
      onBatchEscalate,
      title,
      clearRecoveryErrors,
      isError,
      job.reset,
      onRetry,
      editorMode,
    ],
  )

  const handlePasteRef = useRef(handlePaste)
  useEffect(() => {
    handlePasteRef.current = handlePaste
  }, [handlePaste])

  const isPasteBlocked = isDone || isSubmitting || batchJob.isRunning || isLockedWorkspace

  // Paste a screenshot or a copied file straight into the tool.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (
        shouldIgnoreShellEvent(event, {
          busy: isPasteBlocked,
          ignoreEditableTarget: true,
        })
      ) {
        return
      }
      const pasted = Array.from(event.clipboardData?.files ?? [])
      if (pasted.length === 0) return
      event.preventDefault()
      handlePasteRef.current(pasted)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [isPasteBlocked])

  // Intercept OS file drags across the entire window so dropping onto an active workspace,
  // batch queue, or busy state never triggers browser navigation and routes through the same
  // validation and dirty-state guards as clipboard paste.
  useEffect(() => {
    const updateDrag = (event: DragEvent) => {
      const fileCount = Math.max(1, getDragFileCount(event.dataTransfer))
      const blocked = isPasteBlocked || hasBlockingShellOverlay()
      windowDragActiveRef.current = true
      setWindowDrag((prev) =>
        prev && prev.fileCount === fileCount && prev.blocked === blocked
          ? prev
          : { fileCount, blocked },
      )
      return blocked
    }

    const onWindowDragEnter = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return
      if (event.defaultPrevented) {
        clearWindowDrag()
        return
      }
      updateDrag(event)
    }

    const onWindowDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return
      if (event.defaultPrevented) {
        clearWindowDrag()
        return
      }
      event.preventDefault()
      const blocked = updateDrag(event)
      if (event.dataTransfer) {
        try {
          event.dataTransfer.dropEffect = blocked ? 'none' : 'copy'
        } catch {
          // Synthetic or read-only DataTransfer objects may disallow setting dropEffect.
        }
      }
    }

    const onWindowDragLeave = (event: DragEvent) => {
      if (!windowDragActiveRef.current) return
      if (isWindowDragLeave(event)) {
        clearWindowDrag()
      }
    }

    const onWindowDrop = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) {
        if (windowDragActiveRef.current) clearWindowDrag()
        return
      }
      const alreadyHandled = event.defaultPrevented
      clearWindowDrag()
      if (alreadyHandled) return
      event.preventDefault()
      if (isPasteBlocked || hasBlockingShellOverlay()) return
      const dropped = Array.from(event.dataTransfer?.files ?? [])
      if (dropped.length === 0) return
      handlePasteRef.current(dropped)
    }

    window.addEventListener('dragenter', onWindowDragEnter)
    window.addEventListener('dragover', onWindowDragOver)
    window.addEventListener('dragleave', onWindowDragLeave)
    window.addEventListener('drop', onWindowDrop)
    window.addEventListener('dragend', clearWindowDrag)
    window.addEventListener('blur', clearWindowDrag)
    return () => {
      window.removeEventListener('dragenter', onWindowDragEnter)
      window.removeEventListener('dragover', onWindowDragOver)
      window.removeEventListener('dragleave', onWindowDragLeave)
      window.removeEventListener('drop', onWindowDrop)
      window.removeEventListener('dragend', clearWindowDrag)
      window.removeEventListener('blur', clearWindowDrag)
    }
  }, [clearWindowDrag, isPasteBlocked])

  const dropOverlayCopy = ((): {
    variant: WorkspaceDropOverlayVariant
    heading: string
    description: string
  } | null => {
    if (!windowDrag) return null
    const blocked = windowDrag.blocked || isPasteBlocked || hasBlockingShellOverlay()
    const count = Math.max(1, windowDrag.fileCount)
    if (blocked) {
      const description =
        isSubmitting || batchJob.isRunning
          ? 'Wait for the current job to finish before dropping new files.'
          : isLockedWorkspace
            ? 'Unlock or remove the protected PDF before dropping new files.'
            : isDone
              ? 'Start over or adjust settings before dropping new files.'
              : 'Close the active dialog before dropping new files.'
      return {
        variant: 'blocked',
        heading: 'File drop unavailable right now',
        description,
      }
    }
    if (isMulti) {
      return {
        variant: 'add',
        heading: count > 1 ? `Drop ${count} files to add` : 'Drop to add file',
        description: `Valid files will be added to ${title}.`,
      }
    }
    if (batchEnabled && batchMode) {
      return {
        variant: 'add',
        heading: count > 1 ? `Drop ${count} files to add to batch` : 'Drop to add to batch queue',
        description: `Valid files will be added to the ${title} batch queue.`,
      }
    }
    if (batchEnabled && count > 1) {
      return {
        variant: 'batch-start',
        heading: `Drop ${count} files to start a batch`,
        description: selected[0]
          ? `Replaces ${selected[0].name} and opens a batch queue in ${title}.`
          : `Valid files will open in a ${title} batch queue.`,
      }
    }
    if (selected[0]) {
      return {
        variant: 'replace',
        heading: 'Drop to replace current file',
        description: hasUnsavedChanges
          ? `Replaces ${selected[0].name} in ${title}. You will be asked before discarding unsaved edits.`
          : `Replaces ${selected[0].name} in ${title}.`,
      }
    }
    if (editorMode) {
      return {
        variant: 'replace',
        heading: 'Drop to load file',
        description: hasUnsavedChanges
          ? `Loads a file into ${title}. You will be asked before discarding unsaved edits.`
          : `Loads a file into ${title}.`,
      }
    }
    return {
      variant: 'open',
      heading: count > 1 && batchEnabled ? `Drop ${count} files to open` : 'Drop file to open',
      description: `Opens directly in ${title}.`,
    }
  })()

  const effectivePoliteStatusMessage = dropOverlayCopy
    ? `${dropOverlayCopy.heading}. ${dropOverlayCopy.description}`
    : politeStatusMessage

  return (
    <ToolPageLayout icon={icon} title={title} subtitle={subtitle} active={isActive}>
      <ToolShellGuardContext value={guardContextValue}>
      <LiveStatusRegion politeness="polite" message={effectivePoliteStatusMessage} />
      <div ref={shellRef} className="min-w-0">
        {!isActive && !isDone && !isError && !isSubmitting && (
          <div
            key="dropzone"
            ref={dropzoneRef}
            tabIndex={-1}
            role="region"
            aria-label={`${title} upload`}
            className="flex flex-col gap-3 min-w-0 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <DropZone
              onFileAccepted={
                batchEnabled
                  ? (next) => addIncoming([next])
                  : (onFileAccepted ?? (() => undefined))
              }
              onFilesAccepted={batchEnabled ? addIncoming : addFiles}
              onFilesRejected={rejectFiles}
              multiple={isMulti || batchEnabled}
              batchEnabled={batchEnabled}
              accept={accept}
              placeholderText={dropzoneText}
              maxSize={batchEnabled ? MAX_FILE_SIZE_BYTES : undefined}
              sizeLimitLabel={
                batchEnabled ? `${MAX_FILE_SIZE_MB} MB per file` : undefined
              }
              error={fileNotice}
            />
            {dropzoneHint && <p className="text-center text-xs text-muted">{dropzoneHint}</p>}
          </div>
        )}

        {batchMode && (
          <div
            key="batch-workspace"
            className="animate-panel-enter flex min-w-0 flex-col gap-4 pb-28 lg:pb-0"
          >
            <BatchWorkspace
              batchJob={batchJob}
              settings={settings}
              validationError={validationError}
              fileNotice={fileNotice}
              submitDisabled={Boolean(submitDisabled)}
              submitHint={typeof submitHint === 'string' ? submitHint : undefined}
              accept={replaceAccept}
              zipStem={batchZipStem}
              onZipStemChange={setBatchZipStem}
              resolvedZipName={resolvedBatchZipName}
              hideSidebar={useMobileBatchLayout}
              onUnlockInFlightChange={setBatchUnlockInFlight}
              route={route}
              inlineUnlockEnabled={!isUnlockRoute && isPdfTool}
              unlockActionVerb={resolvedUnlockActionVerb}
              busyChainKey={effectiveChainBusy}
              busyRecoveryItemId={recovery.busyItemId}
              chainError={effectiveBatchChainError}
              onDismissChainError={() => {
                setBatchChainError(null)
                clearChainError()
              }}
              recoveryError={recovery.error}
              onDismissRecoveryError={() => recovery.clearError()}
              busyOcrItemId={busyOcrItemId}
              ocrError={ocrError}
              onDismissOcrError={clearOcrError}
              onChainItem={(item, href) => void chainBatchItem(item, href)}
              onChainAll={(items, href) => void chainBatchAll(items, href)}
              onRecoverItem={(item, recoveryCode) => {
                if (recoveryCode === 'ENCRYPTED_PDF' && isUnlockRoute) return
                if (recoveryCode === 'CORRUPT_PDF' && isRepairRoute) return
                void recovery.handoff(recoveryCode, item.file, `batch:${item.id}`)
              }}
              onOcrItem={
                isOcrRoute ? undefined : (item) => void handoffToOcr(item.file, `batch:${item.id}`)
              }
              onClear={requestReset}
            />
          </div>
        )}

        {isWorkspace && (
          <div
            key="file-selected"
            ref={workspaceRef}
            tabIndex={-1}
            role="region"
            aria-label={`${title} workspace`}
            className={`${editorMode ? '' : 'animate-panel-enter '}flex flex-col gap-3 sm:gap-5 min-w-0 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
              (useMobilePreviewFirst || (useMobileFormFirst && Boolean(submitLabel))) &&
              !isLockedWorkspace
                ? useMobilePreviewFirst && submitHint
                  ? 'pb-32 lg:pb-0'
                  : 'pb-28 lg:pb-0'
                : ''
            }`}
          >
            {contextBanner}

            {/* Selected file(s) */}
            {!editorMode && !hideFileBar && (
            <div className="flex items-center gap-3 min-w-0 rounded-xl border border-card-border bg-surface px-3 py-2.5 shadow-sm">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-text">
                <FileText className="h-4 w-4" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="truncate text-sm font-medium tracking-tight">
                  {isMulti
                    ? `${selected.length} file${selected.length === 1 ? '' : 's'}`
                    : selected[0]?.name}
                </p>
                <span className="mt-0.5 block truncate font-mono text-[11px] tabular-nums text-muted">
                  {formatBytes(totalSize)}
                  {isMulti && (
                    <span className={overBudget ? ' text-danger' : ''}>
                      {' '}
                      of {MAX_TOTAL_UPLOAD_MB} MB
                    </span>
                  )}
                  {isLockedWorkspace ? (
                    <> · Password-protected</>
                  ) : fileMeta ? (
                    <> · {fileMeta}</>
                  ) : null}
                </span>
              </div>
              {isMulti ? (
                <FilePickerButton
                  accept={replaceAccept}
                  multiple
                  ariaLabel="Add files"
                  className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors"
                  onFilesSelected={(next) => addFiles(next)}
                >
                  <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Add files</span>
                </FilePickerButton>
              ) : (
                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  {batchEnabled && file && (
                    <FilePickerButton
                      accept={replaceAccept}
                      multiple
                      ariaLabel="Add more files"
                      className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-card-border bg-surface-2 px-3 text-[13px] font-semibold text-foreground hover:border-input-border/60 hover:bg-surface-2/80 transition-colors"
                      onFilesSelected={escalateToBatch}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">Add more files</span>
                    </FilePickerButton>
                  )}
                  <FilePickerButton
                    accept={replaceAccept}
                    ariaLabel="Replace"
                    className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors"
                    onFilesSelected={(next) => {
                      const candidate = next[0]
                      if (!candidate) return
                      if (!matchesAccept(candidate)) {
                        rejectFiles([{ file: candidate, reason: 'invalid-type' }])
                        return
                      }
                      if (candidate.size > MAX_FILE_SIZE_BYTES) {
                        rejectFiles([{ file: candidate, reason: 'too-large' }])
                        return
                      }
                      const applyReplace = () => {
                        applySingleFileReplacementRef.current(candidate)
                      }
                      if (selected[0]) {
                        guardAction(buildReplacePrompt(selected[0], candidate, title), applyReplace)
                      } else {
                        applyReplace()
                      }
                    }}
                  >
                    <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Replace</span>
                  </FilePickerButton>
                </div>
              )}
              <button
                type="button"
                onClick={requestReset}
                aria-label={isMulti ? 'Remove all files' : 'Remove file'}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-danger-subtle hover:text-danger transition-colors cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            )}

            {validationError && <AlertBanner>{validationError}</AlertBanner>}
            {fileNotice && <AlertBanner>{fileNotice}</AlertBanner>}

            {(budgetNotice || overBudget) && (
              <AlertBanner>{budgetNotice ?? UPLOAD_LIMIT_MESSAGE}</AlertBanner>
            )}

            {isLockedWorkspace && file ? (
              <div className="flex flex-1 items-center justify-center py-6 sm:py-10">
                <InlinePdfUnlockCard
                  file={file}
                  route={normalizedRoute || route}
                  actionVerb={resolvedUnlockActionVerb}
                  onUnlocked={handleInlineUnlocked}
                  onChooseAnotherFile={requestReset}
                />
              </div>
            ) : workspace ? (
              <div className="flex min-w-0 flex-col gap-4">
                {/* Coarse boundary by necessity: `workspace` is an opaque node
                    (editor chrome + preview together), so a crash here replaces
                    the whole workspace, Export controls included. Tools whose
                    workspace mixes editor and preview must add their own inner
                    boundary around the preview (WebToPdfWorkspace does) for
                    finer isolation; render-errors only — async pdf.js failures
                    surface via load state, not this boundary. */}
                <ErrorBoundary
                  resetKeys={previewResetKeys}
                  fallbackTitle="Workspace preview could not render"
                  fallbackDescription="This document could not be previewed in your browser."
                  fallbackNote="Try retrying the preview or replacing the file above."
                >
                  {workspace}
                </ErrorBoundary>
              </div>
            ) : (
            /* Settings + preview */
            <>
              {useMobilePreviewFirst && mobileQuickBar && (
                <div className="min-w-0 lg:hidden">{mobileQuickBar}</div>
              )}

              <div
                className={`grid grid-cols-1 gap-3 sm:gap-5 items-start min-w-0 ${
                  preview ? 'lg:grid-cols-[300px_minmax(0,1fr)]' : ''
                }`}
              >
                {/* Sticky on desktop: a long preview must not scroll the controls out of reach.
                    The column gets its own scrollport so a tall settings panel is still reachable.
                    No `overscroll-contain`: when the panel reaches its end the wheel must carry on
                    to the page, otherwise the page appears frozen while the cursor is over it. */}
                {!useMobilePreviewFirst && (
                  <div
                    className={`${
                      mobileLayout === 'canvas-first' && preview && mediaResolved
                        ? 'hidden lg:flex'
                        : 'flex'
                    } flex-col gap-4 min-w-0 ${
                      mobileLayout === 'form-first'
                        ? 'order-1 lg:pb-14 lg:[scroll-padding-block-end:4.5rem]'
                        : 'order-2 lg:order-1 pb-16 [scroll-padding-block-end:4.5rem] lg:pb-14'
                    } lg:sticky lg:top-0 lg:max-h-[calc(100dvh-var(--navbar-h)-var(--workspace-chrome-h))] lg:overflow-y-auto lg:pr-1 lg:[scrollbar-gutter:stable]`}
                  >
                    {settings && mobileLayout === 'form-first' ? (
                      <div className="flex flex-col gap-4 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 sm:p-4 shadow-sm lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none">
                        {settings}
                      </div>
                    ) : (
                      settings
                    )}
                    {!useMobileFormFirst && (
                      <div className="sticky bottom-3 [@media(max-height:800px)]:static lg:bottom-0 lg:-mx-1 lg:px-1 lg:pb-1 lg:bg-background/90 lg:backdrop-blur-sm">
                        <button
                          onClick={onSubmit}
                          disabled={isSubmitting || effectiveSubmitDisabled || overBudget}
                          className="w-full h-11 flex items-center justify-center rounded-xl bg-accent text-accent-foreground text-sm font-semibold hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        >
                          {submitLabel}
                        </button>
                        {submitHint && (
                          <p className="mt-1.5 text-center text-[11px] text-muted">{submitHint}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {preview && (
                  <div
                    className={`min-w-0 ${
                      mobileLayout === 'form-first' ? 'order-2' : 'order-1 lg:order-2'
                    } rounded-xl border border-card-border bg-surface shadow-sm overflow-hidden`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0 px-3.5 sm:px-4 py-2.5 sm:py-3 border-b border-border">
                      <span className="text-[13px] font-semibold sm:truncate">{preview.title}</span>
                      {preview.aside && (
                        <span className="shrink-0 max-w-full font-mono text-xs tabular-nums text-muted">
                          {preview.aside}
                        </span>
                      )}
                    </div>
                    <div className="p-2.5 sm:p-4">
                      <ErrorBoundary
                        resetKeys={previewResetKeys}
                        fallbackTitle="Preview could not render"
                        fallbackDescription="This file could not be previewed in your browser, but your file is still ready to process."
                        fallbackNote={
                          submitLabel
                            ? `Select ${submitLabel} to continue without preview.`
                            : 'Server processing still works without a browser preview.'
                        }
                      >
                        {preview.children}
                      </ErrorBoundary>
                    </div>
                  </div>
                )}
              </div>
            </>
            )}
          </div>
        )}

        {useMobileBatchLayout && (
          <>
            <div
              role="region"
              aria-label="Mobile workspace actions"
              data-testid="mobile-bottom-bar"
              className="fixed inset-x-0 bottom-0 z-30 flex flex-col gap-1.5 border-t border-border bg-background/95 px-4 py-3 backdrop-blur-md lg:hidden"
            >
              <div className="flex items-center gap-3">
                {settings && (
                  <button
                    ref={mobileSettingsTriggerRef}
                    type="button"
                    onClick={() => setMobileSettingsOpen(true)}
                    aria-haspopup="dialog"
                    aria-expanded={mobileSettingsOpen}
                    className="inline-flex h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-xl border border-card-border bg-surface px-4 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
                  >
                    <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
                    <span>{mobileSettingsLabel}</span>
                  </button>
                )}

                {batchJob.isRunning ? (
                  <button
                    type="button"
                    onClick={batchJob.cancel}
                    className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold text-foreground transition-colors hover:bg-surface-2"
                  >
                    Cancel
                  </button>
                ) : batchRunnable > 0 ? (
                  <button
                    type="button"
                    onClick={() => void batchJob.start()}
                    disabled={!batchCanStart}
                    className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Play className="h-4 w-4" aria-hidden="true" />
                    {batchActionLabel}
                  </button>
                ) : batchJob.summary.done > 0 ? (
                  <>
                    {batchJob.summary.failed > 0 && (
                      <button
                        type="button"
                        onClick={() => void batchJob.retryFailed()}
                        className="flex h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-border bg-surface px-3 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        Retry failed
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void batchJob.downloadAllZip(resolvedBatchZipName)}
                      disabled={batchJob.isZipping}
                      aria-busy={batchJob.isZipping}
                      className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {batchJob.isZipping ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <FileArchive className="h-4 w-4" aria-hidden="true" />
                      )}
                      {batchJob.isZipping ? 'Creating ZIP...' : 'Download All (.zip)'}
                    </button>
                  </>
                ) : batchJob.summary.failed > 0 ? (
                  <button
                    type="button"
                    onClick={() => void batchJob.retryFailed()}
                    className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover"
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden="true" />
                    Retry failed
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled
                    className="flex h-11 flex-1 cursor-not-allowed items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground opacity-50"
                  >
                    <Play className="h-4 w-4" aria-hidden="true" />
                    {batchActionLabel}
                  </button>
                )}
              </div>
              {!batchJob.isRunning && batchRunnable > 0 && submitHint && (
                <p className="text-center text-[11px] leading-tight text-muted">{submitHint}</p>
              )}
            </div>

            {settings && (
              <MobileSettingsSheet
                open={mobileSettingsOpen}
                onClose={closeMobileSettings}
                title={mobileSettingsLabel}
                returnFocusRef={mobileSettingsTriggerRef}
                footer={
                  <div className="flex flex-col gap-1.5">
                    <button
                      type="button"
                      onClick={handleMobileBatchSheetSubmit}
                      disabled={batchJob.isRunning || !batchCanStart || batchRunnable === 0}
                      className="flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Play className="h-4 w-4" aria-hidden="true" />
                      {batchActionLabel}
                    </button>
                    {submitHint && (
                      <p className="text-center text-xs text-muted">{submitHint}</p>
                    )}
                  </div>
                }
              >
                {settings}
                <FilePickerButton
                  accept={replaceAccept}
                  multiple
                  disabled={batchJob.isRunning}
                  className={`inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-3 text-[12px] font-semibold transition-colors ${
                    batchJob.isRunning
                      ? 'cursor-not-allowed opacity-50'
                      : 'cursor-pointer hover:bg-surface-2'
                  }`}
                  onFilesSelected={(next) => batchJob.addFiles(next)}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add more files
                </FilePickerButton>
                <p className="text-center text-[10px] leading-relaxed text-muted">
                  Settings apply to every file. {MAX_BATCH_FILES} files max, {MAX_FILE_SIZE_MB} MB each.
                </p>
              </MobileSettingsSheet>
            )}
          </>
        )}

        {isWorkspace && useMobileFormFirst && !isLockedWorkspace && submitLabel && (
          <div
            role="region"
            aria-label="Mobile workspace actions"
            data-testid="mobile-bottom-bar"
            className="fixed inset-x-0 bottom-0 z-30 flex flex-col gap-1.5 border-t border-border bg-background/95 px-4 py-3 backdrop-blur-md lg:hidden"
          >
            <button
              type="button"
              onClick={onSubmit}
              disabled={isSubmitting || effectiveSubmitDisabled || overBudget}
              className="flex h-11 w-full cursor-pointer items-center justify-center rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitLabel}
            </button>
            {submitHint && (
              <p className="text-center text-[11px] text-muted">{submitHint}</p>
            )}
          </div>
        )}

        {isWorkspace && useMobilePreviewFirst && !isLockedWorkspace && (
          <>
            <div
              role="region"
              aria-label="Mobile workspace actions"
              data-testid="mobile-bottom-bar"
              className="fixed inset-x-0 bottom-0 z-30 flex flex-col gap-1.5 border-t border-border bg-background/95 px-4 py-3 backdrop-blur-md lg:hidden"
            >
              {(settings || submitLabel) && (
                <div className="flex items-center gap-3">
                  {settings && (
                    <button
                      ref={mobileSettingsTriggerRef}
                      type="button"
                      onClick={() => setMobileSettingsOpen(true)}
                      aria-haspopup="dialog"
                      aria-expanded={mobileSettingsOpen}
                      className="inline-flex h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-xl border border-card-border bg-surface px-4 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
                    >
                      <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
                      <span>{mobileSettingsLabel}</span>
                    </button>
                  )}
                  {submitLabel && (
                    <button
                      type="button"
                      onClick={onSubmit}
                      disabled={isSubmitting || effectiveSubmitDisabled || overBudget}
                      className="flex h-11 flex-1 cursor-pointer items-center justify-center rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {submitLabel}
                    </button>
                  )}
                </div>
              )}
              {submitHint && (
                <p className="text-center text-[11px] leading-tight text-muted">{submitHint}</p>
              )}
            </div>

            {settings && (
              <MobileSettingsSheet
                open={mobileSettingsOpen}
                onClose={closeMobileSettings}
                title={mobileSettingsLabel}
                returnFocusRef={mobileSettingsTriggerRef}
                footer={
                  submitLabel ? (
                    <div className="flex flex-col gap-1.5">
                      <button
                        type="button"
                        onClick={handleMobileSheetSubmit}
                        disabled={isSubmitting || effectiveSubmitDisabled || overBudget}
                        className="flex h-11 w-full cursor-pointer items-center justify-center rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {submitLabel}
                      </button>
                      {submitHint && (
                        <p className="text-center text-xs text-muted">{submitHint}</p>
                      )}
                    </div>
                  ) : undefined
                }
              >
                {settings}
                {!submitLabel && submitHint && (
                  <p className="text-center text-xs text-muted">{submitHint}</p>
                )}
              </MobileSettingsSheet>
            )}
          </>
        )}

        {!batchMode && (isSubmitting || (isDone && (doneContent || downloadUrl))) && (
          <div
            key="processing-state"
            className="animate-panel-enter flex flex-col items-center py-6 text-center min-w-0"
          >
            {isSubmitting && (
              <div className="w-full max-w-md min-w-0">
                <ProgressBar message={busyMessage} />
              </div>
            )}

            {isDone && doneContent && (
              <div
                ref={doneContentRef}
                tabIndex={-1}
                role="region"
                aria-label={`${title}: ${doneTitle}`}
                className="min-w-0 w-full focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                {doneContent}
              </div>
            )}

            {/* Custom result panels replace the card above, so the server advisory has to be
                rendered here too or it silently disappears for those tools. */}
            {isDone && doneContent && notice && (
              <AlertBanner tone="warning" className="mt-3 w-full max-w-md">
                {notice}
              </AlertBanner>
            )}

            {isDone && doneContent && doneCompare && (
              <div className="mt-1 w-full max-w-4xl min-w-0">
                <ErrorBoundary
                  resetKeys={[route, downloadUrl, fileResetKey]}
                  fallbackTitle="Comparison preview could not render"
                  fallbackDescription="The before-and-after preview could not render in your browser."
                  fallbackNote="Your processed result is still ready above."
                >
                  {doneCompare}
                </ErrorBoundary>
              </div>
            )}

            {isDone && !doneContent && downloadUrl && (
              <div
                ref={doneContentRef}
                tabIndex={-1}
                role="region"
                aria-label={`${title}: ${doneTitle}`}
                className="min-w-0 w-full focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <ResultCompletionCard
                route={route}
                title={doneTitle}
                body={doneBody}
                headingRef={doneHeadingRef}
                downloadUrl={downloadUrl}
                downloadLabel={downloadLabel}
                resultBlob={resultBlob}
                stem={currentStem}
                extension={extension}
                resolvedFileName={resolvedFileName}
                onStemChange={setCurrentStem}
                notice={notice}
                media={
                  doneMedia ? (
                    <ErrorBoundary
                      resetKeys={[route, downloadUrl, fileResetKey]}
                      fallbackTitle="Preview could not render"
                      fallbackDescription="The result preview could not render in your browser."
                      fallbackNote="Your processed file is still ready to download below."
                    >
                      {doneMedia}
                    </ErrorBoundary>
                  ) : null
                }
                compare={
                  resolvedDoneCompare ? (
                    <div className="w-full max-w-4xl min-w-0">
                      <ErrorBoundary
                        resetKeys={[route, downloadUrl, fileResetKey]}
                        fallbackTitle="Comparison preview could not render"
                        fallbackDescription="The before-and-after preview could not render in your browser."
                        fallbackNote="Your processed file is still ready to download below."
                      >
                        {resolvedDoneCompare}
                      </ErrorBoundary>
                    </div>
                  ) : null
                }
                extraActions={doneActions}
                onPreview={enablePdfPreview ? () => setIsPreviewOpen(true) : undefined}
                onAdjustSettings={onRetry ? handleAdjustSettings : undefined}
                secondaryActions={
                  <button
                    type="button"
                    onClick={reset}
                    className="inline-flex h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                  >
                    <span>Start over</span>
                  </button>
                }
                statusMessage={shareStatus}
                onClearStatusMessage={() => setShareStatus(null)}
                zipChain={zipChainState}
                isZipResult={isZipResult}
                busyChainTarget={effectiveChainBusy}
                onChain={(href) => void chainTo(href)}
                />
              </div>
            )}

          </div>
        )}

        {/* Persistent assertive live region owns the error title + detail directly so the actual
            error is announced once without duplicating text in a hidden mirror region. */}
        <div
          className={
            showError
              ? 'flex flex-col items-center gap-4 py-6 text-center min-w-0'
              : undefined
          }
        >
          {showError && (
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-danger-subtle text-danger mb-1">
              <AlertTriangle className="h-7 w-7" />
            </div>
          )}
          <LiveStatusRegion
            politeness="assertive"
            visuallyHidden={!showError}
            className={showError ? 'min-w-0' : undefined}
          >
            {showError ? (
              <>
                <h2
                  ref={errorHeadingRef}
                  tabIndex={-1}
                  className="text-2xl font-bold focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  {errorTitle}
                </h2>
                <p className="text-sm text-muted mt-1 max-w-md">
                  {errorDetail}
                </p>
              </>
            ) : null}
          </LiveStatusRegion>
          {showError && canUnlockHandoff && unlockCandidateFile && canInlineUnlockError && (
            <InlinePdfUnlockCard
              file={unlockCandidateFile}
              route={normalizedRoute || route}
              actionVerb={resolvedUnlockActionVerb}
              fileLabel={`${unlockCandidateFile.name} · ${formatBytes(unlockCandidateFile.size)}`}
              onUnlocked={handleInlineUnlocked}
              onChooseAnotherFile={reset}
              className="mt-1"
            />
          )}
          {showError && canUnlockHandoff && unlockCandidateFile && !canInlineUnlockError && (
            <div className="w-full max-w-md mt-1 rounded-xl border border-card-border bg-surface px-4 py-3 flex items-center justify-between gap-3 text-left shadow-sm">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-muted">
                  <FileText className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {unlockCandidateFile.name}
                  </p>
                  <p className="mt-0.5 font-mono text-xs tabular-nums text-muted">
                    {formatBytes(unlockCandidateFile.size)} · Password protected
                  </p>
                </div>
              </div>
              <Lock className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
            </div>
          )}
          {showError && canRepairHandoff && unlockCandidateFile && (
            <div className="w-full max-w-md mt-1 rounded-xl border border-card-border bg-surface px-4 py-3 flex items-center justify-between gap-3 text-left shadow-sm">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-muted">
                  <FileText className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {unlockCandidateFile.name}
                  </p>
                  <p className="mt-0.5 font-mono text-xs tabular-nums text-muted">
                    {formatBytes(unlockCandidateFile.size)} · Damaged or unreadable PDF
                  </p>
                </div>
              </div>
              <Wrench className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
            </div>
          )}
          {showError && (
            <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center justify-center gap-2.5 sm:gap-3 mt-2">
              {canUnlockHandoff && unlockCandidateFile && !canInlineUnlockError && (
                <button
                  type="button"
                  disabled={unlockBusy !== null}
                  onClick={() => void handoffToUnlock(unlockCandidateFile, 'single')}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent text-accent-foreground px-6 text-sm font-semibold hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Unlock className="h-4 w-4" aria-hidden="true" />
                  <span>{unlockBusy === 'single' ? 'Opening Unlock PDF...' : 'Unlock this PDF'}</span>
                </button>
              )}
              {canRepairHandoff && unlockCandidateFile && (
                <button
                  type="button"
                  disabled={repairBusy !== null}
                  onClick={() => void handoffToRepair(unlockCandidateFile, 'single')}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent text-accent-foreground px-6 text-sm font-semibold hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Wrench className="h-4 w-4" aria-hidden="true" />
                  <span>{repairBusy === 'single' ? 'Opening Repair PDF...' : 'Repair PDF'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={retry}
                className={
                  hasErrorHandoff
                    ? 'inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold hover:bg-surface-2 transition-colors cursor-pointer'
                    : 'inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent text-accent-foreground px-6 text-sm font-semibold hover:bg-accent-hover transition-colors cursor-pointer'
                }
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Try again</span>
              </button>
              {!canInlineUnlockError && (
                <button
                  type="button"
                  onClick={reset}
                  className={
                    hasErrorHandoff
                      ? 'inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border/70 px-5 text-sm font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer'
                      : 'inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border px-6 text-sm font-semibold hover:bg-surface-2 transition-colors cursor-pointer'
                  }
                >
                  <span>{editorMode ? 'Reset editor' : 'Choose another file'}</span>
                </button>
              )}
            </div>
          )}
          {showError && canUnlockHandoff && !canInlineUnlockError && (
            <p className="text-xs text-muted max-w-md">
              {unlockReturnTool
                ? `Your file opens in Unlock PDF and returns to ${unlockReturnTool.name} once unlocked.`
                : 'Your file opens in Unlock PDF so you can remove the password.'}
            </p>
          )}
          {showError && canRepairHandoff && (
            <p className="text-xs text-muted max-w-md">
              {repairReturnTool
                ? `Your file opens in Repair PDF and returns to ${repairReturnTool.name} once repaired.`
                : 'Your file opens in Repair PDF so you can rebuild its structure.'}
            </p>
          )}
          {showError && unlockError && (
            <AlertBanner onDismiss={clearUnlockError} className="w-full max-w-md text-left">
              {unlockError}
            </AlertBanner>
          )}
          {showError && repairError && (
            <AlertBanner onDismiss={clearRepairError} className="w-full max-w-md text-left">
              {repairError}
            </AlertBanner>
          )}
        </div>
      </div>
      </ToolShellGuardContext>
      {dropOverlayCopy && (
        <WorkspaceDropOverlay
          variant={dropOverlayCopy.variant}
          heading={dropOverlayCopy.heading}
          description={dropOverlayCopy.description}
        />
      )}
      <ConfirmDialog {...dirtyDialogProps} />
      {canShowPdfPreview && downloadUrl && isPreviewOpen && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={downloadUrl}
          fileName={previewFileName ?? resolvedFileName}
        />
      )}
    </ToolPageLayout>
  )
}

/**
 * Button for custom `hideFileBar` / `editorMode` workspaces that invokes `ToolShell`'s
 * guarded `requestReset` flow while preserving native focus restoration to the button.
 *
 * Contract: always `type="button"` (a spread `type` cannot override it into a submit).
 * `onClick` fires immediately on click — inside a ToolShell the guarded reset may still be
 * cancelled in the confirm dialog, so do not put confirm-dependent side effects in
 * `onClick`. Outside a ToolShell (no guard context) this is a plain button running `onClick`.
 */
export function ToolShellResetButton({
  children,
  onClick,
  ...buttonProps
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  const guard = useToolShellGuard()
  return (
    <button
      {...buttonProps}
      type="button"
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) {
          guard?.requestReset()
        }
      }}
    >
      {children}
    </button>
  )
}
