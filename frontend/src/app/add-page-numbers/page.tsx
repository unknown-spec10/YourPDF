'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Hash, ZoomIn } from 'lucide-react'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import {
  ENCRYPTION_PROBE_CONCURRENCY,
  usePdfPageCount,
} from '@/components/pdf/usePdfDocument'
import ZoomDialog from '@/components/tool/ZoomDialog'
import MobileQuickBar, { MobileQuickPill } from '@/components/tool/MobileQuickBar'
import ToolShell from '@/components/tool/ToolShell'
import AlertBanner from '@/components/tool/AlertBanner'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { BatchItemError, type BatchFormContext } from '@/hooks/useBatchJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { outputFileName } from '@/lib/filenames'
import { formatPages, pluralize } from '@/lib/format'
import { buildSingleFileFormData, pdfPageCount, submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import {
  PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH,
  PAGE_NUMBER_BATES_DIGITS_DEFAULT,
  PAGE_NUMBER_BATES_DIGITS_MAX,
  PAGE_NUMBER_BATES_DIGITS_MIN,
  PAGE_NUMBER_COLOR_OPTIONS,
  PAGE_NUMBER_DATE_FORMAT_DEFAULT,
  PAGE_NUMBER_DATE_FORMAT_OPTIONS,
  PAGE_NUMBER_FONT_OPTIONS,
  PAGE_NUMBER_FONT_SIZE_MAX,
  PAGE_NUMBER_FONT_SIZE_MIN,
  PAGE_NUMBER_FORMAT_MAX_LENGTH,
  PAGE_NUMBER_MARGIN_MAX,
  PAGE_NUMBER_MARGIN_MIN,
  PAGE_NUMBER_MODE_OPTIONS,
  PAGE_NUMBER_POSITION_LABELS,
  PAGE_NUMBER_POSITION_OPTIONS,
  PAGE_NUMBER_SLOT_ORDER,
  PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH,
  PAGE_NUMBER_START_MAX,
  PAGE_NUMBER_START_MIN,
  type PageNumberMode,
  type PageNumberPosition,
} from '@/lib/pageNumbers'
import { parsePageSpec } from '@/lib/pageRanges'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'

type SlotMap = Record<PageNumberPosition, string>

type PageNumberOptions = {
  position: PageNumberPosition
  slots: Partial<SlotMap>
  format_template: string
  bates_prefix: string
  bates_suffix: string
  bates_digits: number
  date_format: string
  page_mode: PageNumberMode
  pages: string
  skip_first: number
  font_name: string
  font_size: number
  color: string
  margin: number
}

type AddPageNumbersArgs = PageNumberOptions & {
  file: File
  start_number: number
  file_n: number
}

const ZONE_ORDER = PAGE_NUMBER_SLOT_ORDER
const DEFAULT_ZONE: PageNumberPosition = 'bottom-center'
const DEFAULT_TEMPLATE = 'Page {n} of {total}'
const MAX_SLOT_TEMPLATE_LEN = PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH
const MAX_BATES_AFFIX_LEN = PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH
const MIN_BATES_DIGITS = PAGE_NUMBER_BATES_DIGITS_MIN
const MAX_BATES_DIGITS = PAGE_NUMBER_BATES_DIGITS_MAX
const DEFAULT_BATES_DIGITS = PAGE_NUMBER_BATES_DIGITS_DEFAULT
const DEFAULT_DATE_FORMAT = PAGE_NUMBER_DATE_FORMAT_DEFAULT

const EMPTY_SLOTS: SlotMap = {
  'top-left': '',
  'top-center': '',
  'top-right': '',
  'bottom-left': '',
  'bottom-center': DEFAULT_TEMPLATE,
  'bottom-right': '',
}

const POSITION_GRID_TOP = PAGE_NUMBER_POSITION_OPTIONS.filter((opt) => opt.value.startsWith('top-'))
const POSITION_GRID_BOTTOM = PAGE_NUMBER_POSITION_OPTIONS.filter((opt) =>
  opt.value.startsWith('bottom-'),
)
const POSITION_LABELS = PAGE_NUMBER_POSITION_LABELS
const PAGE_MODE_OPTIONS = PAGE_NUMBER_MODE_OPTIONS
const FONT_OPTIONS = PAGE_NUMBER_FONT_OPTIONS
const COLOR_OPTIONS = PAGE_NUMBER_COLOR_OPTIONS
const DATE_FORMAT_OPTIONS = PAGE_NUMBER_DATE_FORMAT_OPTIONS

const TOKEN_CHIPS = [
  { token: '{n}', title: 'Current page number' },
  { token: '{total}', title: 'Total numbered pages' },
  { token: '{bates}', title: 'Zero-padded Bates stamp with prefix & suffix', accent: true },
  { token: '{filename}', title: 'Original PDF filename (without .pdf)' },
  { token: '{date}', title: 'Current date' },
  { token: '{file_n}', title: 'Batch file counter' },
] as const

const MARGIN_PRESETS = [
  { label: 'Small', value: 18 },
  { label: 'Recommended', value: 36 },
  { label: 'Large', value: 54 },
  { label: 'Wide', value: 72 },
] as const

const MIN_MARGIN_PT = PAGE_NUMBER_MARGIN_MIN
const MAX_MARGIN_PT = PAGE_NUMBER_MARGIN_MAX

// Letter dimensions in points, used to keep preview typography and margins proportional.
const LETTER_WIDTH_PT = 612
const LETTER_HEIGHT_PT = 792

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]
const LONG_MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

function formatDateToken(dateFormat: string, now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  switch (dateFormat) {
    case 'MM/DD/YYYY':
      return `${m}/${d}/${y}`
    case 'DD/MM/YYYY':
      return `${d}/${m}/${y}`
    case 'MMM DD, YYYY':
      return `${SHORT_MONTHS[now.getMonth()]} ${d}, ${y}`
    case 'MMMM DD, YYYY':
      return `${LONG_MONTHS[now.getMonth()]} ${d}, ${y}`
    case 'YYYY-MM-DD':
    default:
      return `${y}-${m}-${d}`
  }
}

function filenameStem(name?: string | null): string {
  if (!name) return 'document'
  const base = name.split(/[/\\]/).pop() ?? name
  const dot = base.lastIndexOf('.')
  const stem = (dot > 0 ? base.slice(0, dot) : base)
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
  return stem || 'document'
}

const TOKEN_REGEX = /\{(?:n(?::0(?:10|[1-9])d)?|total|bates|date|filename|file_n)\}/g
const PAGE_SEQUENCE_TOKEN_REGEX = /\{(?:n(?::0(?:10|[1-9])d)?|total|bates)\}/

function hasPageSequenceToken(slots: Partial<SlotMap>): boolean {
  return Object.values(slots).some(
    (template) => typeof template === 'string' && PAGE_SEQUENCE_TOKEN_REGEX.test(template),
  )
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

interface PageCountWaiter {
  signal?: AbortSignal
  onAbort?: () => void
  resolve: (count: number | null) => void
  reject: (reason: unknown) => void
}

interface PageCountPoolTask {
  file: File
  controller: AbortController
  waiters: Set<PageCountWaiter>
  settled: boolean
}

function createBoundedPageCountPool(
  cache: Map<File, number | null>,
  concurrency: number,
) {
  const inFlight = new Map<File, PageCountPoolTask>()
  const queue: PageCountPoolTask[] = []
  let activeCount = 0

  const cancelTask = (task: PageCountPoolTask) => {
    if (task.settled) return
    task.settled = true
    if (inFlight.get(task.file) === task) {
      inFlight.delete(task.file)
    }
    const queueIndex = queue.indexOf(task)
    if (queueIndex !== -1) {
      queue.splice(queueIndex, 1)
    }
    task.controller.abort()
  }

  const pump = () => {
    while (activeCount < concurrency && queue.length > 0) {
      const task = queue.shift()!
      if (task.settled || task.waiters.size === 0) continue
      activeCount += 1
      void pdfPageCount(task.file, task.controller.signal)
        .catch(() => null)
        .then((count) => {
          const aborted = task.settled || task.controller.signal.aborted
          if (!aborted) {
            task.settled = true
            if (inFlight.get(task.file) === task) {
              inFlight.delete(task.file)
            }
            cache.set(task.file, count)
            for (const waiter of task.waiters) {
              if (waiter.signal && waiter.onAbort) {
                waiter.signal.removeEventListener('abort', waiter.onAbort)
              }
              waiter.resolve(count)
            }
            task.waiters.clear()
          }
        })
        .finally(() => {
          activeCount -= 1
          pump()
        })
    }
  }

  return (file: File, signal?: AbortSignal): Promise<number | null> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    if (cache.has(file)) {
      return Promise.resolve(cache.get(file) ?? null)
    }

    let task = inFlight.get(file)
    if (!task) {
      task = {
        file,
        controller: new AbortController(),
        waiters: new Set(),
        settled: false,
      }
      inFlight.set(file, task)
      queue.push(task)
    }

    const boundTask = task
    const resultPromise = new Promise<number | null>((resolve, reject) => {
      const waiter: PageCountWaiter = { signal, resolve, reject }
      if (signal) {
        const onAbort = () => {
          if (!boundTask.waiters.delete(waiter)) return
          reject(createAbortError())
          if (boundTask.waiters.size === 0 && !boundTask.settled) {
            cancelTask(boundTask)
          }
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      boundTask.waiters.add(waiter)
    })

    pump()
    return resultPromise
  }
}

function formatStampTokens(
  template: string,
  params: {
    current: number
    total: number
    batesPrefix: string
    batesSuffix: string
    batesDigits: number
    dateStr: string
    filename: string
    fileN: number
  },
): string {
  const batesValue = `${params.batesPrefix}${String(params.current).padStart(
    params.batesDigits,
    '0',
  )}${params.batesSuffix}`
  return template.replace(TOKEN_REGEX, (token) => {
    if (token === '{n}') return String(params.current)
    if (token === '{total}') return String(params.total)
    if (token === '{bates}') return batesValue
    if (token === '{date}') return params.dateStr
    if (token === '{filename}') return params.filename
    if (token === '{file_n}') return String(params.fileN)
    const width = parseInt(token.slice(4, -2), 10)
    return String(params.current).padStart(width, '0')
  })
}

function resolvePageNumberPosition(
  position: PageNumberPosition,
  pageNumber: number,
  pageMode: PageNumberMode,
): PageNumberPosition {
  if (pageMode === 'facing' && pageNumber % 2 === 0) {
    if (position.endsWith('-left')) {
      return `${position.slice(0, -5)}-right` as PageNumberPosition
    }
    if (position.endsWith('-right')) {
      return `${position.slice(0, -6)}-left` as PageNumberPosition
    }
  }
  return position
}

function countNumberedPages(spec: string, pageCount: number, skipFirst: number): number {
  const trimmed = spec.trim() || 'all'
  const parsed = parsePageSpec(trimmed, pageCount, { allowOpenStart: true })
  if (!parsed.valid) return 0
  return new Set(parsed.pages.filter((page) => page > skipFirst)).size
}

function buildPageNumberFields(
  options: PageNumberOptions,
  startNumber: number,
  fileN: number,
  totalNumber?: number,
): Record<string, string | number> {
  return {
    position: options.position,
    slots: JSON.stringify(options.slots),
    page_mode: options.page_mode,
    pages: options.pages,
    skip_first: options.skip_first,
    start_number: startNumber,
    format_template: options.format_template,
    bates_prefix: options.bates_prefix,
    bates_suffix: options.bates_suffix,
    bates_digits: options.bates_digits,
    date_format: options.date_format,
    font_name: options.font_name,
    font_size: options.font_size,
    color: options.color,
    margin: options.margin,
    file_n: fileN,
    ...(totalNumber !== undefined ? { total_number: totalNumber } : {}),
  }
}

const addPageNumbersSubmitter = async (args: AddPageNumbersArgs): Promise<Response> =>
  submitJob(
    '/api/v1/add-page-numbers',
    buildSingleFileFormData(
      args.file,
      buildPageNumberFields(args, args.start_number, args.file_n),
    ),
  )

export default function AddPageNumbersPage() {
  const [file, setFile] = useState<File | null>(null)
  const [batchModeActive, setBatchModeActive] = useState(false)
  const [continuousBates, setContinuousBates] = useState(true)
  const [batesDisclosureOpen, setBatesDisclosureOpen] = useState(false)
  const [batchSkippedFiles, setBatchSkippedFiles] = useState<string[]>([])
  const [pageMode, setPageMode] = useState<PageNumberMode>('single')
  const [activeZones, setActiveZones] = useState<PageNumberPosition[]>([DEFAULT_ZONE])
  const [focusedZone, setFocusedZone] = useState<PageNumberPosition>(DEFAULT_ZONE)
  const [slots, setSlots] = useState<SlotMap>({ ...EMPTY_SLOTS })
  const [batesPrefix, setBatesPrefix] = useState('')
  const [batesSuffix, setBatesSuffix] = useState('')
  const [batesDigits, setBatesDigits] = useState(DEFAULT_BATES_DIGITS)
  const [dateFormat, setDateFormat] = useState(DEFAULT_DATE_FORMAT)
  const [skipFirst, setSkipFirst] = useState(0)
  const [lastNonZeroSkip, setLastNonZeroSkip] = useState(1)
  const [pages, setPages] = useState('all')
  const [startNumber, setStartNumber] = useState(1)
  const [fileStartNumber, setFileStartNumber] = useState(1)
  const [margin, setMargin] = useState(36)
  const [marginInput, setMarginInput] = useState('36')
  const [fontName, setFontName] = useState('Helvetica')
  const [fontSize, setFontSize] = useState(10)
  const [color, setColor] = useState('gray')
  const [viewedPage, setViewedPage] = useState(1)
  const [formError, setFormError] = useState<string | null>(null)
  const [isZoomOpen, setIsZoomOpen] = useState(false)
  const zoneInputRef = useRef<HTMLInputElement | null>(null)
  const pageCountCacheRef = useRef<Map<File, number | null>>(new Map())
  const pageCountPoolRef = useRef<((file: File, signal?: AbortSignal) => Promise<number | null>) | null>(
    null,
  )

  const fileUrl = useObjectUrl(file)
  // Page count is advisory: the server validates the real selection.
  const { pageCount: numPages, isEncrypted } = usePdfPageCount(fileUrl, file)

  useEffect(() => {
    setViewedPage(1)
  }, [file])

  const populatedSlots = useMemo(() => {
    const map: Partial<SlotMap> = {}
    for (const zone of ZONE_ORDER) {
      if (activeZones.includes(zone) && slots[zone].trim().length > 0) {
        map[zone] = slots[zone]
      }
    }
    return map
  }, [activeZones, slots])

  const populatedZoneKeys = useMemo(
    () => ZONE_ORDER.filter((zone) => Boolean(populatedSlots[zone])),
    [populatedSlots],
  )

  const hasBatesToken = useMemo(
    () => activeZones.some((zone) => slots[zone].includes('{bates}')),
    [activeZones, slots],
  )

  const hasDateToken = useMemo(
    () => activeZones.some((zone) => slots[zone].includes('{date}')),
    [activeZones, slots],
  )

  const showBatesSection = hasBatesToken || batesDisclosureOpen

  const slotError = useMemo(() => {
    if (populatedZoneKeys.length === 0) {
      return 'At least one active header or footer zone must contain text.'
    }
    for (const zone of activeZones) {
      if (slots[zone].length > MAX_SLOT_TEMPLATE_LEN) {
        return `${POSITION_LABELS[zone]} template must be ${MAX_SLOT_TEMPLATE_LEN} characters or fewer.`
      }
    }
    return null
  }, [activeZones, populatedZoneKeys.length, slots])

  const marginTrimmed = marginInput.trim()
  const parsedMargin = marginTrimmed === '' ? Number.NaN : Number(marginTrimmed)
  const marginError =
    !Number.isFinite(parsedMargin) || parsedMargin < MIN_MARGIN_PT || parsedMargin > MAX_MARGIN_PT
      ? `Margin must be between ${MIN_MARGIN_PT} and ${MAX_MARGIN_PT} pt.`
      : null
  const previewMargin = marginError
    ? Math.min(MAX_MARGIN_PT, Math.max(MIN_MARGIN_PT, margin))
    : parsedMargin

  const pagesTrimmed = pages.trim()
  const parsedPages = useMemo(
    // Page numbers share the watermark parser, which accepts an open start (-3).
    () => parsePageSpec(pagesTrimmed, numPages ?? undefined, { allowOpenStart: true }),
    [pagesTrimmed, numPages],
  )
  const pagesValid = numPages === null ? true : parsedPages.valid

  const effectiveSelectedPages = useMemo(() => {
    if (numPages === null || !parsedPages.valid) return []
    const unique = new Set(parsedPages.pages.filter((p) => p > skipFirst))
    return [...unique].sort((a, b) => a - b)
  }, [numPages, parsedPages, skipFirst])

  const allSkipped = numPages !== null && parsedPages.valid && effectiveSelectedPages.length === 0

  const numberedCount =
    effectiveSelectedPages.length > 0
      ? effectiveSelectedPages.length
      : numPages !== null
        ? Math.max(1, numPages - skipFirst)
        : 1

  const safeStartNumber =
    Number.isFinite(startNumber) && startNumber >= PAGE_NUMBER_START_MIN
      ? Math.min(PAGE_NUMBER_START_MAX, Math.floor(startNumber))
      : PAGE_NUMBER_START_MIN
  const safeFileStartNumber =
    Number.isFinite(fileStartNumber) && fileStartNumber >= 1
      ? Math.min(PAGE_NUMBER_START_MAX, Math.floor(fileStartNumber))
      : PAGE_NUMBER_START_MIN
  const safeBatesDigits = Math.min(
    MAX_BATES_DIGITS,
    Math.max(
      MIN_BATES_DIGITS,
      Number.isFinite(batesDigits) ? Math.floor(batesDigits) : DEFAULT_BATES_DIGITS,
    ),
  )
  const effectiveTotal = safeStartNumber + numberedCount - 1

  const numberedIndexByPage = useMemo(() => {
    const map = new Map<number, number>()
    effectiveSelectedPages.forEach((pageNum, seqIdx) => {
      map.set(pageNum, safeStartNumber + seqIdx)
    })
    return map
  }, [effectiveSelectedPages, safeStartNumber])

  const totalPreviewPages = Math.max(1, numPages ?? 1)
  const currentPreviewPage = Math.min(Math.max(1, viewedPage), totalPreviewPages)
  const isCurrentPageEven = currentPreviewPage % 2 === 0
  const currentPageParity = isCurrentPageEven ? 'Even' : 'Odd'

  const isCurrentPageNumbered = allSkipped
    ? false
    : numPages !== null && parsedPages.valid
      ? numberedIndexByPage.has(currentPreviewPage)
      : currentPreviewPage > skipFirst

  const currentStampedNumber = numberedIndexByPage.get(currentPreviewPage) ?? safeStartNumber
  const previewDateStr = useMemo(() => formatDateToken(dateFormat), [dateFormat])
  const previewFilenameStem = useMemo(() => filenameStem(file?.name), [file?.name])
  const currentPreviewFileN = safeFileStartNumber

  const batesLiveExample = `${batesPrefix}${String(safeStartNumber).padStart(
    safeBatesDigits,
    '0',
  )}${batesSuffix}`

  const renderedPreviewOverlays = useMemo(() => {
    return populatedZoneKeys.map((zone) => {
      const effectivePos = resolvePageNumberPosition(zone, currentPreviewPage, pageMode)
      const text = formatStampTokens(populatedSlots[zone] ?? '', {
        current: currentStampedNumber,
        total: effectiveTotal,
        batesPrefix,
        batesSuffix,
        batesDigits: safeBatesDigits,
        dateStr: previewDateStr,
        filename: previewFilenameStem,
        fileN: currentPreviewFileN,
      })
      return { zone, effectivePos, text }
    })
  }, [
    populatedZoneKeys,
    populatedSlots,
    currentPreviewPage,
    pageMode,
    currentStampedNumber,
    effectiveTotal,
    batesPrefix,
    batesSuffix,
    safeBatesDigits,
    previewDateStr,
    previewFilenameStem,
    currentPreviewFileN,
  ])

  const effectiveFocusedPosition = resolvePageNumberPosition(
    focusedZone,
    currentPreviewPage,
    pageMode,
  )
  const mirroredFocusedPosition = resolvePageNumberPosition(focusedZone, 2, 'facing')
  const isFocusedMirrored = mirroredFocusedPosition !== focusedZone
  const anyMirroredOnCurrentPage =
    pageMode === 'facing' &&
    isCurrentPageEven &&
    populatedZoneKeys.some(
      (z) => resolvePageNumberPosition(z, currentPreviewPage, pageMode) !== z,
    )

  const selectedFont = FONT_OPTIONS.find((f) => f.value === fontName) ?? FONT_OPTIONS[0]
  const selectedColor = COLOR_OPTIONS.find((c) => c.value === color) ?? COLOR_OPTIONS[0]

  const job = useFileJob<AddPageNumbersArgs>(addPageNumbersSubmitter)

  const getPageNumberOptions = (): PageNumberOptions => {
    const primaryZone = populatedZoneKeys.includes(focusedZone)
      ? focusedZone
      : (populatedZoneKeys[0] ?? DEFAULT_ZONE)
    const primaryTemplate = (populatedSlots[primaryZone] ?? DEFAULT_TEMPLATE).slice(
      0,
      PAGE_NUMBER_FORMAT_MAX_LENGTH,
    )
    return {
      position: primaryZone,
      slots: populatedSlots,
      format_template: primaryTemplate,
      bates_prefix: batesPrefix,
      bates_suffix: batesSuffix,
      bates_digits: safeBatesDigits,
      date_format: dateFormat,
      page_mode: pageMode,
      pages: pagesTrimmed || 'all',
      skip_first: skipFirst,
      font_name: fontName,
      font_size: fontSize,
      color,
      margin: marginError ? margin : parsedMargin,
    }
  }

  const getFilePageCount = (target: File, signal?: AbortSignal): Promise<number | null> => {
    if (!pageCountPoolRef.current) {
      pageCountPoolRef.current = createBoundedPageCountPool(
        pageCountCacheRef.current,
        ENCRYPTION_PROBE_CONCURRENCY,
      )
    }
    return pageCountPoolRef.current(target, signal)
  }

  const buildBatchFormData = async (
    batchFile: File,
    context: BatchFormContext,
  ): Promise<FormData> => {
    const options = getPageNumberOptions()
    const fileN = safeFileStartNumber + context.index
    if (!continuousBates || !hasPageSequenceToken(options.slots)) {
      setBatchSkippedFiles((prev) => (prev.length === 0 ? prev : []))
      return buildSingleFileFormData(
        batchFile,
        buildPageNumberFields(options, safeStartNumber, fileN),
      )
    }

    const counts = await Promise.all(
      context.files.map((item) => getFilePageCount(item, context.signal)),
    )
    if (context.signal?.aborted) {
      throw createAbortError()
    }
    const skippedNames = context.files
      .filter((_item, idx) => counts[idx] === null)
      .map((item) => item.name)
    setBatchSkippedFiles((prev) =>
      prev.length === skippedNames.length && prev.every((name, idx) => name === skippedNames[idx])
        ? prev
        : skippedNames,
    )
    if (counts[context.index] === null) {
      throw new BatchItemError(
        `Could not read the page count for "${batchFile.name}" needed for continuous numbering. Unlock or repair it first.`,
        null,
      )
    }
    const normalizedPages = options.pages
    const numberedCounts = counts.map((count) =>
      count === null ? 0 : countNumberedPages(normalizedPages, count, skipFirst),
    )
    const start =
      safeStartNumber +
      numberedCounts.slice(0, context.index).reduce((sum, value) => sum + value, 0)
    const grandEnd =
      safeStartNumber + numberedCounts.reduce((sum, value) => sum + value, 0) - 1
    const total = grandEnd >= start ? grandEnd : undefined
    if (start > PAGE_NUMBER_START_MAX || (total !== undefined && total > PAGE_NUMBER_START_MAX)) {
      throw new BatchItemError(
        `Continuous numbering would exceed the maximum of ${PAGE_NUMBER_START_MAX.toLocaleString()}. Reduce the batch size or starting number.`,
        null,
      )
    }
    return buildSingleFileFormData(
      batchFile,
      buildPageNumberFields(options, start, fileN, total),
    )
  }

  const handleToggleZone = (zone: PageNumberPosition) => {
    setFormError(null)
    if (activeZones.includes(zone)) {
      if (activeZones.length > 1) {
        const next = activeZones.filter((z) => z !== zone)
        setActiveZones(next)
        if (focusedZone === zone) {
          setFocusedZone(next[0])
        }
      } else {
        setFocusedZone(zone)
      }
    } else {
      const next = ZONE_ORDER.filter((z) => activeZones.includes(z) || z === zone)
      setActiveZones(next)
      setFocusedZone(zone)
      queueMicrotask(() => zoneInputRef.current?.focus())
    }
  }

  const handleQuickPosition = (zone: PageNumberPosition) => {
    setFormError(null)
    if (activeZones.includes(zone)) {
      setFocusedZone(zone)
      return
    }
    const carriedTemplate =
      slots[zone].trim().length > 0
        ? slots[zone]
        : slots[focusedZone].trim() ||
          (populatedZoneKeys[0] ? populatedSlots[populatedZoneKeys[0]] : undefined) ||
          DEFAULT_TEMPLATE
    // Single-zone presets swap the visible placement; multi-zone layouts keep every active
    // zone and add/focus the requested one instead of silently discarding the others.
    setActiveZones(
      activeZones.length === 1
        ? [zone]
        : ZONE_ORDER.filter((candidate) => activeZones.includes(candidate) || candidate === zone),
    )
    setFocusedZone(zone)
    setSlots((prev) => ({ ...prev, [zone]: carriedTemplate }))
  }

  const mobileSlotSummary =
    populatedZoneKeys.length === 1
      ? POSITION_LABELS[populatedZoneKeys[0]]
      : populatedZoneKeys.length > 1
        ? `${populatedZoneKeys.length} active zones`
        : 'No active zone'

  const handleZoneTextChange = (value: string) => {
    setSlots((prev) => ({ ...prev, [focusedZone]: value }))
  }

  const handleInsertToken = (token: string) => {
    const input = zoneInputRef.current
    const currentVal = slots[focusedZone] ?? ''
    let nextVal: string
    if (
      input &&
      typeof input.selectionStart === 'number' &&
      typeof input.selectionEnd === 'number'
    ) {
      const start = input.selectionStart
      const end = input.selectionEnd
      nextVal = `${currentVal.slice(0, start)}${token}${currentVal.slice(end)}`
    } else {
      nextVal = `${currentVal}${token}`
    }
    if (nextVal.length <= MAX_SLOT_TEMPLATE_LEN) {
      setSlots((prev) => ({ ...prev, [focusedZone]: nextVal }))
    }
    queueMicrotask(() => zoneInputRef.current?.focus())
  }

  const handleToggleSkipCover = () => {
    if (skipFirst > 0) {
      setLastNonZeroSkip(skipFirst)
      setSkipFirst(0)
    } else {
      setSkipFirst(lastNonZeroSkip > 0 ? lastNonZeroSkip : 1)
    }
  }

  const handleSkipFirstChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    const next = Number.isNaN(parsed) ? 0 : Math.max(0, parsed)
    setSkipFirst(next)
    if (next > 0) setLastNonZeroSkip(next)
  }

  const handleStartNumberChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    setStartNumber(
      Number.isNaN(parsed)
        ? PAGE_NUMBER_START_MIN
        : Math.max(PAGE_NUMBER_START_MIN, Math.min(PAGE_NUMBER_START_MAX, parsed)),
    )
  }

  const handleFileStartNumberChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    setFileStartNumber(
      Number.isNaN(parsed)
        ? PAGE_NUMBER_START_MIN
        : Math.max(PAGE_NUMBER_START_MIN, Math.min(PAGE_NUMBER_START_MAX, parsed)),
    )
  }

  const handleBatesDigitsChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    setBatesDigits(
      Number.isNaN(parsed)
        ? DEFAULT_BATES_DIGITS
        : Math.max(MIN_BATES_DIGITS, Math.min(MAX_BATES_DIGITS, parsed)),
    )
  }

  const handleMarginPresetChange = (value: string) => {
    const next = Number(value)
    setMargin(next)
    setMarginInput(String(next))
  }

  const handleMarginInputChange = (raw: string) => {
    setMarginInput(raw)
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed >= MIN_MARGIN_PT && parsed <= MAX_MARGIN_PT) {
      setMargin(parsed)
    }
  }

  const handleSubmit = async () => {
    setFormError(null)
    if (!file) return
    if (!pagesTrimmed) {
      setFormError('Please enter pages to number (e.g. all or 2-5).')
      return
    }
    if (numPages !== null && !pagesValid) {
      setFormError(parsedPages.error ?? 'Pages range is invalid or out of range for this file.')
      return
    }
    if (allSkipped) {
      setFormError('All selected pages are skipped. Reduce "Skip first" or adjust the page range.')
      return
    }
    if (slotError) {
      setFormError(slotError)
      return
    }
    if (marginError) {
      setFormError(marginError)
      return
    }
    await job.submit({
      file,
      ...getPageNumberOptions(),
      start_number: safeStartNumber,
      file_n: safeFileStartNumber,
    })
  }

  const handleBatchModeChange = useCallback((active: boolean) => {
    setBatchModeActive(active)
    if (!active) {
      setBatchSkippedFiles((prev) => (prev.length === 0 ? prev : []))
    }
  }, [])

  const handleBatchFilesChange = useCallback(() => {
    setBatchSkippedFiles((prev) => (prev.length === 0 ? prev : []))
  }, [])

  const handleReset = () => {
    setFile(null)
    setBatchModeActive(false)
    setContinuousBates(true)
    setBatesDisclosureOpen(false)
    setBatchSkippedFiles([])
    setPageMode('single')
    setActiveZones([DEFAULT_ZONE])
    setFocusedZone(DEFAULT_ZONE)
    setSlots({ ...EMPTY_SLOTS })
    setBatesPrefix('')
    setBatesSuffix('')
    setBatesDigits(DEFAULT_BATES_DIGITS)
    setDateFormat(DEFAULT_DATE_FORMAT)
    setSkipFirst(0)
    setLastNonZeroSkip(1)
    setPages('all')
    setStartNumber(1)
    setFileStartNumber(1)
    setMargin(36)
    setMarginInput('36')
    setFontName('Helvetica')
    setFontSize(10)
    setColor('gray')
    setViewedPage(1)
    setFormError(null)
    setIsZoomOpen(false)
    pageCountCacheRef.current.clear()
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    setViewedPage(1)
    setFormError(null)
    setIsZoomOpen(false)
    job.reset()
  }

  const buildOverlayStyle = (effectivePosition: PageNumberPosition) =>
    ({
      top: effectivePosition.startsWith('top')
        ? `${((previewMargin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%`
        : 'auto',
      bottom: effectivePosition.startsWith('bottom')
        ? `${((previewMargin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%`
        : 'auto',
      left: effectivePosition.endsWith('left')
        ? `${((previewMargin / LETTER_WIDTH_PT) * 100).toFixed(2)}%`
        : effectivePosition.endsWith('center')
          ? '50%'
          : 'auto',
      right: effectivePosition.endsWith('right')
        ? `${((previewMargin / LETTER_WIDTH_PT) * 100).toFixed(2)}%`
        : 'auto',
      transform: effectivePosition.endsWith('center') ? 'translateX(-50%)' : 'none',
      color: selectedColor.hex,
      fontFamily: selectedFont.cssFamily,
      fontWeight: selectedFont.cssWeight,
      fontSize: `clamp(8px, ${((fontSize / LETTER_WIDTH_PT) * 100).toFixed(3)}cqw, 64px)`,
      maxWidth: `${Math.max(5, ((LETTER_WIDTH_PT - 2 * previewMargin) / LETTER_WIDTH_PT) * 100).toFixed(2)}%`,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      lineHeight: 1,
    }) as const

  const skipSummary =
    skipFirst === 1 ? 'Cover skipped' : skipFirst > 1 ? `First ${skipFirst} skipped` : null

  const fileMetaParts = [
    numPages !== null ? formatPages(numPages) : null,
    `${activeZones.length} active ${activeZones.length === 1 ? 'zone' : 'zones'}`,
    pageMode === 'facing' ? 'Facing pages' : null,
    skipSummary,
  ].filter(Boolean)

  const stepperBadgeText = !isCurrentPageNumbered
    ? `${currentPageParity} · Skipped`
    : pageMode === 'facing'
      ? `${currentPageParity} · ${anyMirroredOnCurrentPage ? 'Mirrored' : 'Primary'}`
      : currentPageParity

  const skipPrefix =
    skipFirst === 1
      ? 'Page 1 (cover) is skipped. '
      : skipFirst > 1
        ? `First ${skipFirst} pages are skipped. `
        : ''

  const previewCaption = allSkipped
    ? `All selected pages are skipped (skip first ${skipFirst} on ${numPages !== null ? formatPages(numPages) : 'this file'}).`
    : !isCurrentPageNumbered
      ? currentPreviewPage <= skipFirst
        ? `${currentPreviewPage === 1 && skipFirst === 1 ? 'Page 1 (cover)' : `Page ${currentPreviewPage}`} is skipped. No stamp will be applied.`
        : `Page ${currentPreviewPage} is outside the selected page range. No stamp will be applied.`
      : `${skipPrefix}Live preview of ${pluralize(renderedPreviewOverlays.length, 'active zone')} on ${currentPageParity.toLowerCase()} page ${currentPreviewPage}${
          pagesTrimmed.toLowerCase() !== 'all' && numPages !== null
            ? ` (${pluralize(numberedCount, 'page')} numbered)`
            : ''
        }.`

  const renderPageStepper = () => (
    <div
      className="flex items-center justify-center gap-2.5"
      role="group"
      aria-label="Preview page navigation"
    >
      <button
        type="button"
        aria-label="Previous page"
        disabled={currentPreviewPage <= 1}
        onClick={() => setViewedPage((prev) => Math.max(1, prev - 1))}
        className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-1.5">
        <span className="text-xs font-mono font-medium text-foreground whitespace-nowrap">
          Page {currentPreviewPage} of {totalPreviewPages}
        </span>
        <span
          className={`rounded border px-1.5 py-0.5 text-[11px] font-mono whitespace-nowrap ${
            !isCurrentPageNumbered
              ? 'border-border bg-surface-2 text-muted'
              : anyMirroredOnCurrentPage
                ? 'border-accent-border bg-accent-subtle text-accent-text'
                : 'border-border bg-background text-muted'
          }`}
        >
          {stepperBadgeText}
        </span>
      </div>
      <button
        type="button"
        aria-label="Next page"
        disabled={currentPreviewPage >= totalPreviewPages}
        onClick={() => setViewedPage((prev) => Math.min(totalPreviewPages, prev + 1))}
        className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )

  const slotsDirty =
    activeZones.length !== 1 ||
    activeZones[0] !== DEFAULT_ZONE ||
    slots[DEFAULT_ZONE] !== DEFAULT_TEMPLATE ||
    ZONE_ORDER.some((z) => z !== DEFAULT_ZONE && slots[z] !== '')

  const marginDirty = marginError ? marginInput !== '36' : parsedMargin !== 36
  const hasUnsavedChanges =
    (Boolean(file) || batchModeActive) &&
    !job.isDone &&
    (pageMode !== 'single' ||
      slotsDirty ||
      batesPrefix !== '' ||
      batesSuffix !== '' ||
      batesDigits !== DEFAULT_BATES_DIGITS ||
      dateFormat !== DEFAULT_DATE_FORMAT ||
      skipFirst !== 0 ||
      pagesTrimmed.toLowerCase() !== 'all' ||
      startNumber !== 1 ||
      fileStartNumber !== 1 ||
      continuousBates !== true ||
      marginDirty ||
      fontName !== 'Helvetica' ||
      fontSize !== 10 ||
      color !== 'gray')

  return (
    <>
      <ToolShell
        icon={<Hash className="h-5 w-5" />}
        title="Add Page Numbers"
        subtitle="Stamp headers, footers, page numbers, and Bates numbers onto your PDF in one pass."
        file={file}
        onFileAccepted={(next) => {
          setFormError(null)
          setFile(next)
        }}
        supportsBatch
        batch={{
          endpoint: '/api/v1/add-page-numbers',
          buildFormData: buildBatchFormData,
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'numbered',
        }}
        onBatchModeChange={handleBatchModeChange}
        onBatchEscalate={handleBatchEscalate}
        onBatchFilesChange={handleBatchFilesChange}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={isEncrypted ? 'Password-protected' : fileMetaParts.join(' · ')}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel={hasBatesToken ? 'Apply Bates Numbers' : 'Add Page Numbers'}
        submitDisabled={
          isEncrypted ||
          !pagesValid ||
          allSkipped ||
          Boolean(slotError) ||
          Boolean(marginError)
        }
        submitHint={isEncrypted ? 'Unlock this PDF first before adding page numbers.' : undefined}
        dropzoneHint="Drop one PDF or a batch packet to stamp up to 6 header/footer zones, dynamic tokens, and continuous zero-padded Bates sequences."
        busyMessage={hasBatesToken ? 'Applying Bates numbers...' : 'Adding page numbers...'}
        doneTitle={hasBatesToken ? 'Bates Numbers Added!' : 'Page Numbers Added!'}
        doneBody={
          hasBatesToken
            ? 'Your Bates-numbered PDF is ready. Click below to download.'
            : 'Your numbered PDF is ready. Click below to download.'
        }
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('numbered', file?.name)}
        enableResultCompare
        mobileLayout="canvas-first"
        mobileSettingsLabel="Numbering settings"
        mobileQuickBar={
          <MobileQuickBar
            testId="add-page-numbers-mobile-quick-bar"
            groupLabel="Quick placement presets"
            summary={mobileSlotSummary}
            summaryTestId="add-page-numbers-mobile-summary"
          >
            {(
              [
                { zone: 'bottom-left', label: 'Footer Left' },
                { zone: 'bottom-center', label: 'Footer Center' },
                { zone: 'bottom-right', label: 'Footer Right' },
                { zone: 'top-right', label: 'Header Right' },
              ] as const
            ).map(({ zone, label }) => (
              <MobileQuickPill
                key={zone}
                pressed={activeZones.includes(zone)}
                onClick={() => handleQuickPosition(zone)}
              >
                {label}
              </MobileQuickPill>
            ))}
          </MobileQuickBar>
        }
        errorTitle="Numbering Failed"

        settings={
          <div className="flex flex-col gap-3.5 min-w-0">
            <div className="flex items-center justify-between border-b border-border pb-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Numbering Settings
              </span>
            </div>

            {/* Continuous Numbering Batch Toggle (visible in batch mode) */}
            {batchModeActive && (
              <div className="flex flex-col gap-2 rounded-xl border border-accent-border bg-accent-subtle/40 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      id="continuous-bates-toggle"
                      type="button"
                      role="switch"
                      aria-checked={continuousBates}
                      onClick={() =>
                        setContinuousBates((prev) => {
                          if (prev) setBatchSkippedFiles([])
                          return !prev
                        })
                      }
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        continuousBates ? 'bg-accent' : 'bg-border'
                      }`}
                    >
                      <span className="sr-only">Continuous numbering across batch</span>
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-200 ${
                          continuousBates ? 'translate-x-4' : 'translate-x-0'
                        }`}
                      />
                    </button>
                    <label
                      htmlFor="continuous-bates-toggle"
                      className="text-xs font-medium text-foreground cursor-pointer select-none truncate"
                    >
                      Continuous numbering across batch
                    </label>
                  </div>
                </div>
                {continuousBates && (
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/60">
                    <span className="text-[11px] text-muted">
                      Numbering carries across files in queue order.
                    </span>
                    <FormField
                      label="File # start"
                      layout="inline"
                      className="flex items-center gap-1.5 shrink-0"
                      labelClassName="text-[11px] text-muted whitespace-nowrap"
                    >
                      {(fieldProps) => (
                        <input
                          {...fieldProps}
                          type="number"
                          min={1}
                          max={1000000}
                          value={fileStartNumber}
                          onChange={(e) => handleFileStartNumberChange(e.target.value)}
                          className="w-16 h-7 rounded-md border border-input-border bg-surface px-1.5 text-xs font-mono text-center text-foreground focus:outline-none focus:border-accent transition-colors"
                        />
                      )}
                    </FormField>
                  </div>
                )}
              </div>
            )}

            {batchModeActive && batchSkippedFiles.length > 0 && (
              <AlertBanner tone="warning" onDismiss={() => setBatchSkippedFiles([])}>
                {batchSkippedFiles.length === 1
                  ? `Excluded unreadable file "${batchSkippedFiles[0]}" from continuous sequence offsets.`
                  : `Excluded ${batchSkippedFiles.length} unreadable files (${batchSkippedFiles.join(', ')}) from continuous sequence offsets.`}
              </AlertBanner>
            )}

            {/* Page mode */}
            <SegmentedControl
              label="Page mode"
              value={pageMode}
              onChange={setPageMode}
              options={PAGE_MODE_OPTIONS}
              className="flex flex-col gap-1.5"
              labelClassName="text-xs font-medium text-foreground"
              groupClassName="grid grid-cols-2 gap-1 p-1 rounded-lg bg-background border border-border"
              optionClassName={(active) =>
                `py-1.5 px-2.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  active
                    ? 'bg-surface text-foreground border border-accent shadow-sm'
                    : 'text-muted hover:text-foreground border border-transparent'
                }`
              }
            />

            {/* Interactive 2x3 Placement Zones Mini-Grid */}
            <div className="flex flex-col gap-1.5 min-w-0">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">
                  Placement zones (click to toggle)
                </span>
                <span className="text-[11px] font-mono text-muted">Header &amp; Footer</span>
              </div>
              <div
                role="group"
                aria-label="Page number position grid"
                className="rounded-xl bg-background border border-border p-2 space-y-1.5"
              >
                <div className="grid grid-cols-3 gap-1.5">
                  {POSITION_GRID_TOP.map((opt) => {
                    const active = activeZones.includes(opt.value)
                    const focused = focusedZone === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-label={opt.label}
                        aria-pressed={active}
                        title={opt.label}
                        onClick={() => handleToggleZone(opt.value)}
                        className={`py-2 px-1 rounded-lg text-[11px] font-mono transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          active
                            ? focused
                              ? 'border-2 border-accent bg-accent-subtle text-accent-text font-semibold'
                              : 'border-2 border-accent/70 bg-surface text-foreground font-medium'
                            : 'border border-border bg-surface/60 text-muted hover:text-foreground hover:border-input-border'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
                <div
                  aria-hidden="true"
                  className="h-5 rounded border border-dashed border-border/80 flex items-center justify-center"
                >
                  <span className="text-[10px] font-mono text-muted">Document Content Area</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {POSITION_GRID_BOTTOM.map((opt) => {
                    const active = activeZones.includes(opt.value)
                    const focused = focusedZone === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-label={opt.label}
                        aria-pressed={active}
                        title={opt.label}
                        onClick={() => handleToggleZone(opt.value)}
                        className={`py-2 px-1 rounded-lg text-[11px] font-mono transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          active
                            ? focused
                              ? 'border-2 border-accent bg-accent-subtle text-accent-text font-semibold'
                              : 'border-2 border-accent/70 bg-surface text-foreground font-medium'
                            : 'border border-border bg-surface/60 text-muted hover:text-foreground hover:border-input-border'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
              {pageMode === 'facing' && (
                <p className="text-[11px] font-mono text-muted">
                  Odd: {POSITION_LABELS[focusedZone]} · Even:{' '}
                  {POSITION_LABELS[mirroredFocusedPosition]}
                  {isFocusedMirrored ? ' (mirrored)' : ''}
                </p>
              )}
            </div>

            {/* Active Zone Editor Tabs & Monospace Input + Token Chips */}
            <div className="rounded-xl border border-border bg-surface/60 p-2.5 space-y-2.5">
              <div
                className="flex flex-wrap items-center gap-1 border-b border-border pb-2"
                role="group"
                aria-label="Active zone editors"
              >
                {activeZones.map((zone) => {
                  const isSelected = zone === focusedZone
                  return (
                    <button
                      key={zone}
                      type="button"
                      aria-label={`Edit ${POSITION_LABELS[zone]} template`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        setFocusedZone(zone)
                        queueMicrotask(() => zoneInputRef.current?.focus())
                      }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-accent text-accent-foreground shadow-sm'
                          : 'text-muted hover:text-foreground hover:bg-surface-2'
                      }`}
                    >
                      {POSITION_LABELS[zone]}
                    </button>
                  )
                })}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="zone-template-input"
                    className="text-[11px] font-medium text-muted"
                  >
                    {POSITION_LABELS[focusedZone]} template
                  </label>
                  <span className="text-[10px] font-mono text-muted">
                    {slots[focusedZone].length}/{MAX_SLOT_TEMPLATE_LEN}
                  </span>
                </div>
                <input
                  id="zone-template-input"
                  ref={zoneInputRef}
                  type="text"
                  maxLength={MAX_SLOT_TEMPLATE_LEN}
                  value={slots[focusedZone]}
                  onChange={(e) => handleZoneTextChange(e.target.value)}
                  placeholder="Type text or click a token chip below…"
                  className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-background text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted mr-0.5">Insert:</span>
                {TOKEN_CHIPS.map((chip) => (
                  <button
                    key={chip.token}
                    type="button"
                    title={chip.title}
                    onClick={() => handleInsertToken(chip.token)}
                    className={`px-2 py-0.5 rounded-md border border-border bg-surface hover:border-accent-border hover:bg-surface-2 text-[11px] font-mono transition-colors cursor-pointer ${
                      'accent' in chip && chip.accent ? 'text-accent-text font-medium' : 'text-foreground'
                    }`}
                  >
                    {chip.token}
                  </button>
                ))}
              </div>

              {slotError && <p className="text-xs text-danger">{slotError}</p>}
            </div>

            {/* Token-driven Bates Sequence Card / Optional Disclosure */}
            {showBatesSection ? (
              <div className="rounded-xl border border-border bg-surface/60 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  {hasBatesToken ? (
                    <span className="text-xs font-medium text-foreground">Bates Sequence</span>
                  ) : (
                    <button
                      type="button"
                      aria-expanded={true}
                      onClick={() => setBatesDisclosureOpen(false)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-foreground hover:text-accent-text transition-colors cursor-pointer"
                    >
                      <ChevronDown className="h-3.5 w-3.5 rotate-180 transition-transform" aria-hidden="true" />
                      <span>Bates Sequence</span>
                    </button>
                  )}
                  <span
                    data-testid="bates-live-example"
                    className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-mono text-accent-text truncate max-w-[60%]"
                  >
                    {batesLiveExample}
                  </span>
                </div>
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_4.5rem] gap-2">
                  <FormField label="Prefix" labelClassName="text-[11px] text-muted">
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="text"
                        maxLength={MAX_BATES_AFFIX_LEN}
                        value={batesPrefix}
                        onChange={(e) => setBatesPrefix(e.target.value)}
                        placeholder="EXH-"
                        className="w-full h-8 px-2 rounded-lg border border-input-border bg-background text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                      />
                    )}
                  </FormField>
                  <FormField label="Suffix" labelClassName="text-[11px] text-muted">
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="text"
                        maxLength={MAX_BATES_AFFIX_LEN}
                        value={batesSuffix}
                        onChange={(e) => setBatesSuffix(e.target.value)}
                        placeholder="optional"
                        className="w-full h-8 px-2 rounded-lg border border-input-border bg-background text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                      />
                    )}
                  </FormField>
                  <FormField label="Digits" labelClassName="text-[11px] text-muted">
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="number"
                        min={MIN_BATES_DIGITS}
                        max={MAX_BATES_DIGITS}
                        value={batesDigits}
                        onChange={(e) => handleBatesDigitsChange(e.target.value)}
                        className="w-full h-8 px-2 rounded-lg border border-input-border bg-background text-xs font-mono text-foreground focus:outline-none focus:border-accent transition-colors"
                      />
                    )}
                  </FormField>
                </div>
              </div>
            ) : (
              <button
                type="button"
                aria-expanded={false}
                onClick={() => setBatesDisclosureOpen(true)}
                className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-surface/40 px-2.5 py-2 text-xs font-medium text-muted hover:text-foreground hover:border-input-border transition-colors cursor-pointer"
              >
                <span>Bates Sequence</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </button>
            )}

            {/* Skip Cover + Pages to Number + Start Numbering At + Conditional Date Format */}
            <div className="flex items-center justify-between gap-2 py-2 px-2.5 rounded-lg bg-background border border-border">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  id="skip-cover-toggle"
                  type="button"
                  role="switch"
                  aria-checked={skipFirst > 0}
                  onClick={handleToggleSkipCover}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    skipFirst > 0 ? 'bg-accent' : 'bg-border'
                  }`}
                >
                  <span className="sr-only">Skip cover page</span>
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-200 ${
                      skipFirst > 0 ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </button>
                <label
                  htmlFor="skip-cover-toggle"
                  className="text-xs font-medium text-foreground cursor-pointer select-none whitespace-nowrap"
                >
                  Skip cover
                </label>
              </div>
              <FormField
                label="Skip first"
                layout="inline"
                className="flex items-center gap-1.5 shrink-0"
                labelClassName="text-[11px] text-muted whitespace-nowrap"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={0}
                    max={numPages !== null ? Math.max(0, numPages) : 999}
                    value={skipFirst}
                    onChange={(e) => handleSkipFirstChange(e.target.value)}
                    className="w-12 h-8 rounded-md border border-input-border bg-surface px-1.5 text-xs text-center text-foreground focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <FormField
                label="Pages to number"
                labelClassName="text-xs font-medium text-foreground"
                invalid={numPages !== null && pagesTrimmed !== '' && !pagesValid}
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="text"
                    value={pages}
                    onChange={(e) => setPages(e.target.value)}
                    placeholder="all or 2-5, 8"
                    className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
              <FormField
                label="Start numbering at"
                labelClassName="text-xs font-medium text-foreground"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={PAGE_NUMBER_START_MIN}
                    max={PAGE_NUMBER_START_MAX}
                    value={startNumber}
                    onChange={(e) => handleStartNumberChange(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs font-mono text-foreground focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
            </div>

            {hasDateToken && (
              <FormField label="Date format" labelClassName="text-xs font-medium text-foreground">
                {(fieldProps) => (
                  <select
                    {...fieldProps}
                    value={dateFormat}
                    onChange={(e) => setDateFormat(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs font-mono text-foreground focus:outline-none focus:border-accent transition-colors"
                  >
                    {DATE_FORMAT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
            )}

            {numPages !== null && pagesTrimmed !== '' && !pagesValid && (
              <p className="text-xs text-danger leading-relaxed -mt-2">
                {parsedPages.error ??
                  `No valid pages selected. Check the range against this file's ${pluralize(numPages, 'page')}.`}
              </p>
            )}
            {allSkipped && (
              <p className="text-xs text-danger leading-relaxed -mt-2">
                Skip first ({skipFirst}) skips every selected page. Lower the skip count or expand
                the page range.
              </p>
            )}

            {/* Typography & Margins */}
            <div className="border-t border-border pt-3 flex flex-col gap-3">
              <span className="text-xs font-semibold text-foreground">Typography &amp; Margins</span>

              {/* Margin presets + custom numeric input */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted">Margin</span>
                  <FormField
                    label="Margin (pt)"
                    srOnlyLabel
                    layout="inline"
                    className="flex items-center gap-1"
                    invalid={Boolean(marginError)}
                  >
                    {(fieldProps) => (
                      <div className="flex items-center gap-1">
                        <input
                          {...fieldProps}
                          type="number"
                          min={MIN_MARGIN_PT}
                          max={MAX_MARGIN_PT}
                          step={1}
                          value={marginInput}
                          onChange={(e) => handleMarginInputChange(e.target.value)}
                          className="w-16 h-7 rounded-md border border-input-border bg-surface px-2 text-xs font-mono text-right text-foreground focus:outline-none focus:border-accent transition-colors"
                        />
                        <span className="text-[11px] font-mono text-muted">pt</span>
                      </div>
                    )}
                  </FormField>
                </div>

                <SegmentedControl
                  ariaLabel="Margin presets"
                  value={marginError ? '' : String(parsedMargin)}
                  onChange={handleMarginPresetChange}
                  options={MARGIN_PRESETS.map((preset) => ({
                    value: String(preset.value),
                    label: preset.label,
                  }))}
                  groupClassName="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_minmax(0,1fr)] gap-1 p-1 rounded-lg bg-background border border-border"
                  optionClassName={(active) =>
                    `py-1.5 px-2 text-[11px] font-medium rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                      active
                        ? 'bg-surface text-foreground border border-accent shadow-sm'
                        : 'text-muted hover:text-foreground border border-transparent'
                    }`
                  }
                />

                {marginError && <p className="text-xs text-danger">{marginError}</p>}
              </div>

              {/* Font & Text Color */}
              <div className="grid grid-cols-2 gap-3">
                <FormField label="Font" labelClassName="text-xs font-medium text-muted">
                  {(fieldProps) => (
                    <select
                      {...fieldProps}
                      value={fontName}
                      onChange={(e) => setFontName(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs text-foreground focus:outline-none focus:border-accent transition-colors"
                    >
                      {FONT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}
                </FormField>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted">Text Color</span>
                  <div
                    role="group"
                    aria-label="Text Color"
                    className="flex h-9 items-center justify-between gap-1.5 rounded-lg border border-input-border bg-surface px-2.5"
                  >
                    {COLOR_OPTIONS.map((opt) => {
                      const active = color === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-label={opt.label}
                          aria-pressed={active}
                          title={opt.label}
                          onClick={() => setColor(opt.value)}
                          style={{ backgroundColor: opt.hex }}
                          className={`h-4 w-4 rounded-full transition-shadow cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${
                            active
                              ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                              : 'border border-border hover:scale-110'
                          }`}
                        />
                      )
                    })}
                  </div>
                </div>
              </div>

              {/* Font Size Slider */}
              <FormField
                label={
                  <>
                    <span>Font Size ({fontSize}pt)</span>
                    <span className="text-[11px] font-mono text-muted">6pt – 72pt</span>
                  </>
                }
                labelClassName="flex items-center justify-between gap-2 text-xs font-medium text-muted"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="range"
                    min={6}
                    max={72}
                    step={1}
                    value={fontSize}
                    onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                    className="w-full h-6 cursor-pointer accent-accent"
                  />
                )}
              </FormField>
            </div>
          </div>
        }
        preview={{
          title: '02 — Placement preview',
          aside: `${activeZones.length} ${activeZones.length === 1 ? 'zone' : 'zones'} · ${fontSize}pt ${selectedColor.label}`,
          children: (
            <ScrollableRegion
              variant="pdf"
              aria-label="Page number placement preview"
              className="flex flex-col items-center gap-4"
            >
              <div
                className="relative mx-auto w-full max-w-[560px]"
                style={{ containerType: 'inline-size' }}
              >
                <PdfFirstPage
                  url={fileUrl}
                  page={currentPreviewPage}
                  title="Page Numbering Preview Viewport"
                  buttonAriaLabel="Zoom page number placement preview"
                  onClick={fileUrl ? () => setIsZoomOpen(true) : undefined}
                  className={`transition-colors ${fileUrl ? 'hover:border-accent' : ''}`}
                >
                  {fileUrl && (
                    <div aria-hidden="true" className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                      <div className="p-2 rounded-full bg-accent text-accent-foreground">
                        <ZoomIn className="h-4 w-4" />
                      </div>
                    </div>
                  )}
                </PdfFirstPage>
                {fileUrl &&
                  !allSkipped &&
                  isCurrentPageNumbered &&
                  renderedPreviewOverlays.length > 0 && (
                    <div
                      aria-hidden="true"
                      data-testid="page-number-preview-overlay"
                      data-position={effectiveFocusedPosition}
                      className="absolute inset-0 pointer-events-none overflow-hidden rounded-lg"
                    >
                      {renderedPreviewOverlays.map((overlay) => (
                        <span
                          key={overlay.zone}
                          data-testid={`preview-slot-${overlay.zone}`}
                          data-zone={overlay.zone}
                          data-position={overlay.effectivePos}
                          className="absolute whitespace-nowrap select-none transition-all duration-200"
                          style={buildOverlayStyle(overlay.effectivePos)}
                        >
                          {overlay.text}
                        </span>
                      ))}
                    </div>
                  )}
              </div>

              <div className="flex flex-col items-center gap-2">
                {renderPageStepper()}
                <p
                  className={`text-center text-xs max-w-[52ch] ${
                    allSkipped ? 'text-danger' : 'text-muted'
                  }`}
                >
                  {previewCaption}
                </p>
              </div>
            </ScrollableRegion>
          ),
        }}
      />

      {/* Page Number Zoom Preview Modal */}
      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Placement Live Zoom"
        subtitle={previewCaption}
      >
        {fileUrl && (
          <div className="flex h-full w-full flex-col">
            <div
              className="relative min-h-0 flex-1 w-full"
              style={{ containerType: 'inline-size' }}
            >
              <PdfPagePreview
                source={fileUrl}
                page={currentPreviewPage}
                title="Page Numbering Zoom Preview Frame"
              />
              {!allSkipped && isCurrentPageNumbered && renderedPreviewOverlays.length > 0 && (
                <div
                  data-testid="page-number-zoom-overlay"
                  data-position={effectiveFocusedPosition}
                  className="absolute inset-0 pointer-events-none"
                >
                  {renderedPreviewOverlays.map((overlay) => (
                    <span
                      key={overlay.zone}
                      data-testid={`zoom-slot-${overlay.zone}`}
                      data-zone={overlay.zone}
                      data-position={overlay.effectivePos}
                      className="absolute whitespace-nowrap select-none transition-all duration-200"
                      style={buildOverlayStyle(overlay.effectivePos)}
                    >
                      {overlay.text}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-border bg-background/95 px-4 py-2.5">
              {renderPageStepper()}
            </div>
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
