'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  FileText,
  Hash,
  X,
  ZoomIn,
} from 'lucide-react'
import { zipSync } from 'fflate'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { outputFileName } from '@/lib/filenames'
import { formatBytes, formatPages, pluralize } from '@/lib/format'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { MAX_BATCH_FILES } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'

type PageMode = 'single' | 'facing'

type ZoneKey =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'

type SlotMap = Record<ZoneKey, string>

type AddPageNumbersArgs = {
  files: File[]
  continuousBates: boolean
  position: ZoneKey
  slots: Partial<SlotMap>
  format_template: string
  bates_prefix: string
  bates_suffix: string
  bates_digits: number
  date_format: string
  page_mode: PageMode
  pages: string
  skip_first: number
  start_number: number
  file_start_number: number
  font_name: string
  font_size: number
  color: string
  margin: number
}

const ZONE_ORDER: readonly ZoneKey[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
] as const

const DEFAULT_ZONE: ZoneKey = 'bottom-center'
const DEFAULT_TEMPLATE = 'Page {n} of {total}'
const MAX_SLOT_TEMPLATE_LEN = 120
const MAX_BATES_AFFIX_LEN = 40
const MIN_BATES_DIGITS = 1
const MAX_BATES_DIGITS = 10
const DEFAULT_BATES_DIGITS = 6
const DEFAULT_DATE_FORMAT = 'YYYY-MM-DD'

const EMPTY_SLOTS: SlotMap = {
  'top-left': '',
  'top-center': '',
  'top-right': '',
  'bottom-left': '',
  'bottom-center': DEFAULT_TEMPLATE,
  'bottom-right': '',
}

const PAGE_MODE_OPTIONS = [
  { label: 'Single page', value: 'single' },
  { label: 'Facing pages', value: 'facing' },
] as const

const POSITION_GRID_TOP: ReadonlyArray<{ value: ZoneKey; label: string }> = [
  { value: 'top-left', label: 'Header Left' },
  { value: 'top-center', label: 'Header Center' },
  { value: 'top-right', label: 'Header Right' },
]

const POSITION_GRID_BOTTOM: ReadonlyArray<{ value: ZoneKey; label: string }> = [
  { value: 'bottom-left', label: 'Footer Left' },
  { value: 'bottom-center', label: 'Footer Center' },
  { value: 'bottom-right', label: 'Footer Right' },
]

const POSITION_LABELS: Record<ZoneKey, string> = {
  'top-left': 'Header Left',
  'top-center': 'Header Center',
  'top-right': 'Header Right',
  'bottom-left': 'Footer Left',
  'bottom-center': 'Footer Center',
  'bottom-right': 'Footer Right',
}

const TOKEN_CHIPS = [
  { token: '{n}', title: 'Current page number' },
  { token: '{total}', title: 'Total numbered pages' },
  { token: '{bates}', title: 'Zero-padded Bates stamp with prefix & suffix', accent: true },
  { token: '{filename}', title: 'Original PDF filename (without .pdf)' },
  { token: '{date}', title: 'Current date' },
  { token: '{file_n}', title: 'Batch file counter' },
] as const

const DATE_FORMAT_OPTIONS = [
  { label: 'YYYY-MM-DD', value: 'YYYY-MM-DD' },
  { label: 'MM/DD/YYYY', value: 'MM/DD/YYYY' },
  { label: 'DD/MM/YYYY', value: 'DD/MM/YYYY' },
  { label: 'MMM DD, YYYY', value: 'MMM DD, YYYY' },
  { label: 'MMMM DD, YYYY', value: 'MMMM DD, YYYY' },
] as const

const MARGIN_PRESETS = [
  { label: 'Small', value: 18 },
  { label: 'Recommended', value: 36 },
  { label: 'Large', value: 54 },
  { label: 'Wide', value: 72 },
] as const

const FONT_OPTIONS = [
  {
    label: 'Helvetica',
    value: 'Helvetica',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 400,
  },
  {
    label: 'Helvetica Bold',
    value: 'Helvetica-Bold',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 700,
  },
  {
    label: 'Times Roman',
    value: 'Times-Roman',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 400,
  },
  {
    label: 'Times Bold',
    value: 'Times-Bold',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 700,
  },
  {
    label: 'Courier',
    value: 'Courier',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 400,
  },
  {
    label: 'Courier Bold',
    value: 'Courier-Bold',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 700,
  },
] as const

const COLOR_OPTIONS = [
  { label: 'Gray', value: 'gray', hex: '#808080' },
  { label: 'Black', value: 'black', hex: '#000000' },
  { label: 'Dark Blue', value: 'dark-blue', hex: '#1E3A8A' },
  { label: 'Blue', value: 'blue', hex: '#1D4ED8' },
  { label: 'Red', value: 'red', hex: '#B91C1C' },
] as const

const MIN_MARGIN_PT = 6
const MAX_MARGIN_PT = 144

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
  const stem = (dot > 0 ? base.slice(0, dot) : base).trim()
  return stem || 'document'
}

const TOKEN_REGEX = /\{(?:n(?::0(?:10|[1-9])d)?|total|bates|date|filename|file_n)\}/g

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
  position: ZoneKey,
  pageNumber: number,
  pageMode: PageMode,
): ZoneKey {
  if (pageMode === 'facing' && pageNumber % 2 === 0) {
    if (position.endsWith('-left')) return `${position.slice(0, -5)}-right` as ZoneKey
    if (position.endsWith('-right')) return `${position.slice(0, -6)}-left` as ZoneKey
  }
  return position
}

function dedupeZipName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name)
    return name
  }
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let counter = 2
  while (used.has(`${stem} (${counter})${ext}`)) counter += 1
  const unique = `${stem} (${counter})${ext}`
  used.add(unique)
  return unique
}

const addPageNumbersSubmitter = async (args: AddPageNumbersArgs): Promise<Response> => {
  const slotsJson = JSON.stringify(args.slots)
  const commonFields = {
    position: args.position,
    slots: slotsJson,
    page_mode: args.page_mode,
    pages: args.pages,
    skip_first: args.skip_first,
    start_number: args.start_number,
    format_template: args.format_template,
    bates_prefix: args.bates_prefix,
    bates_suffix: args.bates_suffix,
    bates_digits: args.bates_digits,
    date_format: args.date_format,
    font_name: args.font_name,
    font_size: args.font_size,
    color: args.color,
    margin: args.margin,
  }

  if (args.files.length === 1) {
    return submitJob(
      '/api/v1/add-page-numbers',
      buildSingleFileFormData(args.files[0], {
        ...commonFields,
        file_n: args.file_start_number,
      }),
    )
  }

  if (args.continuousBates) {
    const fd = new FormData()
    for (const file of args.files) {
      fd.append('files', file)
    }
    for (const [key, value] of Object.entries({
      ...commonFields,
      file_start_number: args.file_start_number,
    })) {
      fd.append(key, String(value))
    }
    return submitJob('/api/v1/add-page-numbers/batch-bates', fd)
  }

  // Independent per-file batch mode when continuous Bates is disabled: stamp each file
  // separately so numbering restarts per file, then bundle into a ZIP client-side.
  const entries: Record<string, Uint8Array> = {}
  const usedNames = new Set<string>()
  for (let i = 0; i < args.files.length; i += 1) {
    const file = args.files[i]
    const resp = await submitJob(
      '/api/v1/add-page-numbers',
      buildSingleFileFormData(file, {
        ...commonFields,
        file_n: args.file_start_number + i,
      }),
    )
    if (!resp.ok) {
      return resp
    }
    const buf = new Uint8Array(await resp.arrayBuffer())
    const entryName = dedupeZipName(outputFileName('numbered', file.name, '.pdf'), usedNames)
    entries[entryName] = buf
  }
  const zipped = zipSync(entries, { level: 0 })
  const zipArray = new Uint8Array(zipped.byteLength)
  zipArray.set(zipped)
  const zipName = outputFileName('numbered', args.files[0]?.name, '.zip')
  return new Response(zipArray, {
    status: 200,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${zipName}"`,
    },
  })
}

export default function AddPageNumbersPage() {
  const [files, setFiles] = useState<File[]>([])
  const [previewFileIndex, setPreviewFileIndex] = useState(0)
  const [continuousBates, setContinuousBates] = useState(true)
  const [pageMode, setPageMode] = useState<PageMode>('single')
  const [activeZones, setActiveZones] = useState<ZoneKey[]>([DEFAULT_ZONE])
  const [focusedZone, setFocusedZone] = useState<ZoneKey>(DEFAULT_ZONE)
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

  const isMultiFile = files.length > 1
  const safePreviewIndex = Math.min(previewFileIndex, Math.max(0, files.length - 1))
  const previewFile = files[safePreviewIndex] ?? null
  const fileUrl = useObjectUrl(previewFile)
  // Page count is advisory: the server validates the real selection.
  const { pageCount: numPages, isEncrypted } = usePdfPageCount(fileUrl, previewFile)

  useEffect(() => {
    setViewedPage(1)
  }, [previewFile])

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
    Number.isFinite(startNumber) && startNumber >= 1 ? Math.floor(startNumber) : 1
  const safeFileStartNumber =
    Number.isFinite(fileStartNumber) && fileStartNumber >= 1 ? Math.floor(fileStartNumber) : 1
  const safeBatesDigits = Math.min(
    MAX_BATES_DIGITS,
    Math.max(MIN_BATES_DIGITS, Number.isFinite(batesDigits) ? Math.floor(batesDigits) : DEFAULT_BATES_DIGITS),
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
  const previewFilenameStem = useMemo(() => filenameStem(previewFile?.name), [previewFile?.name])
  const currentPreviewFileN = safeFileStartNumber + safePreviewIndex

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
      return {
        zone,
        effectivePos,
        text,
      }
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

  const effectiveFocusedPosition = resolvePageNumberPosition(focusedZone, currentPreviewPage, pageMode)
  const mirroredFocusedPosition = resolvePageNumberPosition(focusedZone, 2, 'facing')
  const isFocusedMirrored = mirroredFocusedPosition !== focusedZone
  const anyMirroredOnCurrentPage =
    pageMode === 'facing' &&
    isCurrentPageEven &&
    populatedZoneKeys.some((z) => resolvePageNumberPosition(z, currentPreviewPage, pageMode) !== z)

  const selectedFont = FONT_OPTIONS.find((f) => f.value === fontName) ?? FONT_OPTIONS[0]
  const selectedColor = COLOR_OPTIONS.find((c) => c.value === color) ?? COLOR_OPTIONS[0]

  const job = useFileJob<AddPageNumbersArgs>(addPageNumbersSubmitter)

  const handleToggleZone = (zone: ZoneKey) => {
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

  const handleZoneTextChange = (value: string) => {
    setSlots((prev) => ({ ...prev, [focusedZone]: value }))
  }

  const handleInsertToken = (token: string) => {
    const input = zoneInputRef.current
    const currentVal = slots[focusedZone] ?? ''
    let nextVal: string
    if (input && typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number') {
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
    setStartNumber(Number.isNaN(parsed) ? 1 : Math.max(1, Math.min(1_000_000, parsed)))
  }

  const handleFileStartNumberChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    setFileStartNumber(Number.isNaN(parsed) ? 1 : Math.max(1, Math.min(1_000_000, parsed)))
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

  const handleFilesAccepted = (incoming: File[]) => {
    setFormError(null)
    setFiles((prev) => {
      // If replacing from single-file escalation (incoming already includes current file), dedupe by ref.
      const combined = prev.length === 1 && incoming[0] === prev[0] ? incoming : [...prev, ...incoming]
      if (combined.length > MAX_BATCH_FILES) {
        setFormError(`At most ${MAX_BATCH_FILES} PDF files can be stamped in one batch.`)
        return combined.slice(0, MAX_BATCH_FILES)
      }
      return combined
    })
  }

  const handleMoveFile = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= files.length) return
    setFiles((prev) => {
      const next = [...prev]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
    if (safePreviewIndex === index) {
      setPreviewFileIndex(target)
    } else if (safePreviewIndex === target) {
      setPreviewFileIndex(index)
    }
  }

  const handleRemoveSingleBatchFile = (index: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== index))
    setPreviewFileIndex((prev) => {
      if (index < prev) return Math.max(0, prev - 1)
      return Math.min(prev, Math.max(0, files.length - 2))
    })
  }

  const handleSubmit = async () => {
    setFormError(null)
    if (files.length === 0) return
    if (files.length > MAX_BATCH_FILES) {
      setFormError(`At most ${MAX_BATCH_FILES} PDF files can be stamped per batch.`)
      return
    }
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
    const primaryZone = populatedZoneKeys.includes(focusedZone)
      ? focusedZone
      : populatedZoneKeys[0] ?? DEFAULT_ZONE
    const primaryTemplate = (populatedSlots[primaryZone] ?? DEFAULT_TEMPLATE).slice(0, 80)

    await job.submit({
      files,
      continuousBates,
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
      start_number: safeStartNumber,
      file_start_number: safeFileStartNumber,
      font_name: fontName,
      font_size: fontSize,
      color,
      margin: parsedMargin,
    })
  }

  const handleReset = () => {
    setFiles([])
    setPreviewFileIndex(0)
    setContinuousBates(true)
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
    job.reset()
  }

  const buildOverlayStyle = (effectivePosition: ZoneKey) =>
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
      lineHeight: 1,
    }) as const

  const skipSummary =
    skipFirst === 1 ? 'Cover skipped' : skipFirst > 1 ? `First ${skipFirst} skipped` : null

  const fileMetaParts = [
    !isMultiFile && numPages !== null ? formatPages(numPages) : null,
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
    files.length > 0 &&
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
      marginDirty ||
      fontName !== 'Helvetica' ||
      fontSize !== 10 ||
      color !== 'gray')

  const submitLabel = isMultiFile
    ? continuousBates
      ? `Apply Continuous Bates (${files.length} PDFs)`
      : `Stamp ${files.length} PDFs`
    : 'Apply Headers, Footers & Bates'

  return (
    <>
      <ToolShell
        icon={<Hash className="h-5 w-5" />}
        title="Add Page Numbers"
        subtitle="Stamp headers, footers, and Bates numbers onto your PDF in one pass."
        file={isMultiFile ? undefined : previewFile}
        files={isMultiFile ? files : undefined}
        onFileAccepted={(next) => {
          setFiles([next])
          setPreviewFileIndex(0)
        }}
        onFilesAccepted={handleFilesAccepted}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={
          !isMultiFile && isEncrypted ? 'Password-protected' : fileMetaParts.join(' · ')
        }
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel={submitLabel}
        submitDisabled={
          (!isMultiFile && isEncrypted) ||
          !pagesValid ||
          allSkipped ||
          Boolean(slotError) ||
          Boolean(marginError)
        }
        submitHint={
          !isMultiFile && isEncrypted
            ? 'Unlock this PDF first before adding page numbers.'
            : undefined
        }
        dropzoneHint="Drop one PDF or a multi-file packet to stamp up to 6 header/footer zones, dynamic tokens, and continuous zero-padded Bates sequences."
        busyMessage={
          isMultiFile
            ? continuousBates
              ? 'Applying continuous Bates numbers across batch...'
              : 'Stamping PDFs...'
            : 'Applying headers, footers & page numbers...'
        }
        doneTitle={isMultiFile ? 'Batch Stamping Complete!' : 'Headers, Footers & Numbers Added!'}
        doneBody={
          isMultiFile
            ? continuousBates
              ? 'Your continuously Bates-numbered ZIP archive is ready to download.'
              : 'Your stamped PDFs are bundled in a ZIP archive ready to download.'
            : 'Your stamped PDF is ready. Click below to download.'
        }
        downloadLabel={isMultiFile ? 'Download ZIP' : 'Download PDF'}
        enablePdfPreview={!isMultiFile}
        previewFileName={outputFileName(
          isMultiFile && continuousBates ? 'bates' : 'numbered',
          previewFile?.name,
          isMultiFile ? '.zip' : '.pdf',
        )}
        enableResultCompare={!isMultiFile}
        errorTitle="Numbering Failed"
        settings={
          <div className="flex flex-col gap-3.5 min-w-0">
            <div className="flex items-center justify-between border-b border-border pb-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Numbering Settings
              </span>
              <span className="text-[11px] font-mono text-muted">Single-Pass Engine</span>
            </div>

            {/* Continuous Bates Batch Toggle (visible when multiple files are loaded) */}
            {isMultiFile && (
              <div className="flex flex-col gap-2 rounded-xl border border-accent-border bg-accent-subtle/40 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      id="continuous-bates-toggle"
                      type="button"
                      role="switch"
                      aria-checked={continuousBates}
                      onClick={() => setContinuousBates((prev) => !prev)}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        continuousBates ? 'bg-accent' : 'bg-border'
                      }`}
                    >
                      <span className="sr-only">Continuous Bates across batch</span>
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
                      Continuous Bates across batch ({files.length} files)
                    </label>
                  </div>
                </div>
                {continuousBates && (
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/60">
                    <span className="text-[11px] text-muted">
                      Counters carry across files in list order.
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
                role="tablist"
                aria-label="Active zone editors"
              >
                {activeZones.map((zone) => {
                  const isSelected = zone === focusedZone
                  return (
                    <button
                      key={zone}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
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

            {/* Compact Bates Sequence Card */}
            <div className="rounded-xl border border-border bg-surface/60 p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">Bates Sequence</span>
                <span
                  data-testid="bates-live-example"
                  className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-mono text-accent-text truncate max-w-[60%]"
                >
                  {batesLiveExample}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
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
                <FormField label="Start numbering at" labelClassName="text-[11px] text-muted">
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="number"
                      min={1}
                      max={1000000}
                      value={startNumber}
                      onChange={(e) => handleStartNumberChange(e.target.value)}
                      className="w-full h-8 px-2 rounded-lg border border-input-border bg-background text-xs font-mono text-foreground focus:outline-none focus:border-accent transition-colors"
                    />
                  )}
                </FormField>
              </div>
            </div>

            {/* Skip Cover + Pages to Number + Date Format */}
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
            </div>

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
              {/* Ordered File List when stamping multiple PDFs */}
              {isMultiFile && (
                <div className="w-full max-w-[560px] rounded-xl border border-border bg-surface p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Ordered batch ({files.length} files)
                    </span>
                    <span className="text-[11px] font-mono text-muted">
                      {continuousBates
                        ? 'Continuous Bates order'
                        : 'Independent numbering per file'}
                    </span>
                  </div>
                  <ul
                    aria-label="Ordered batch files"
                    className="space-y-1.5 max-h-40 overflow-y-auto pr-1"
                  >
                    {files.map((item, idx) => {
                      const isSelected = idx === safePreviewIndex
                      return (
                        <li
                          key={`${item.name}-${item.size}-${idx}`}
                          className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                            isSelected
                              ? 'border-accent bg-accent-subtle/40 text-foreground'
                              : 'border-border bg-background text-muted hover:text-foreground'
                          }`}
                        >
                          <span className="font-mono text-[11px] text-accent-text w-6 shrink-0">
                            #{safeFileStartNumber + idx}
                          </span>
                          <button
                            type="button"
                            onClick={() => setPreviewFileIndex(idx)}
                            className="flex flex-1 items-center gap-1.5 min-w-0 text-left cursor-pointer"
                          >
                            <FileText className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                            <span className="truncate font-medium text-foreground">
                              {item.name}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-muted">
                              {formatBytes(item.size)}
                            </span>
                          </button>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              aria-label={`Move ${item.name} up`}
                              disabled={idx === 0}
                              onClick={() => handleMoveFile(idx, -1)}
                              className="p-1 rounded hover:bg-surface-2 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Move ${item.name} down`}
                              disabled={idx === files.length - 1}
                              onClick={() => handleMoveFile(idx, 1)}
                              className="p-1 rounded hover:bg-surface-2 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove ${item.name}`}
                              onClick={() => handleRemoveSingleBatchFile(idx)}
                              className="p-1 rounded hover:bg-danger-subtle hover:text-danger cursor-pointer"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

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
