'use client'

import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Check,
  Eraser,
  Eye,
  Highlighter,
  Loader2,
  MousePointer2,
  Redo2,
  ScanSearch,
  Undo2,
  X,
} from 'lucide-react'

import PdfPreviewModal from '@/components/PdfPreviewModal'
import ResultCompare from '@/components/compare/ResultCompare'
import type { NormalizedRect, PdfViewerMode } from '@/components/pdf/PdfCanvasViewer'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { detailToMessage, messageForStatus, useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { stashFile } from '@/lib/handoff'

// PDF.js and its viewer CSS are ~600 KB. The editor only exists after a file is chosen, so the
// viewer chunk is loaded then instead of on the route's first paint.
const PdfCanvasViewer = dynamic(() => import('@/components/pdf/PdfCanvasViewer'), {
  ssr: false,
  loading: () => (
    <div className="relative min-h-[280px] min-w-0 overflow-x-auto">
      <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
        Loading PDF…
      </div>
    </div>
  ),
})

interface RedactionBox extends NormalizedRect {
  id: string
  page: number
  source: 'manual' | 'text' | 'pii'
  matchId?: string
  category?: string
}

interface PiiMatch {
  id: string
  category: string
  preview: string
  page: number
  rects: [number, number, number, number][]
  bbox: [number, number, number, number]
}

type BoxState = {
  present: RedactionBox[]
  past: RedactionBox[][]
  future: RedactionBox[][]
}

type BoxAction =
  | { type: 'add'; boxes: RedactionBox[] }
  | { type: 'remove'; id: string }
  | { type: 'remove-match'; matchId: string }
  | { type: 'replace-pii'; boxes: RedactionBox[] }
  | { type: 'clear' }
  | { type: 'undo' }
  | { type: 'redo' }

function reducer(state: BoxState, action: BoxAction): BoxState {
  const commit = (present: RedactionBox[]): BoxState => ({
    present,
    past: [...state.past, state.present],
    future: [],
  })
  switch (action.type) {
    case 'add':
      return action.boxes.length ? commit([...state.present, ...action.boxes]) : state
    case 'remove':
      return commit(state.present.filter((box) => box.id !== action.id))
    case 'remove-match':
      return commit(state.present.filter((box) => box.matchId !== action.matchId))
    case 'replace-pii':
      return commit([
        ...state.present.filter((box) => box.source !== 'pii'),
        ...action.boxes,
      ])
    case 'clear':
      return state.present.length ? commit([]) : state
    case 'undo': {
      if (!state.past.length) return state
      const previous = state.past[state.past.length - 1]
      return {
        present: previous,
        past: state.past.slice(0, -1),
        future: [state.present, ...state.future],
      }
    }
    case 'redo': {
      if (!state.future.length) return state
      const next = state.future[0]
      return {
        present: next,
        past: [...state.past, state.present],
        future: state.future.slice(1),
      }
    }
  }
}

const EMPTY_BOXES: RedactionBox[] = []
const INITIAL: BoxState = { present: EMPTY_BOXES, past: [], future: [] }

const PII_CATEGORIES = [
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['credit_card', 'Card'],
  ['ssn', 'SSN'],
  ['aadhaar', 'Aadhaar'],
  ['pan', 'PAN'],
  ['ip', 'IP'] as const,
] as const

type ApplyArgs = {
  file: File
  redactions: RedactionBox[]
  strip_metadata: boolean
  fill_color: string
}

const applySubmitter = ({ file, redactions, strip_metadata, fill_color }: ApplyArgs) =>
  submitJob(
    '/api/v1/redact/apply',
    buildSingleFileFormData(file, {
      redactions: JSON.stringify(
        redactions.map(({ page, x0, y0, x1, y1 }) => ({ page, x0, y0, x1, y1 })),
      ),
      strip_metadata,
      fill_color,
    }),
  )

function matchBoxes(match: PiiMatch, prefix: string): RedactionBox[] {
  return match.rects.map(([x0, y0, x1, y1], index) => ({
    id: `${prefix}_${match.id}_${index}`,
    page: match.page,
    x0,
    y0,
    x1,
    y1,
    source: 'pii',
    matchId: match.id,
    category: match.category,
  }))
}

export default function RedactPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<PdfViewerMode>('draw')
  const [zoom, setZoom] = useState(1)
  const [boxes, dispatch] = useReducer(reducer, INITIAL)
  const [matches, setMatches] = useState<PiiMatch[]>([])
  const [scannedPages, setScannedPages] = useState<number[]>([])
  const [truncated, setTruncated] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [detectError, setDetectError] = useState<string | null>(null)
  const [hasDetected, setHasDetected] = useState(false)
  const [categories, setCategories] = useState<string[]>(PII_CATEGORIES.map(([id]) => id))
  const [customTerms, setCustomTerms] = useState('')
  const [stripMetadata, setStripMetadata] = useState(true)
  const [fillColor, setFillColor] = useState('#000000')
  const [previewOpen, setPreviewOpen] = useState(false)
  const boxCounter = useRef(0)

  const job = useFileJob<ApplyArgs>(applySubmitter)
  const hasDetectCriteria = categories.length > 0 || customTerms.trim().length > 0

  const matchIds = new Set(boxes.present.map((box) => box.matchId).filter(Boolean))

  const addBoxes = useCallback((incoming: NormalizedRect[], page: number, source: RedactionBox['source']) => {
    if (!incoming.length) return
    const available = Math.max(0, 500 - boxes.present.length)
    if (!available) {
      setDetectError('You can add at most 500 redaction boxes per job.')
      return
    }
    const created = incoming.slice(0, available).map((rect) => {
      boxCounter.current += 1
      return {
        ...rect,
        id: `b_${boxCounter.current}`,
        page,
        source,
      }
    })
    dispatch({ type: 'add', boxes: created })
  }, [boxes.present.length])

  const toggleMatch = (match: PiiMatch) => {
    if (matchIds.has(match.id)) {
      dispatch({ type: 'remove-match', matchId: match.id })
    } else {
      const incoming = matchBoxes(match, 'pii')
      const available = Math.max(0, 500 - boxes.present.length)
      dispatch({
        type: 'add',
        boxes: incoming.slice(0, available),
      })
    }
  }

  const detect = async () => {
    if (!file || detecting) return
    const terms = customTerms
      .split(',')
      .map((term) => term.trim())
      .filter(Boolean)
    if (!categories.length && !terms.length) {
      setDetectError('Choose at least one category or enter a custom term.')
      return
    }
    setDetecting(true)
    setDetectError(null)
    setHasDetected(false)
    setTimedOut(false)
    try {
      const response = await submitJob(
        '/api/v1/redact/detect-pii',
        buildSingleFileFormData(file, {
          categories: JSON.stringify(categories),
          custom_terms: JSON.stringify(terms),
        }),
      )
      if (!response.ok) {
        let detail: string | null = null
        try {
          detail = detailToMessage(await response.json())
        } catch {
          // HTML/proxy errors fall back to the status sentence.
        }
        setDetectError(messageForStatus(response.status, detail))
        return
      }
      const payload = (await response.json()) as {
        matches?: PiiMatch[]
        scanned_pages?: number[]
        truncated?: boolean
        page_count?: number
      }
      const found = payload.matches ?? []
      setMatches(found)
      setHasDetected(true)
      setScannedPages(payload.scanned_pages ?? [])
      setTruncated(Boolean(payload.truncated))
      setTimedOut(Boolean((payload as { timed_out?: boolean }).timed_out))
      const available = Math.max(
        0,
        500 - boxes.present.filter((box) => box.source !== 'pii').length,
      )
      dispatch({
        type: 'replace-pii',
        boxes: found.flatMap((match) => matchBoxes(match, 'pii')).slice(0, available),
      })
    } catch {
      setDetectError('Could not reach the server. Check your connection and try again.')
    } finally {
      setDetecting(false)
    }
  }

  const handleReset = () => {
    setFile(null)
    setMatches([])
    setScannedPages([])
    setTruncated(false)
    setTimedOut(false)
    setDetectError(null)
    setHasDetected(false)
    setPreviewOpen(false)
    dispatch({ type: 'clear' })
    job.reset()
  }

  const handleOcrHandoff = async () => {
    if (!file) return
    await stashFile('/ocr', file)
    router.push('/ocr')
  }

  const handleApply = async () => {
    if (!file || !boxes.present.length) return
    await job.submit({
      file,
      redactions: boxes.present,
      strip_metadata: stripMetadata,
      fill_color: fillColor,
    })
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        Boolean(target?.isContentEditable)
      if (typing) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        dispatch({ type: event.shiftKey ? 'redo' : 'undo' })
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        dispatch({ type: 'redo' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const renderOverlay = useCallback(
    (pageIndex: number) => (
      <>
        {boxes.present
          .filter((box) => box.page === pageIndex)
          .map((box) => (
            <div
              key={box.id}
              className="absolute border-[1.5px] border-[var(--accent-signal)] bg-[rgba(212,101,55,0.25)]"
              style={{
                left: `${box.x0 * 100}%`,
                top: `${box.y0 * 100}%`,
                width: `${(box.x1 - box.x0) * 100}%`,
                height: `${(box.y1 - box.y0) * 100}%`,
              }}
            >
              <button
                type="button"
                aria-label="Remove redaction box"
                onClick={() => dispatch({ type: 'remove', id: box.id })}
                onPointerDown={(event) => event.stopPropagation()}
                className="pointer-events-auto absolute -right-3 -top-3 flex h-6 w-6 min-h-6 min-w-6 items-center justify-center rounded-full border border-white bg-danger text-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
      </>
    ),
    [boxes.present],
  )

  return (
    <>
      <ToolShell
        icon={<Highlighter className="h-5 w-5" />}
        title="True Redact"
        subtitle="Permanently remove text, images, links, form fields, and hidden metadata."
        accept={{ 'application/pdf': ['.pdf'] }}
        file={file}
        onFileAccepted={(next) => {
          setFile(next)
          setMatches([])
          setScannedPages([])
          setTruncated(false)
          setTimedOut(false)
          setDetectError(null)
          setHasDetected(false)
          dispatch({ type: 'clear' })
        }}
        onReset={handleReset}
        onRetry={job.reset}
        replaceAccept="application/pdf,.pdf"
        fileMeta={
          file
            ? `${boxes.present.length} box${boxes.present.length === 1 ? '' : 'es'}${
                scannedPages.length ? ` · ${scannedPages.length} scanned` : ''
              }`
            : undefined
        }
        job={job}
        busyMessage="Applying irreversible redactions..."
        doneTitle="Redaction complete"
        doneBody="The redacted PDF is ready. Download it and verify the result."
        downloadLabel="Download redacted PDF"
        doneActions={<PreviewAction onClick={() => setPreviewOpen(true)} />}
        doneCompare={
          file && job.resultBlob ? (
            <ResultCompare
              beforeFile={file}
              afterBlob={job.resultBlob}
              beforeLabel={`Before • ${formatBytes(file.size)}`}
              afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
            />
          ) : null
        }
        errorTitle="Redaction failed"
        dropzoneHint="Up to 300 pages. Detected sensitive information is review-only until you apply the redactions."
        workspace={
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
            <aside className="flex min-w-0 flex-col gap-3">
              <div className="rounded-xl border border-border bg-surface p-3">
                <SegmentedControl
                  label="Selection mode"
                  options={[
                    {
                      value: 'draw',
                      label: 'Draw box',
                      icon: <MousePointer2 className="h-3.5 w-3.5" aria-hidden="true" />,
                    },
                    {
                      value: 'select-text',
                      label: 'Select text',
                      icon: <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />,
                    },
                  ]}
                  value={mode}
                  onChange={setMode}
                  className="flex flex-col gap-2"
                  labelClassName="text-[13px] font-semibold"
                  groupClassName="grid grid-cols-2 gap-1.5"
                  optionClassName={(selected) =>
                    `inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border text-xs font-semibold cursor-pointer ${
                      selected ? 'border-accent bg-accent/10 text-accent' : 'border-border'
                    }`
                  }
                />
                <p className="mt-2 text-[11px] leading-relaxed text-muted">
                  {mode === 'draw'
                    ? 'Drag over the page to mark an area.'
                    : 'Highlight text to snap tight boxes to the words.'}
                </p>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3">
                <p className="mb-2 text-[13px] font-semibold">Auto-detect sensitive info</p>
                <div className="grid grid-cols-2 gap-2">
                  {PII_CATEGORIES.map(([id, label]) => (
                    <label key={id} className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-muted">
                      <input
                        type="checkbox"
                        checked={categories.includes(id)}
                        onChange={(event) => {
                          setHasDetected(false)
                          setCategories((current) =>
                            event.target.checked
                              ? [...current, id]
                              : current.filter((item) => item !== id),
                          )
                        }}
                        className="h-4 w-4 accent-[var(--accent-signal)]"
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <FormField
                  label="Custom terms"
                  className="mt-2 flex flex-col gap-1 min-w-0"
                  labelClassName="text-[11px] font-semibold text-muted"
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="text"
                      value={customTerms}
                      onChange={(event) => {
                        setHasDetected(false)
                        setCustomTerms(event.target.value)
                      }}
                      placeholder="Custom terms, comma separated"
                      className="h-9 w-full rounded-lg border border-input-border bg-background px-2.5 text-xs"
                    />
                  )}
                </FormField>
                <button
                  type="button"
                  onClick={() => void detect()}
                  disabled={detecting || !hasDetectCriteria}
                  className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground disabled:opacity-50"
                >
                  {detecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                  {detecting ? 'Scanning…' : 'Scan for sensitive info'}
                </button>
                {detectError && <p className="mt-2 text-[11px] text-danger">{detectError}</p>}
                {hasDetected && !detecting && matches.length === 0 && !timedOut && (
                  <p
                    role="status"
                    className="mt-2 rounded-lg border border-border bg-background px-2.5 py-2 text-[11px] leading-relaxed text-muted"
                  >
                    No sensitive information found for the selected categories. Draw boxes
                    manually or enable more categories.
                  </p>
                )}
                {timedOut && (
                  <p className="mt-2 text-[11px] text-warning">Scan stopped early; showing partial results.</p>
                )}
                {truncated && !timedOut && (
                  <p className="mt-2 text-[11px] text-warning">Only the first 500 matches are shown.</p>
                )}
                {scannedPages.length > 0 && (
                  <div className="mt-2 rounded-lg border border-warning/40 bg-warning-subtle px-2.5 py-2 text-[11px] text-warning">
                    <p className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        Pages {scannedPages.map((page) => page + 1).join(', ')} are scanned — draw
                        boxes manually or run OCR first.
                      </span>
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleOcrHandoff()}
                      className="mt-1.5 inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-semibold text-accent-foreground"
                    >
                      <Eye className="h-3 w-3" /> Run OCR first
                    </button>
                  </div>
                )}
              </div>

              {matches.length > 0 && (
                <div className="rounded-xl border border-border bg-surface p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <p className="text-[13px] font-semibold">Detected matches</p>
                    <span className="font-mono text-[10px] text-muted">{matches.length}</span>
                  </div>
                  <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                    {matches.map((match) => (
                      <label
                        key={match.id}
                        className="flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background px-2 py-1.5"
                      >
                        <input
                          type="checkbox"
                          checked={matchIds.has(match.id)}
                          onChange={() => toggleMatch(match)}
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent-signal)]"
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-mono text-[10px] uppercase text-muted">
                            {match.category} · page {match.page + 1}
                          </span>
                          <span className="block truncate text-[11px] text-foreground">{match.preview}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[13px] font-semibold">Redaction options</p>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'undo' })}
                      disabled={!boxes.past.length}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border disabled:opacity-40"
                      aria-label="Undo"
                    >
                      <Undo2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'redo' })}
                      disabled={!boxes.future.length}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border disabled:opacity-40"
                      aria-label="Redo"
                    >
                      <Redo2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'clear' })}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border text-danger"
                      aria-label="Clear all"
                    >
                      <Eraser className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <label className="mt-2 flex min-h-6 cursor-pointer items-center justify-between gap-2 text-xs text-muted">
                  <span>Strip metadata &amp; thumbnails</span>
                  <input
                    type="checkbox"
                    checked={stripMetadata}
                    onChange={(event) => setStripMetadata(event.target.checked)}
                    className="h-4 w-4 accent-[var(--accent-signal)]"
                  />
                </label>
                <label className="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
                  <span>Fill color</span>
                  <input
                    type="color"
                    value={fillColor}
                    onChange={(event) => setFillColor(event.target.value)}
                    className="h-7 w-10 rounded border border-input-border bg-background"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => void handleApply()}
                  disabled={!boxes.present.length || job.isSubmitting}
                  className="mt-3 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-sm font-semibold text-accent-foreground disabled:opacity-50"
                >
                  <Check className="h-4 w-4" />
                  Apply Redaction &amp; Download
                </button>
                <p className="mt-1.5 text-center text-[10px] text-muted">
                  {boxes.present.length}/500 boxes · irreversible
                </p>
              </div>
            </aside>

            <section className="min-w-0 rounded-xl border border-card-border bg-surface p-2 shadow-sm sm:p-3">
              <PdfCanvasViewer
                file={file!}
                mode={mode}
                zoom={zoom}
                onZoomChange={setZoom}
                renderOverlay={renderOverlay}
                onDrawBox={(page, rect) => addBoxes([rect], page, 'manual')}
                onTextSelection={(page, rects) => addBoxes(rects, page, 'text')}
              />
            </section>
          </div>
        }
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={previewOpen}
          onClose={() => setPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={job.fileName ?? 'redacted.pdf'}
        />
      )}
    </>
  )
}
