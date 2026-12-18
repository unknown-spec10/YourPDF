'use client'

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { RenderTask } from 'pdfjs-dist'
import {
  PenLine,
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Undo2,
  Redo2,
  Eraser,
  Pencil,
  Type,
  Upload,
  Check,
  CalendarDays,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import CertificateSignPanel from '@/components/sign/CertificateSignPanel'
import VerifySignaturesPanel from '@/components/sign/VerifySignaturesPanel'
import {
  SIGN_CERTIFICATE_ENDPOINT,
  type CertificateSignOptions,
  type SignMode,
  type SignatureVerificationReport,
  type VisibleCertPlacement,
  buildCertificateSignFormData,
  dataUrlToPngBlob,
  verifyPdfSignatures,
} from '@/lib/signCertificate'
import FilePickerButton from '@/components/FilePickerButton'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import { useFileJob } from '@/hooks/useFileJob'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { outputFileName } from '@/lib/filenames'
import { formatPages, pluralize } from '@/lib/format'
import { pdfPageCount, submitJob, API_URL, apiKeyHeaders } from '@/lib/api'
import InlinePdfUnlockCard from '@/components/pdf/InlinePdfUnlockCard'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import {
  CanvasPositionControls,
  isEditableElement,
  useCanvasKeyboardMovement,
  useCanvasLiveAnnouncement,
} from '@/components/pdf/CanvasPositionControls'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/Tabs'
import {
  AssetKind,
  DEFAULT_INK_COLOR,
  FieldType,
  INK_COLORS,
  InkColorHex,
  MAX_PLACEMENTS,
  MAX_SAVED_ASSETS,
  MAX_TEXT_LENGTH,
  SavedAsset,
  SignField,
  buildSignFormData,
  clearLegacySignature,
  createId,
  loadSavedLibrary,
  readLegacySignature,
  repeatFieldOnPages,
  saveSavedLibrary,
  tintImageDataUrl,
} from '@/lib/sign'

const SCALE = 3 // studio canvases render at 3x CSS resolution
const TRIM_PAD = 8 * SCALE // 8 CSS px of breathing room around trimmed ink
const DRAW_W = 480
const DRAW_H = 220
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024

const CHECKERBOARD: React.CSSProperties = {
  backgroundImage: 'repeating-conic-gradient(#e2d8c6 0% 25%, #fffcf5 0% 50%)',
  backgroundSize: '16px 16px',
}

const TYPE_FONTS = [
  { id: 'caveat', label: 'Casual', sample: 'Casual', family: "'Caveat-Sign', 'Segoe Script', cursive" },
  { id: 'greatvibes', label: 'Elegant', sample: 'Elegant', family: "'GreatVibes-Sign', 'Snell Roundhand', cursive" },
  { id: 'homemadeapple', label: 'Handwritten', sample: 'Notes', family: "'HomemadeApple-Sign', 'Segoe Print', cursive" },
] as const

const TYPE_SIZES = [44, 60, 80] // CSS px at 1x, 3 steps

const FIELD_LABELS: Record<FieldType, string> = {
  signature: 'Signature',
  initials: 'Initials',
  date: 'Date',
  text: 'Text',
  checkmark: 'Checkmark',
}

type StudioTab = 'draw' | 'type' | 'upload'

/* ----------------------------- field history ------------------------------ */

const MAX_FIELD_HISTORY = 50

interface FieldHistoryState {
  past: SignField[][]
  present: SignField[]
  future: SignField[][]
  /** Gesture key of the last update (e.g. `move:<id>:<seq>`); consecutive updates
   * with the same key coalesce into one undo step instead of flooding history. */
  coalesceKey: string | null
}

type FieldHistoryAction =
  | { type: 'add'; field: SignField }
  | { type: 'update'; id: string; patch: Partial<SignField>; coalesceKey?: string }
  | { type: 'replace'; fields: SignField[] }
  | { type: 'remove'; id: string }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset' }

const INITIAL_FIELD_HISTORY: FieldHistoryState = {
  past: [],
  present: [],
  future: [],
  coalesceKey: null,
}

function fieldHistoryReducer(
  state: FieldHistoryState,
  action: FieldHistoryAction,
): FieldHistoryState {
  const pushPast = (present: SignField[]): SignField[][] => {
    const next = [...state.past, present]
    return next.length > MAX_FIELD_HISTORY ? next.slice(next.length - MAX_FIELD_HISTORY) : next
  }

  switch (action.type) {
    case 'add':
      return {
        past: pushPast(state.present),
        present: [...state.present, action.field],
        future: [],
        coalesceKey: null,
      }
    case 'update': {
      let changed = false
      const next = state.present.map((field) => {
        if (field.id !== action.id) return field
        const patchEntries = Object.entries(action.patch) as [keyof SignField, SignField[keyof SignField]][]
        const hasDiff = patchEntries.some(([key, value]) => field[key] !== value)
        if (!hasDiff) return field
        changed = true
        return { ...field, ...action.patch }
      })
      if (!changed) return state
      const coalesceKey = action.coalesceKey ?? null
      if (coalesceKey !== null && coalesceKey === state.coalesceKey) {
        return {
          past: state.past,
          present: next,
          future: [],
          coalesceKey,
        }
      }
      return {
        past: pushPast(state.present),
        present: next,
        future: [],
        coalesceKey,
      }
    }
    case 'replace':
      return {
        past: pushPast(state.present),
        present: action.fields,
        future: [],
        coalesceKey: null,
      }
    case 'remove': {
      const next = state.present.filter((field) => field.id !== action.id)
      if (next.length === state.present.length) return state
      return {
        past: pushPast(state.present),
        present: next,
        future: [],
        coalesceKey: null,
      }
    }
    case 'undo': {
      if (state.past.length === 0) return state
      const previous = state.past[state.past.length - 1]
      const nextFuture = [state.present, ...state.future].slice(0, MAX_FIELD_HISTORY)
      return {
        past: state.past.slice(0, -1),
        present: previous,
        future: nextFuture,
        coalesceKey: null,
      }
    }
    case 'redo': {
      if (state.future.length === 0) return state
      const next = state.future[0]
      return {
        past: pushPast(state.present),
        present: next,
        future: state.future.slice(1),
        coalesceKey: null,
      }
    }
    case 'reset':
      return INITIAL_FIELD_HISTORY
  }
}

/* ---------------------------------- utils --------------------------------- */

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

/** Crop a canvas to its non-transparent bounds + padding. Returns null when blank. */
function trimmedDataURL(src: HTMLCanvasElement, pad = TRIM_PAD): string | null {
  const ctx = src.getContext('2d')
  if (!ctx) return null
  const { width, height } = src
  let data: ImageData
  try {
    data = ctx.getImageData(0, 0, width, height)
  } catch {
    return null
  }
  const px = data.data
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (px[(y * width + x) * 4 + 3] > 10) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0) return null
  minX = Math.max(0, minX - pad)
  minY = Math.max(0, minY - pad)
  maxX = Math.min(width - 1, maxX + pad)
  maxY = Math.min(height - 1, maxY + pad)
  const out = document.createElement('canvas')
  out.width = maxX - minX + 1
  out.height = maxY - minY + 1
  const octx = out.getContext('2d')
  if (!octx) return null
  octx.drawImage(src, minX, minY, out.width, out.height, 0, 0, out.width, out.height)
  return out.toDataURL('image/png')
}

function decodeImageSize(dataUrl: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight })
    img.onerror = () => reject(new Error('Could not decode signature image.'))
    img.src = dataUrl
  })
}

/* ----------------------------- Ink Swatches ------------------------------- */

function InkSwatches({
  value,
  onChange,
  size = 'md',
}: {
  value: InkColorHex
  onChange: (hex: InkColorHex) => void
  size?: 'sm' | 'md'
}) {
  const dim = size === 'sm' ? 'h-5 w-5' : 'h-6 w-6'
  return (
    <div className="flex items-center gap-2.5" role="radiogroup" aria-label="Ink color">
      {INK_COLORS.map((swatch) => {
        const selected = value === swatch.hex
        return (
          <button
            key={swatch.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={swatch.label}
            title={swatch.label}
            onClick={() => onChange(swatch.hex)}
            className={`${dim} rounded-full transition-transform hover:scale-105 cursor-pointer ${
              selected
                ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                : 'border border-foreground/20'
            }`}
            style={{ backgroundColor: swatch.hex }}
          />
        )
      })}
    </div>
  )
}

/* ------------------------------- Draw studio ------------------------------ */

interface Stroke {
  pts: { x: number; y: number }[]
  w: number // internal px
}

function paintStrokes(
  canvas: HTMLCanvasElement,
  strokes: Stroke[],
  active: Stroke | null,
  inkColor: InkColorHex,
) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = inkColor
  const all = active ? [...strokes, active] : strokes
  for (const s of all) {
    const p = s.pts
    if (p.length === 0) continue
    ctx.lineWidth = s.w
    ctx.beginPath()
    if (p.length === 1) {
      ctx.arc(p[0].x, p[0].y, s.w / 2, 0, Math.PI * 2)
      ctx.fillStyle = inkColor
      ctx.fill()
      continue
    }
    ctx.moveTo(p[0].x, p[0].y)
    for (let i = 1; i < p.length - 1; i++) {
      const mx = (p[i].x + p[i + 1].x) / 2
      const my = (p[i].y + p[i + 1].y) / 2
      ctx.quadraticCurveTo(p[i].x, p[i].y, mx, my)
    }
    const last = p[p.length - 1]
    ctx.lineTo(last.x, last.y)
    ctx.stroke()
  }
}

function DrawStudio({
  kind,
  color,
  onColorChange,
  onUse,
}: {
  kind: AssetKind
  color: InkColorHex
  onColorChange: (hex: InkColorHex) => void
  onUse: (dataUrl: string, label: string, color: InkColorHex) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokesRef = useRef<Stroke[]>([])
  const activeRef = useRef<Stroke | null>(null)
  const drawingRef = useRef(false)
  const [brush, setBrush] = useState(3.5)
  const [strokeCount, setStrokeCount] = useState(0)
  const [label, setLabel] = useState('')

  useEffect(() => {
    const c = canvasRef.current
    if (c) paintStrokes(c, strokesRef.current, activeRef.current, color)
  }, [color])

  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current
    if (!c) return { x: 0, y: 0 }
    const r = c.getBoundingClientRect()
    return {
      x: ((e.clientX - r.left) / r.width) * c.width,
      y: ((e.clientY - r.top) / r.height) * c.height,
    }
  }

  const redraw = (ink: InkColorHex = color) => {
    const c = canvasRef.current
    if (c) paintStrokes(c, strokesRef.current, activeRef.current, ink)
  }

  const handleDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drawingRef.current = true
    activeRef.current = { pts: [pos(e)], w: brush * SCALE }
    redraw()
  }

  const handleMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !activeRef.current) return
    e.preventDefault()
    activeRef.current.pts.push(pos(e))
    redraw()
  }

  const endStroke = () => {
    if (!drawingRef.current) return
    drawingRef.current = false
    if (activeRef.current && activeRef.current.pts.length > 0) {
      strokesRef.current.push(activeRef.current)
      setStrokeCount(strokesRef.current.length)
    }
    activeRef.current = null
    redraw()
  }

  const handleUndo = () => {
    strokesRef.current.pop()
    setStrokeCount(strokesRef.current.length)
    redraw()
  }

  const handleClear = () => {
    strokesRef.current = []
    activeRef.current = null
    setStrokeCount(0)
    redraw()
  }

  const handleUse = () => {
    const c = canvasRef.current
    if (!c) return
    const url = trimmedDataURL(c)
    if (url) onUse(url, label.trim() || (kind === 'initials' ? 'Initials' : 'Signature'), color)
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="rounded-xl border border-border overflow-hidden" style={CHECKERBOARD}>
        <canvas
          ref={canvasRef}
          width={DRAW_W * SCALE}
          height={DRAW_H * SCALE}
          onPointerDown={handleDown}
          onPointerMove={handleMove}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          className="block h-auto w-full cursor-crosshair touch-none select-none"
          style={{ aspectRatio: `${DRAW_W} / ${DRAW_H}` }}
          aria-label={kind === 'initials' ? 'Draw your initials' : 'Draw your signature'}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <InkSwatches value={color} onChange={onColorChange} size="sm" />
        <div className="flex items-center gap-1">
          {[2, 3.5, 5].map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => setBrush(w)}
              aria-label={`${w} px pen`}
              aria-pressed={brush === w}
              className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                brush === w ? 'border-accent bg-accent-subtle' : 'border-border bg-surface hover:bg-surface-2'
              }`}
              title={`${w} px pen`}
            >
              <span className="rounded-full bg-foreground" style={{ width: w * 1.8, height: w * 1.8 }} />
            </button>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={kind === 'initials' ? 'Label (e.g. AM)' : 'Label (e.g. Alex Morgan)'}
          maxLength={40}
          className="h-9 flex-1 min-w-0 rounded-lg border border-input-border bg-surface px-2.5 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
        />
        <button
          type="button"
          onClick={handleUndo}
          disabled={strokeCount === 0}
          aria-label="Undo stroke"
          className="inline-flex h-9 items-center gap-1 rounded-lg border border-border px-2 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-40 cursor-pointer transition-colors"
        >
          <Undo2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={handleClear}
          disabled={strokeCount === 0}
          aria-label="Clear canvas"
          className="inline-flex h-9 items-center gap-1 rounded-lg border border-border px-2 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-40 cursor-pointer transition-colors"
        >
          <Eraser className="h-3.5 w-3.5" />
        </button>
      </div>
      <button
        type="button"
        onClick={handleUse}
        disabled={strokeCount === 0}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent text-xs font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
      >
        <Check className="h-3.5 w-3.5" />
        <span>Save {kind === 'initials' ? 'initials' : 'signature'}</span>
      </button>
    </div>
  )
}

/* ------------------------------- Type studio ------------------------------ */

function TypeStudio({
  kind,
  color,
  onColorChange,
  onUse,
}: {
  kind: AssetKind
  color: InkColorHex
  onColorChange: (hex: InkColorHex) => void
  onUse: (dataUrl: string, label: string, color: InkColorHex) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [name, setName] = useState('')
  const [fontId, setFontId] = useState<string>(TYPE_FONTS[0].id)
  const [sizeIdx, setSizeIdx] = useState(1)

  const font = TYPE_FONTS.find((f) => f.id === fontId) ?? TYPE_FONTS[0]

  useEffect(() => {
    let cancelled = false
    const render = async () => {
      const c = canvasRef.current
      if (!c) return
      const ctx = c.getContext('2d')
      if (!ctx) return
      try {
        await document.fonts.load(`${TYPE_SIZES[sizeIdx] * SCALE}px ${font.family}`)
        await document.fonts.ready
      } catch {
        // fall back to CSS cursive stack
      }
      if (cancelled) return
      ctx.clearRect(0, 0, c.width, c.height)
      ctx.fillStyle = color
      ctx.font = `${TYPE_SIZES[sizeIdx] * SCALE}px ${font.family}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const label = name.trim() || (kind === 'initials' ? 'AM' : 'Your Name')
      ctx.fillText(label, c.width / 2, c.height / 2 + 4 * SCALE, c.width - 32 * SCALE)
    }
    void render()
    return () => {
      cancelled = true
    }
  }, [name, font, sizeIdx, color, kind])

  const handleUse = () => {
    const trimmed = name.trim()
    if (!trimmed) return
    const c = canvasRef.current
    if (!c) return
    const url = trimmedDataURL(c)
    if (url) onUse(url, trimmed, color)
  }

  return (
    <div className="flex flex-col gap-2.5">
      <FormField
        label={kind === 'initials' ? 'Initials' : 'Full name'}
        labelClassName="text-[11px] font-bold uppercase tracking-wide text-muted"
      >
        {(fieldProps) => (
          <input
            {...fieldProps}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={kind === 'initials' ? 'Type your initials (e.g. AM)' : 'Type your full name'}
            maxLength={kind === 'initials' ? 12 : 60}
            className="h-9 w-full rounded-lg border border-input-border bg-surface px-3 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none transition-colors"
          />
        )}
      </FormField>
      <div className="grid grid-cols-3 gap-1.5">
        {TYPE_FONTS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFontId(f.id)}
            aria-pressed={fontId === f.id}
            className={`flex flex-col items-center gap-0.5 rounded-lg border px-1.5 py-1.5 transition-colors cursor-pointer ${
              fontId === f.id ? 'border-accent bg-accent-subtle' : 'border-border bg-surface hover:bg-surface-2'
            }`}
          >
            <span className="text-base leading-tight text-foreground" style={{ fontFamily: f.family }}>
              {f.sample}
            </span>
            <span className="text-[10px] font-semibold text-muted">{f.label}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2">
        <InkSwatches value={color} onChange={onColorChange} size="sm" />
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-bold uppercase tracking-wide text-muted">Size</span>
          <input
            type="range"
            min={0}
            max={2}
            step={1}
            value={sizeIdx}
            onChange={(e) => setSizeIdx(Number(e.target.value))}
            aria-label="Signature text size"
            className="w-16 accent-[var(--accent)] cursor-pointer"
          />
        </div>
      </div>
      <div className="rounded-xl border border-border overflow-hidden" style={CHECKERBOARD}>
        <canvas
          ref={canvasRef}
          width={DRAW_W * SCALE}
          height={DRAW_H * SCALE}
          className="block h-auto w-full select-none"
          style={{ aspectRatio: `${DRAW_W} / ${DRAW_H}` }}
          aria-label="Typed signature preview"
        />
      </div>
      <button
        type="button"
        onClick={handleUse}
        disabled={!name.trim()}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent text-xs font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
      >
        <Check className="h-3.5 w-3.5" />
        <span>Save {kind === 'initials' ? 'initials' : 'signature'}</span>
      </button>
    </div>
  )
}

/* ------------------------------ Upload studio ----------------------------- */

function UploadStudio({
  kind,
  color,
  onUse,
}: {
  kind: AssetKind
  color: InkColorHex
  onUse: (dataUrl: string, label: string, color: InkColorHex) => void
}) {
  const [preview, setPreview] = useState<string | null>(null)
  const [removeWhite, setRemoveWhite] = useState(true)
  const [label, setLabel] = useState('')
  const [error, setError] = useState<string | null>(null)
  const sourceRef = useRef<HTMLImageElement | null>(null)

  const process = (img: HTMLImageElement, stripWhite: boolean) => {
    const maxDim = 1200
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight))
    const w = Math.max(1, Math.round(img.naturalWidth * scale))
    const h = Math.max(1, Math.round(img.naturalHeight * scale))
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.drawImage(img, 0, 0, w, h)
    if (stripWhite) {
      const data = ctx.getImageData(0, 0, w, h)
      const px = data.data
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] >= 240 && px[i + 1] >= 240 && px[i + 2] >= 240) px[i + 3] = 0
      }
      ctx.putImageData(data, 0, 0)
    }
    const url = trimmedDataURL(c)
    setPreview(url)
  }

  const handleFile = (f: File | undefined) => {
    setError(null)
    if (!f) return
    if (!/^image\/(png|jpe?g)$/i.test(f.type) && !/\.(png|jpe?g)$/i.test(f.name)) {
      setError('Only PNG or JPG images are supported.')
      return
    }
    if (f.size > MAX_UPLOAD_BYTES) {
      setError('Signature image must be 5 MB or smaller.')
      return
    }
    if (!label) {
      setLabel(f.name.replace(/\.[^.]+$/, '').slice(0, 40))
    }
    const url = URL.createObjectURL(f)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      sourceRef.current = img
      process(img, removeWhite)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      setError('Could not read that image. Try a different file.')
    }
    img.src = url
  }

  const toggleWhite = (next: boolean) => {
    setRemoveWhite(next)
    if (sourceRef.current) process(sourceRef.current, next)
  }

  return (
    <div className="flex flex-col gap-2.5">
      <FilePickerButton
        accept="image/png,image/jpeg,.png,.jpg,.jpeg"
        className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-surface text-xs font-semibold text-muted hover:text-foreground hover:border-accent/60 transition-colors"
        onFilesSelected={(next) => handleFile(next[0])}
      >
        <Upload className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{preview ? 'Choose a different image' : 'Choose PNG or JPG (max 5 MB)'}</span>
      </FilePickerButton>
      {error && <p className="text-xs text-danger leading-relaxed">{error}</p>}
      {preview && (
        <div className="rounded-xl border border-border p-3 overflow-hidden" style={CHECKERBOARD}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={preview} alt="Signature preview" className="mx-auto block max-h-28 w-auto" />
        </div>
      )}
      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-background px-2.5 py-2">
        <span className="text-xs font-medium">Remove white background</span>
        <button
          type="button"
          role="switch"
          aria-label="Remove white background"
          aria-checked={removeWhite}
          onClick={() => toggleWhite(!removeWhite)}
          className={`relative h-5 w-9 shrink-0 rounded-full transition-colors cursor-pointer ${
            removeWhite ? 'bg-accent' : 'bg-surface-2 ring-1 ring-border'
          }`}
        >
          <span
            className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
              removeWhite ? 'left-[18px]' : 'left-0.5'
            }`}
          />
        </button>
      </label>
      <button
        type="button"
        onClick={() => preview && onUse(preview, label.trim() || (kind === 'initials' ? 'Initials' : 'Signature'), color)}
        disabled={!preview}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent text-xs font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
      >
        <Check className="h-3.5 w-3.5" />
        <span>Save {kind === 'initials' ? 'initials' : 'signature'}</span>
      </button>
    </div>
  )
}

/* --------------------------------- submit --------------------------------- */

type SignArgs =
  | {
      mode: 'visual'
      file: File
      fields: SignField[]
    }
  | {
      mode: 'certificate'
      file: File
      options: CertificateSignOptions
    }

const signSubmitter = (args: SignArgs) => {
  if (args.mode === 'certificate') {
    const formData = buildCertificateSignFormData(args.file, args.options)
    return submitJob(SIGN_CERTIFICATE_ENDPOINT, formData)
  }
  const formData = buildSignFormData(args.file, args.fields)
  return submitJob('/api/v1/sign', formData)
}

const DEFAULT_CERT_PLACEMENT: VisibleCertPlacement = {
  page: 1,
  cx: 28,
  cy: 82,
  width: 34,
  height: 12,
}

/* ---------------------------------- page ---------------------------------- */

export default function SignPage() {
  const [file, setFile] = useState<File | null>(null)
  const [fallbackNumPages, setFallbackNumPages] = useState<number | null>(null)
  const [previewPage, setPreviewPage] = useState(1)
  const [pageAspect, setPageAspect] = useState<number | null>(null)
  const [stageWidth, setStageWidth] = useState(560)
  const [pageLoading, setPageLoading] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)
  // Server-rendered page image used only when local pdf.js rendering/parsing
  // fails (the pre-local-preview behavior): pdf.js renders some files poorly
  // that Poppler handles, and placement must not be blocked for them.
  const [serverPageUrl, setServerPageUrl] = useState<string | null>(null)

  const [savedLibrary, setSavedLibrary] = useState<SavedAsset[]>([])
  const [studioOpen, setStudioOpen] = useState(false)
  const [studioKind, setStudioKind] = useState<AssetKind>('signature')
  const [studioTab, setStudioTab] = useState<StudioTab>('draw')
  const [activeColor, setActiveColor] = useState<InkColorHex>(DEFAULT_INK_COLOR)

  const [armedTool, setArmedTool] = useState<FieldType | null>('signature')
  const [armedAssetId, setArmedAssetId] = useState<string | null>(null)
  const [fieldHistory, dispatchFields] = useReducer(fieldHistoryReducer, INITIAL_FIELD_HISTORY)
  const fields = fieldHistory.present
  const canUndo = fieldHistory.past.length > 0
  const canRedo = fieldHistory.future.length > 0
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null)
  const [placedFieldsOpen, setPlacedFieldsOpen] = useState(true)

  const [repeatSpec, setRepeatSpec] = useState('')
  const [repeatError, setRepeatError] = useState<string | null>(null)
  const [repeatNotice, setRepeatNotice] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [signMode, setSignMode] = useState<SignMode>('visual')
  const [certificateFile, setCertificateFile] = useState<File | null>(null)
  const [certPassphrase, setCertPassphrase] = useState('')
  const [certVisible, setCertVisible] = useState(true)
  const [certPlacement, setCertPlacement] = useState<VisibleCertPlacement>(DEFAULT_CERT_PLACEMENT)
  const [certReason, setCertReason] = useState('')
  const [certLocation, setCertLocation] = useState('')
  const [certContactInfo, setCertContactInfo] = useState('')
  const [certTsaUrl, setCertTsaUrl] = useState('')
  const [certAppearanceBlob, setCertAppearanceBlob] = useState<Blob | null>(null)
  const [certAppearancePreviewUrl, setCertAppearancePreviewUrl] = useState<string | null>(null)
  const [certError, setCertError] = useState<string | null>(null)
  const [verifyReport, setVerifyReport] = useState<SignatureVerificationReport | null>(null)
  const [verifyLoading, setVerifyLoading] = useState(false)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false)
  const [focusTextRequest, setFocusTextRequest] = useState(0)
  const isMobileViewport = useMediaQuery('(max-width: 1023px)') === true

  const [todayStr] = useState(() =>
    new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
  )
  const [utcNowLabel] = useState(() =>
    new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
  )
  const certObjectUrlRef = useRef<string | null>(null)
  const certDragRef = useRef<{
    pointerId: number
    mode: 'move' | 'resize'
    startX: number
    startY: number
    cx: number
    cy: number
    width: number
    height: number
    stageWidth: number
    stageHeight: number
  } | null>(null)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const placeRef = useRef<HTMLDivElement>(null)
  const selectedFieldSectionRef = useRef<HTMLDivElement>(null)
  const fieldTextInputRef = useRef<HTMLInputElement>(null)
  const focusSelectedFieldOnOpenRef = useRef(false)
  const pendingTextFocusRef = useRef(false)
  const gestureSeqRef = useRef(0)
  const sliderGestureSeqRef = useRef(0)
  const dragRef = useRef<{
    fieldId: string
    pointerId: number
    mode: 'move' | 'resize'
    gestureKey: string
    startX: number
    startY: number
    cx: number
    cy: number
    width: number
    fontSize: number
    rotation: number
    fieldType: FieldType
    stageWidth: number
    stageHeight: number
    element: HTMLDivElement | null
    textSpan: HTMLSpanElement | null
    initialTransform: string
    initialWidth: string
    initialFontSize: string
    lastCx: number
    lastCy: number
    lastWidth: number
    lastFontSize: number
    rafId: number | null
  } | null>(null)
  const fieldsRef = useRef<SignField[]>(fields)
  const selectedFieldIdRef = useRef<string | null>(selectedFieldId)
  useEffect(() => {
    fieldsRef.current = fields
  }, [fields])
  useEffect(() => {
    selectedFieldIdRef.current = selectedFieldId
  }, [selectedFieldId])
  const { announcement: liveStatus, announce } = useCanvasLiveAnnouncement(250)

  const announceField = useCallback(
    (field: Pick<SignField, 'type' | 'cx' | 'cy' | 'width' | 'fontSize'>) => {
      const label = FIELD_LABELS[field.type]
      const sizeText =
        field.type === 'date' || field.type === 'text'
          ? `font size ${field.fontSize}pt`
          : `width ${field.width.toFixed(field.type === 'checkmark' ? 1 : 0)}%`
      announce(`${label} at X ${field.cx.toFixed(0)}%, Y ${field.cy.toFixed(0)}%, ${sizeText}`)
    },
    [announce],
  )

  const { doc, pageCount: docPageCount, error: docError, isEncrypted } = usePdfDocument(file)
  const numPages = docPageCount > 0 ? docPageCount : fallbackNumPages
  const pageError = docError || renderError

  // Load saved library from localStorage and automatically migrate legacy yourpdf.signature.
  useEffect(() => {
    const existing = loadSavedLibrary()
    if (existing.length > 0) {
      setSavedLibrary(existing)
      setArmedAssetId(existing[0].id)
      setArmedTool(existing[0].kind)
      setStudioOpen(false)
      return
    }
    const legacy = readLegacySignature()
    if (!legacy) return
    decodeImageSize(legacy)
      .then(({ w, h }) => {
        if (h <= 0) return
        const migrated: SavedAsset = {
          id: createId('asset'),
          kind: 'signature',
          label: 'Saved signature',
          dataUrl: legacy,
          aspect: w / h,
          color: '#111827',
        }
        saveSavedLibrary([migrated])
        clearLegacySignature()
        setSavedLibrary([migrated])
        setArmedAssetId(migrated.id)
        setArmedTool('signature')
        setStudioOpen(false)
      })
      .catch(() => {
        clearLegacySignature()
      })
  }, [])

  // Reset preview state when the file changes.
  useEffect(() => {
    setPreviewPage(1)
    setFallbackNumPages(null)
    setPageAspect(null)
    setRenderError(null)
    setServerPageUrl(null)
    setPageLoading(false)
  }, [file])

  // If local PDF.js parsing fails (e.g. malformed PDF), fall back once to pdfPageCount.
  // Encrypted PDFs are handled inline by unlocking, so skip the /pdf-info request.
  useEffect(() => {
    if (!file || !docError || isEncrypted) return
    const controller = new AbortController()
    void pdfPageCount(file, controller.signal).then((count) => {
      if (!controller.signal.aborted && count !== null) setFallbackNumPages(count)
    })
    return () => {
      controller.abort()
    }
  }, [file, docError, isEncrypted])

  const runVerification = useCallback(async (targetFile: File, signal?: AbortSignal) => {
    setVerifyLoading(true)
    setVerifyError(null)
    try {
      const report = await verifyPdfSignatures(targetFile, signal)
      if (signal?.aborted) return
      setVerifyReport(report)
    } catch (err) {
      if (signal?.aborted) return
      setVerifyReport(null)
      setVerifyError(
        err instanceof Error ? err.message : 'Could not inspect signatures in this PDF.',
      )
    } finally {
      if (!signal?.aborted) {
        setVerifyLoading(false)
      }
    }
  }, [])

  // Auto-detect existing digital signatures whenever a non-encrypted PDF loads.
  useEffect(() => {
    if (!file || isEncrypted) {
      setVerifyReport(null)
      setVerifyError(null)
      setVerifyLoading(false)
      return
    }
    const controller = new AbortController()
    void runVerification(file, controller.signal)
    return () => {
      controller.abort()
    }
  }, [file, isEncrypted, runVerification])

  useEffect(() => {
    return () => {
      if (certObjectUrlRef.current) {
        URL.revokeObjectURL(certObjectUrlRef.current)
        certObjectUrlRef.current = null
      }
    }
  }, [])

  // Track the rendered stage width so canvas resolution stays crisp on resize.
  useEffect(() => {
    const node = placeRef.current
    if (!node) return
    const apply = (width: number, height: number) => {
      // Keep an in-flight drag's cached stage bounds in sync with the layout so
      // resize mid-gesture cannot commit percentages measured against a stale rect.
      const active = dragRef.current
      if (active) {
        active.stageWidth = width
        active.stageHeight = height
      }
      if (width >= 1) {
        // Quantize to 40px steps: re-rendering the full page on every >=1px
        // resize during a window drag thrashes the canvas for sub-pixel gains.
        const quantized = Math.max(40, Math.round(width / 40) * 40)
        setStageWidth((prev) => (Math.abs(prev - quantized) < 1 ? prev : quantized))
      }
    }
    apply(node.clientWidth, node.clientHeight)
    if (typeof ResizeObserver === 'undefined') {
      const measure = () => {
        const rect = node.getBoundingClientRect()
        apply(rect.width || node.clientWidth, rect.height || node.clientHeight)
      }
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) apply(rect.width, rect.height)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [doc, serverPageUrl])

  // Render the active page locally onto the canvas whenever the document, page, or width changes.
  useEffect(() => {
    if (!doc || docPageCount <= 0) return
    let cancelled = false
    let task: RenderTask | null = null
    setPageLoading(true)
    setRenderError(null)

    const render = async () => {
      const pageNum = clamp(previewPage, 1, docPageCount)
      const pdfPage = await doc.getPage(pageNum)
      if (cancelled) return

      const base = pdfPage.getViewport({ scale: 1 })
      if (base.width > 0 && base.height > 0) {
        setPageAspect(base.width / base.height)
      }

      const canvas = canvasRef.current
      if (!canvas) return

      const cssWidth = placeRef.current?.clientWidth || stageWidth || 560
      const scale = cssWidth / base.width
      const viewport = pdfPage.getViewport({ scale })
      const ratio = Math.min(window.devicePixelRatio || 1, 2)

      canvas.width = Math.max(1, Math.round(viewport.width * ratio))
      canvas.height = Math.max(1, Math.round(viewport.height * ratio))

      task = pdfPage.render({
        canvas,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      })
      await task.promise
      if (!cancelled) setPageLoading(false)
    }

    render().catch((reason: unknown) => {
      if ((reason as { name?: string })?.name === 'RenderingCancelledException') return
      if (!cancelled) {
        setRenderError(reason instanceof Error ? reason.message : 'Could not render page preview.')
        setPageLoading(false)
      }
    })

    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [doc, docPageCount, previewPage, stageWidth])

  // Server-image fallback when local rendering/parsing fails but the file is
  // otherwise usable (pdf.js render failure, or pdf.js parse failure with a
  // successful server page count): render this page via pdf-to-images exactly
  // as the pre-local-preview flow did. Failure here leaves the error shown.
  const needsServerFallback = Boolean(file) && (renderError !== null || (docError !== null && fallbackNumPages !== null))
  useEffect(() => {
    if (!needsServerFallback || !file) return
    let alive = true
    let createdUrl: string | null = null
    void (async () => {
      try {
        const fd = new FormData()
        fd.append('file', file)
        fd.append('format', 'png')
        fd.append('dpi', '110')
        fd.append('pages', String(previewPage))
        const res = await fetch(`${API_URL}/api/v1/pdf-to-images`, {
          method: 'POST',
          body: fd,
          headers: apiKeyHeaders(),
        })
        if (!res.ok) throw new Error(`Page preview failed (${res.status}).`)
        const blob = await res.blob()
        if (!alive) return
        createdUrl = URL.createObjectURL(blob)
        setServerPageUrl(createdUrl)
        setPageLoading(false)
      } catch {
        // Keep showing the local error; nothing more can be done client-side.
      }
    })()
    return () => {
      alive = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [needsServerFallback, file, previewPage])

  const job = useFileJob<SignArgs>(signSubmitter)
  const { submit, reset } = job

  const selectedField = fields.find((f) => f.id === selectedFieldId) ?? null
  const pageFields = fields.filter((f) => f.page === previewPage)
  const fieldsByPage = useMemo(() => {
    const groups = new Map<number, SignField[]>()
    for (const field of fields) {
      const list = groups.get(field.page)
      if (list) {
        list.push(field)
      } else {
        groups.set(field.page, [field])
      }
    }
    return Array.from(groups.entries()).sort((a, b) => a[0] - b[0])
  }, [fields])

  const handleUndo = useCallback(() => {
    if (!canUndo) return
    dispatchFields({ type: 'undo' })
    setRepeatError(null)
    setRepeatNotice(null)
    setFormError(null)
    announce('Undid last change')
  }, [announce, canUndo])

  const handleRedo = useCallback(() => {
    if (!canRedo) return
    dispatchFields({ type: 'redo' })
    setRepeatError(null)
    setRepeatNotice(null)
    setFormError(null)
    announce('Redid change')
  }, [announce, canRedo])

  useEffect(() => {
    if (!file || job.isDone) return
    const onKeyDown = (event: KeyboardEvent) => {
      // While the signature studio is open, Ctrl+Z belongs to the drawing surface.
      if (studioOpen) return
      if (isEditableElement(event.target)) return
      if (!(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()
      if (key === 'z') {
        event.preventDefault()
        if (event.shiftKey) {
          handleRedo()
        } else {
          handleUndo()
        }
      } else if (key === 'y') {
        event.preventDefault()
        handleRedo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [file, job.isDone, studioOpen, handleUndo, handleRedo])

  const handleSaveAsset = async (dataUrl: string, label: string, color: InkColorHex) => {
    try {
      const { w, h } = await decodeImageSize(dataUrl)
      if (h <= 0) return
      const asset: SavedAsset = {
        id: createId('asset'),
        kind: studioKind,
        label,
        dataUrl,
        aspect: w / h,
        color,
      }
      const next = [asset, ...savedLibrary].slice(0, MAX_SAVED_ASSETS)
      setSavedLibrary(next)
      saveSavedLibrary(next)
      setArmedTool(studioKind)
      setArmedAssetId(asset.id)
      setActiveColor(color)
      setStudioOpen(false)
      setMobileSettingsOpen(false)
    } catch {
      // undecodable image: stay in studio
    }
  }

  const handleDeleteSavedAsset = (id: string) => {
    const next = savedLibrary.filter((a) => a.id !== id)
    setSavedLibrary(next)
    saveSavedLibrary(next)
    if (armedAssetId === id) {
      setArmedAssetId(next[0]?.id ?? null)
    }
  }

  const handleSelectTool = (tool: FieldType) => {
    setFormError(null)
    if (tool === 'signature' || tool === 'initials') {
      const matching = savedLibrary.find((a) => a.kind === tool)
      if (matching) {
        setArmedTool(tool)
        setArmedAssetId(matching.id)
        setStudioOpen(false)
      } else {
        setArmedTool(tool)
        setStudioKind(tool)
        setStudioOpen(true)
        setMobileSettingsOpen(true)
      }
      return
    }
    setArmedTool(tool)
    setStudioOpen(false)
  }

  const handleSelectSavedAsset = (asset: SavedAsset) => {
    setArmedTool(asset.kind)
    setArmedAssetId(asset.id)
    setActiveColor(asset.color)
    setStudioOpen(false)
    setMobileSettingsOpen(false)
  }

  const updateField = useCallback(
    (id: string, patch: Partial<SignField>, coalesceKey?: string) => {
      fieldsRef.current = fieldsRef.current.map((f) => (f.id === id ? { ...f, ...patch } : f))
      dispatchFields({ type: 'update', id, patch, coalesceKey })
    },
    [],
  )

  const getActiveField = useCallback((): SignField | null => {
    const id = selectedFieldIdRef.current
    if (!id) return null
    return fieldsRef.current.find((f) => f.id === id) ?? null
  }, [])

  const updateFieldX = useCallback(
    (field: SignField, nextValue: number) => {
      const nextCx = clamp(nextValue, 0, 100)
      updateField(field.id, { cx: nextCx }, `pos-x:${field.id}`)
      announceField({ ...field, cx: nextCx })
    },
    [announceField, updateField],
  )

  const updateFieldY = useCallback(
    (field: SignField, nextValue: number) => {
      const nextCy = clamp(nextValue, 0, 100)
      updateField(field.id, { cy: nextCy }, `pos-y:${field.id}`)
      announceField({ ...field, cy: nextCy })
    },
    [announceField, updateField],
  )

  const nudgeActiveField = useCallback(
    (dx: number, dy: number) => {
      const current = getActiveField()
      if (!current) return
      const nextCx = clamp(current.cx + dx, 0, 100)
      const nextCy = clamp(current.cy + dy, 0, 100)
      updateField(current.id, { cx: nextCx, cy: nextCy }, `nudge:${current.id}`)
      announceField({ ...current, cx: nextCx, cy: nextCy })
    },
    [announceField, getActiveField, updateField],
  )

  const jumpActiveFieldHorizontalEdge = useCallback(
    (edge: 'start' | 'end') => {
      const current = getActiveField()
      if (!current) return
      const nextCx = edge === 'start' ? 0 : 100
      updateField(current.id, { cx: nextCx }, `nudge:${current.id}`)
      announceField({ ...current, cx: nextCx })
    },
    [announceField, getActiveField, updateField],
  )

  const scaleActiveField = useCallback(
    (delta: number) => {
      const current = getActiveField()
      if (!current) return
      if (current.type === 'date' || current.type === 'text') {
        const nextFontSize = clamp(Math.round(current.fontSize + delta), 8, 36)
        updateField(current.id, { fontSize: nextFontSize }, `scale:${current.id}`)
        announceField({ ...current, fontSize: nextFontSize })
      } else {
        const min = current.type === 'checkmark' ? 2 : 6
        const max = current.type === 'checkmark' ? 15 : 60
        const nextWidth = clamp(Number((current.width + delta).toFixed(1)), min, max)
        updateField(current.id, { width: nextWidth }, `scale:${current.id}`)
        announceField({ ...current, width: nextWidth })
      }
    },
    [announceField, getActiveField, updateField],
  )

  const handleFieldColorChange = async (field: SignField, hex: InkColorHex) => {
    setActiveColor(hex)
    if ((field.type === 'signature' || field.type === 'initials') && field.dataUrl) {
      const tinted = await tintImageDataUrl(field.dataUrl, hex)
      updateField(field.id, { color: hex, dataUrl: tinted })
      return
    }
    updateField(field.id, { color: hex })
  }

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!placeRef.current) return
    if (!armedTool) {
      setSelectedFieldId(null)
      return
    }
    if (fields.length >= MAX_PLACEMENTS) {
      setFormError(`Maximum ${MAX_PLACEMENTS} fields per PDF.`)
      return
    }

    const r = placeRef.current.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return
    const cx = clamp(((e.clientX - r.left) / r.width) * 100, 2, 98)
    const cy = clamp(((e.clientY - r.top) / r.height) * 100, 2, 98)

    if (armedTool === 'signature' || armedTool === 'initials') {
      const asset =
        savedLibrary.find((a) => a.id === armedAssetId && a.kind === armedTool) ??
        savedLibrary.find((a) => a.kind === armedTool)
      if (!asset) {
        setStudioKind(armedTool)
        setStudioOpen(true)
        setMobileSettingsOpen(true)
        return
      }
      const newField: SignField = {
        id: createId(armedTool),
        type: armedTool,
        page: previewPage,
        cx,
        cy,
        width: armedTool === 'signature' ? 24 : 12,
        fontSize: 12,
        rotation: 0,
        color: asset.color,
        dataUrl: asset.dataUrl,
        aspect: asset.aspect,
        assetId: asset.id,
      }
      fieldsRef.current = [...fieldsRef.current, newField]
      dispatchFields({ type: 'add', field: newField })
      setSelectedFieldId(newField.id)
      setRepeatSpec('')
      setRepeatError(null)
      setRepeatNotice(null)
      setFormError(null)
      return
    }

    const newField: SignField = {
      id: createId(armedTool),
      type: armedTool,
      page: previewPage,
      cx,
      cy,
      width: armedTool === 'checkmark' ? 3.5 : 20,
      fontSize: 12,
      rotation: 0,
      color: activeColor,
      text: armedTool === 'date' ? todayStr : armedTool === 'text' ? 'Printed Name' : undefined,
    }
    fieldsRef.current = [...fieldsRef.current, newField]
    dispatchFields({ type: 'add', field: newField })
    setSelectedFieldId(newField.id)
    setRepeatSpec('')
    setRepeatError(null)
    setRepeatNotice(null)
    setFormError(null)
  }

  const restoreDragPreview = useCallback((d: NonNullable<typeof dragRef.current>) => {
    if (d.rafId !== null) {
      cancelAnimationFrame(d.rafId)
      d.rafId = null
    }
    if (d.element) {
      d.element.style.transform = d.initialTransform
      d.element.style.width = d.initialWidth
    }
    if (d.textSpan) {
      d.textSpan.style.fontSize = d.initialFontSize
    }
  }, [])

  const cancelActiveDrag = useCallback(() => {
    const d = dragRef.current
    if (!d) return
    restoreDragPreview(d)
    dragRef.current = null
  }, [restoreDragPreview])

  useEffect(() => {
    cancelActiveDrag()
    return () => {
      cancelActiveDrag()
    }
  }, [previewPage, cancelActiveDrag])

  const applyDragPreview = (d: NonNullable<typeof dragRef.current>) => {
    if (!d.element) return
    if (d.mode === 'move') {
      const dxPx = ((d.lastCx - d.cx) / 100) * d.stageWidth
      const dyPx = ((d.lastCy - d.cy) / 100) * d.stageHeight
      d.element.style.transform = `translate3d(${dxPx}px, ${dyPx}px, 0) translate(-50%, -50%) rotate(${d.rotation}deg)`
      return
    }
    if (d.fieldType === 'date' || d.fieldType === 'text') {
      if (d.textSpan) {
        d.textSpan.style.fontSize = `${(d.lastFontSize / 612) * 100}cqw`
      }
    } else {
      d.element.style.width = `${d.lastWidth}%`
    }
  }

  const scheduleDragPreview = (d: NonNullable<typeof dragRef.current>) => {
    if (d.rafId !== null) return
    d.rafId = requestAnimationFrame(() => {
      d.rafId = null
      if (dragRef.current !== d) return
      applyDragPreview(d)
    })
  }

  const handleFieldPointerDown = (e: React.PointerEvent<HTMLDivElement>, field: SignField) => {
    e.stopPropagation()
    e.preventDefault()
    cancelActiveDrag()
    setSelectedFieldId(field.id)
    setRepeatError(null)
    setRepeatNotice(null)
    e.currentTarget.setPointerCapture?.(e.pointerId)
    const rect = placeRef.current?.getBoundingClientRect()
    const element = e.currentTarget
    gestureSeqRef.current += 1
    dragRef.current = {
      fieldId: field.id,
      pointerId: e.pointerId,
      mode: 'move',
      gestureKey: `move:${field.id}:${gestureSeqRef.current}`,
      startX: e.clientX,
      startY: e.clientY,
      cx: field.cx,
      cy: field.cy,
      width: field.width,
      fontSize: field.fontSize,
      rotation: field.rotation,
      fieldType: field.type,
      stageWidth: rect ? rect.width : 0,
      stageHeight: rect ? rect.height : 0,
      element,
      textSpan: null,
      initialTransform: element.style.transform,
      initialWidth: element.style.width,
      initialFontSize: '',
      lastCx: field.cx,
      lastCy: field.cy,
      lastWidth: field.width,
      lastFontSize: field.fontSize,
      rafId: null,
    }
  }

  const handleFieldPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.mode !== 'move' || d.pointerId !== e.pointerId) return
    if (d.stageWidth <= 0 || d.stageHeight <= 0) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    d.lastCx = clamp(d.cx + (dx / d.stageWidth) * 100, 0, 100)
    d.lastCy = clamp(d.cy + (dy / d.stageHeight) * 100, 0, 100)
    scheduleDragPreview(d)
  }

  const handleResizePointerDown = (e: React.PointerEvent<HTMLButtonElement>, field: SignField) => {
    e.stopPropagation()
    e.preventDefault()
    cancelActiveDrag()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    const rect = placeRef.current?.getBoundingClientRect()
    const parentEl = e.currentTarget.parentElement
    const element = parentEl instanceof HTMLDivElement ? parentEl : null
    const textSpan =
      element && (field.type === 'date' || field.type === 'text')
        ? element.querySelector('span')
        : null
    gestureSeqRef.current += 1
    dragRef.current = {
      fieldId: field.id,
      pointerId: e.pointerId,
      mode: 'resize',
      gestureKey: `resize:${field.id}:${gestureSeqRef.current}`,
      startX: e.clientX,
      startY: e.clientY,
      cx: field.cx,
      cy: field.cy,
      width: field.width,
      fontSize: field.fontSize,
      rotation: field.rotation,
      fieldType: field.type,
      stageWidth: rect ? rect.width : 0,
      stageHeight: rect ? rect.height : 0,
      element,
      textSpan,
      initialTransform: element?.style.transform ?? '',
      initialWidth: element?.style.width ?? '',
      initialFontSize: textSpan?.style.fontSize ?? '',
      lastCx: field.cx,
      lastCy: field.cy,
      lastWidth: field.width,
      lastFontSize: field.fontSize,
      rafId: null,
    }
  }

  const handleResizePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current
    if (!d || d.mode !== 'resize' || d.pointerId !== e.pointerId) return
    if (d.stageWidth <= 0) return
    const deltaPct = ((e.clientX - d.startX) / d.stageWidth) * 100
    if (d.fieldType === 'date' || d.fieldType === 'text') {
      d.lastFontSize = clamp(Math.round(d.fontSize + deltaPct * 0.5), 8, 36)
    } else if (d.fieldType === 'checkmark') {
      d.lastWidth = clamp(Number((d.width + deltaPct).toFixed(1)), 2, 15)
    } else {
      d.lastWidth = clamp(Number((d.width + deltaPct).toFixed(1)), 6, 60)
    }
    scheduleDragPreview(d)
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    restoreDragPreview(d)
    dragRef.current = null
    if (d.mode === 'move') {
      if (d.lastCx !== d.cx || d.lastCy !== d.cy) {
        updateField(d.fieldId, { cx: d.lastCx, cy: d.lastCy }, d.gestureKey)
      }
      return
    }
    if (d.fieldType === 'date' || d.fieldType === 'text') {
      if (d.lastFontSize !== d.fontSize) {
        updateField(d.fieldId, { fontSize: d.lastFontSize }, d.gestureKey)
      }
    } else if (d.lastWidth !== d.width) {
      updateField(d.fieldId, { width: d.lastWidth }, d.gestureKey)
    }
  }

  const handlePointerCancel = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    cancelActiveDrag()
  }

  // Slider keyboard pattern for the resize handle (mirrors #17): arrows step
  // (Shift = larger), Home/End jump to min/max, PageUp/PageDown step by 10% of
  // range. Ranges match the pointer-drag clamps per field type.
  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, field: SignField) => {
    const isFont = field.type === 'date' || field.type === 'text'
    const min = isFont ? 8 : field.type === 'checkmark' ? 2 : 6
    const max = isFont ? 36 : field.type === 'checkmark' ? 15 : 60
    const current = isFont ? field.fontSize : field.width
    const step = e.shiftKey ? (isFont ? 2 : 5) : 1
    let next: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === '+' || e.key === '=') next = current + step
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === '-' || e.key === '_') next = current - step
    else if (e.key === 'PageUp') next = current + (isFont ? 4 : 10)
    else if (e.key === 'PageDown') next = current - (isFont ? 4 : 10)
    else if (e.key === 'Home') next = min
    else if (e.key === 'End') next = max
    if (next === null) return
    e.preventDefault()
    e.stopPropagation()
    const clamped = clamp(next, min, max)
    if (isFont) {
      const fontSize = Math.round(clamped)
      updateField(field.id, { fontSize }, `resize-key:${field.id}`)
      announceField({ ...field, fontSize })
    } else {
      const width = Number(clamped.toFixed(1))
      updateField(field.id, { width }, `resize-key:${field.id}`)
      announceField({ ...field, width })
    }
  }

  const handleApplyRepeat = () => {
    if (!selectedField) return
    setRepeatError(null)
    setRepeatNotice(null)
    const res = repeatFieldOnPages(fields, selectedField, repeatSpec, numPages)
    if (res.error) {
      setRepeatError(res.error)
      return
    }
    fieldsRef.current = res.fields
    dispatchFields({ type: 'replace', fields: res.fields })
    setRepeatSpec('')
    setRepeatNotice(`Copied to ${pluralize(res.added, 'more page')}.`)
  }

  const handleDeleteField = useCallback(
    (id: string) => {
      if (dragRef.current?.fieldId === id) {
        cancelActiveDrag()
      }
      const deleted = fieldsRef.current.find((f) => f.id === id)
      fieldsRef.current = fieldsRef.current.filter((f) => f.id !== id)
      dispatchFields({ type: 'remove', id })
      if (selectedFieldIdRef.current === id) {
        selectedFieldIdRef.current = null
        setSelectedFieldId(null)
        setRepeatSpec('')
        setRepeatError(null)
        setRepeatNotice(null)
      }
      if (deleted) {
        announce(`${FIELD_LABELS[deleted.type]} removed`)
      }
    },
    [announce, cancelActiveDrag],
  )

  const deleteActiveField = useCallback(() => {
    const current = getActiveField()
    if (!current) return
    handleDeleteField(current.id)
  }, [getActiveField, handleDeleteField])

  const handleFieldKeyDown = useCanvasKeyboardMovement({
    step: 1,
    shiftStep: 5,
    scaleStep: 1,
    onMove: nudgeActiveField,
    onHorizontalEdge: jumpActiveFieldHorizontalEdge,
    onScale: scaleActiveField,
    onDelete: deleteActiveField,
  })

  const handleSelectCertSavedGraphic = (asset: SavedAsset | null) => {
    if (certObjectUrlRef.current) {
      URL.revokeObjectURL(certObjectUrlRef.current)
      certObjectUrlRef.current = null
    }
    if (!asset) {
      setCertAppearanceBlob(null)
      setCertAppearancePreviewUrl(null)
      return
    }
    setCertAppearanceBlob(dataUrlToPngBlob(asset.dataUrl))
    setCertAppearancePreviewUrl(asset.dataUrl)
  }

  const handleUploadCertGraphic = (imgFile: File) => {
    if (certObjectUrlRef.current) {
      URL.revokeObjectURL(certObjectUrlRef.current)
    }
    const objectUrl = URL.createObjectURL(imgFile)
    certObjectUrlRef.current = objectUrl
    setCertAppearanceBlob(imgFile)
    setCertAppearancePreviewUrl(objectUrl)
  }

  const handleClearCertGraphic = () => {
    if (certObjectUrlRef.current) {
      URL.revokeObjectURL(certObjectUrlRef.current)
      certObjectUrlRef.current = null
    }
    setCertAppearanceBlob(null)
    setCertAppearancePreviewUrl(null)
  }

  const handleCertBoxPointerDown = (
    e: React.PointerEvent<HTMLElement>,
    mode: 'move' | 'resize',
  ) => {
    if (e.button !== 0 || !placeRef.current) return
    e.stopPropagation()
    e.preventDefault()
    const rect = placeRef.current.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    certDragRef.current = {
      pointerId: e.pointerId,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      cx: certPlacement.cx,
      cy: certPlacement.cy,
      width: certPlacement.width,
      height: certPlacement.height,
      stageWidth: rect.width,
      stageHeight: rect.height,
    }
  }

  const handleCertBoxPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = certDragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dxPct = ((e.clientX - drag.startX) / drag.stageWidth) * 100
    const dyPct = ((e.clientY - drag.startY) / drag.stageHeight) * 100
    if (drag.mode === 'move') {
      setCertPlacement((prev) => ({
        ...prev,
        page: previewPage,
        cx: clamp(drag.cx + dxPct, prev.width / 2, 100 - prev.width / 2),
        cy: clamp(drag.cy + dyPct, prev.height / 2, 100 - prev.height / 2),
      }))
    } else {
      const nextW = clamp(drag.width + dxPct * 1.5, 16, 75)
      const nextH = clamp(drag.height + dyPct * 1.5, 6, 35)
      setCertPlacement((prev) => ({
        ...prev,
        page: previewPage,
        width: nextW,
        height: nextH,
        cx: clamp(prev.cx, nextW / 2, 100 - nextW / 2),
        cy: clamp(prev.cy, nextH / 2, 100 - nextH / 2),
      }))
    }
  }

  const handleCertBoxPointerUp = (e: React.PointerEvent<HTMLElement>) => {
    if (certDragRef.current?.pointerId === e.pointerId) {
      certDragRef.current = null
    }
  }

  const handleSubmit = async () => {
    setFormError(null)
    setCertError(null)
    if (!file || isEncrypted) return

    if (signMode === 'verify') {
      await runVerification(file)
      return
    }

    if (signMode === 'certificate') {
      if (!certificateFile) {
        setFormError('Upload a .p12 or .pfx certificate file before signing.')
        return
      }
      if (certTsaUrl.trim() && !certTsaUrl.trim().toLowerCase().startsWith('https://')) {
        setFormError('Timestamp server URL must start with https://.')
        return
      }
      try {
        await submit({
          mode: 'certificate',
          file,
          options: {
            certificate: certificateFile,
            passphrase: certPassphrase,
            visible: certVisible,
            placement: {
              ...certPlacement,
              page: previewPage,
            },
            reason: certReason,
            location: certLocation,
            contactInfo: certContactInfo,
            tsaUrl: certTsaUrl,
            appearanceImage: certVisible ? certAppearanceBlob : null,
          },
        })
      } catch (e) {
        setFormError(e instanceof Error ? e.message : 'Could not prepare certificate signing request.')
      }
      return
    }

    if (fields.length === 0) {
      setFormError('Place at least one field on the PDF before signing.')
      return
    }
    const emptyText = fields.find((f) => f.type === 'text' && !(f.text ?? '').trim())
    if (emptyText) {
      setFormError(`Text field on page ${emptyText.page} cannot be empty.`)
      setPreviewPage(emptyText.page)
      selectedFieldIdRef.current = emptyText.id
      setSelectedFieldId(emptyText.id)
      setStudioOpen(false)
      setRepeatError(null)
      setRepeatNotice(null)
      pendingTextFocusRef.current = true
      if (isMobileViewport) {
        setMobileSettingsOpen(true)
      }
      setFocusTextRequest((n) => n + 1)
      return
    }
    try {
      await submit({ mode: 'visual', file, fields })
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Could not prepare signing request.')
    }
  }

  const resetWorkspace = () => {
    cancelActiveDrag()
    certDragRef.current = null
    setPreviewPage(1)
    fieldsRef.current = []
    dispatchFields({ type: 'reset' })
    selectedFieldIdRef.current = null
    setSelectedFieldId(null)
    setRepeatSpec('')
    setRepeatError(null)
    setRepeatNotice(null)
    setFormError(null)
    setCertError(null)
    setCertPassphrase('')
    setCertPlacement(DEFAULT_CERT_PLACEMENT)
    setMobileSettingsOpen(false)
  }

  const handleFileAccepted = (next: File) => {
    setFile(next)
    resetWorkspace()
    // Keep studio closed when a saved library already exists so returning users can place in one click.
    if (savedLibrary.length > 0) {
      setStudioOpen(false)
    }
  }

  const handleReset = () => {
    setFile(null)
    setFallbackNumPages(null)
    setPageAspect(null)
    setRenderError(null)
    setServerPageUrl(null)
    setCertificateFile(null)
    setVerifyReport(null)
    setVerifyError(null)
    handleClearCertGraphic()
    resetWorkspace()
    reset()
  }

  const studioToggleRef = useRef<HTMLButtonElement>(null)

  const focusSelectedFieldSection = useCallback(() => {
    const section = selectedFieldSectionRef.current
    if (!section) return
    if (typeof section.scrollIntoView === 'function') {
      section.scrollIntoView({ block: 'start' })
    }
    section.focus()
  }, [])

  const handleEditSelectedFieldMobile = useCallback(() => {
    setStudioOpen(false)
    if (mobileSettingsOpen) {
      // Sheet already open: the open-effect will not re-fire, so focus directly.
      focusSelectedFieldSection()
      return
    }
    focusSelectedFieldOnOpenRef.current = true
    setMobileSettingsOpen(true)
  }, [mobileSettingsOpen, focusSelectedFieldSection])

  useEffect(() => {
    if (!mobileSettingsOpen || !focusSelectedFieldOnOpenRef.current) return
    focusSelectedFieldOnOpenRef.current = false
    focusSelectedFieldSection()
  }, [mobileSettingsOpen, focusSelectedFieldSection])

  useEffect(() => {
    if (!pendingTextFocusRef.current) return
    if (isMobileViewport && !mobileSettingsOpen) return
    const input = fieldTextInputRef.current
    if (!input) return
    pendingTextFocusRef.current = false
    if (typeof input.scrollIntoView === 'function') {
      input.scrollIntoView({ block: 'nearest' })
    }
    input.focus()
  }, [focusTextRequest, selectedFieldId, mobileSettingsOpen, isMobileViewport])

  const handleJumpToField = useCallback(
    (field: SignField) => {
      setPreviewPage(field.page)
      selectedFieldIdRef.current = field.id
      setSelectedFieldId(field.id)
      setRepeatSpec('')
      setRepeatError(null)
      setRepeatNotice(null)
      setFormError(null)
      if (isMobileViewport) {
        setMobileSettingsOpen(false)
      }
    },
    [isMobileViewport],
  )

  const handleEscapeOverlay = useCallback(() => {
    if (!studioOpen) return false
    setStudioOpen(false)
    requestAnimationFrame(() => studioToggleRef.current?.focus())
    return true
  }, [studioOpen])

  const fieldTools: { id: FieldType; label: string; icon: React.ReactNode }[] = [
    { id: 'signature', label: 'Signature', icon: <PenLine className="h-4 w-4" /> },
    { id: 'initials', label: 'Initials', icon: <span className="text-xs font-bold leading-4 tracking-tight">AB</span> },
    { id: 'date', label: 'Date', icon: <CalendarDays className="h-4 w-4" /> },
    { id: 'text', label: 'Text', icon: <Type className="h-4 w-4" /> },
    { id: 'checkmark', label: 'Checkmark', icon: <Check className="h-4 w-4" /> },
  ]

  const certSignerLabel = useMemo(() => {
    if (!certificateFile) return 'Certificate Signer'
    const stem = certificateFile.name.replace(/\.(p12|pfx)$/i, '').replace(/[-_]+/g, ' ').trim()
    return stem || 'Certificate Signer'
  }, [certificateFile])

  const modeTabs: { id: SignMode; label: string }[] = [
    { id: 'visual', label: 'Visual Stamp' },
    { id: 'certificate', label: 'Digital Certificate' },
    { id: 'verify', label: 'Verify Signatures' },
  ]

  const modeSwitcher = (
    <div
      role="tablist"
      aria-label="Signing mode"
      data-testid="sign-mode-switcher"
      className="grid grid-cols-3 rounded-xl border border-card-border bg-surface-2/80 p-1"
    >
      {modeTabs.map((tab) => {
        const active = signMode === tab.id
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => {
              setSignMode(tab.id)
              setFormError(null)
              setCertError(null)
            }}
            className={`cursor-pointer rounded-lg px-1.5 py-1.5 text-center text-[11px] font-medium leading-tight transition-colors ${
              active
                ? 'bg-accent font-semibold text-accent-foreground shadow-xs'
                : 'text-muted hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )

  const signatureStatusBadge = verifyReport?.signed ? (
    <button
      type="button"
      data-testid="signature-status-badge"
      onClick={() => {
        setSignMode('verify')
        if (isMobileViewport) {
          setMobileSettingsOpen(true)
        }
      }}
      className={`ml-2 inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
        verifyReport.all_valid
          ? 'border-success/30 bg-success-subtle text-success hover:bg-success/15'
          : 'border-danger/30 bg-danger-subtle text-danger hover:bg-danger/15'
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          verifyReport.all_valid ? 'bg-success' : 'bg-danger'
        }`}
        aria-hidden="true"
      />
      <span>{verifyReport.summary}</span>
    </button>
  ) : null

  const effectiveSubmitLabel =
    signMode === 'certificate'
      ? 'Sign PDF with Certificate'
      : signMode === 'verify'
        ? 'Re-verify Signatures'
        : 'Sign PDF'

  const effectiveSubmitDisabled =
    signMode === 'certificate'
      ? !file || !certificateFile || isEncrypted
      : signMode === 'verify'
        ? !file || verifyLoading || isEncrypted
        : !file || fields.length === 0 || isEncrypted

  const effectiveSubmitHint =
    signMode === 'certificate'
      ? !certificateFile
        ? 'Upload a .p12 or .pfx certificate to sign this PDF.'
        : undefined
      : signMode === 'visual' && fields.length === 0
        ? 'Select a field tool and tap or click on the page to place it.'
        : undefined

  return (
    <ToolShell
        icon={<PenLine className="h-5 w-5" />}
        title="Sign PDF"
        subtitle="Stamp visual signatures, apply tamper-evident digital certificates, or verify signed PDFs."
        file={file}
        onFileAccepted={handleFileAccepted}
        onReset={handleReset}
        onRetry={reset}
        hasUnsavedChanges={fields.length > 0 || Boolean(certificateFile)}
        onEscapeOverlay={handleEscapeOverlay}
        fileMeta={
          <span className="inline-flex flex-wrap items-center">
            <span>
              {signMode === 'visual'
                ? `${numPages !== null ? formatPages(numPages) : 'reading…'} · ${pluralize(fields.length, 'field')} placed`
                : numPages !== null
                  ? formatPages(numPages)
                  : 'reading…'}
            </span>
            {signatureStatusBadge}
          </span>
        }
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel={effectiveSubmitLabel}
        submitDisabled={effectiveSubmitDisabled}
        submitHint={effectiveSubmitHint}
        dropzoneHint="Your saved signatures and initials stay in this browser — certificates and passphrases are deleted immediately after signing."
        busyMessage={signMode === 'certificate' ? 'Applying digital certificate…' : 'Signing PDF...'}
        doneTitle={signMode === 'certificate' ? 'PDF Digitally Signed!' : 'PDF Signed!'}
        doneBody={
          signMode === 'certificate'
            ? 'Your PAdES digitally signed PDF is ready. Download it or verify the embedded signature.'
            : 'Your signed PDF is ready. Preview it to verify placement, then download.'
        }
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('signed', file?.name)}
        enableResultCompare
        errorTitle="Signing Failed"
        mobileLayout="canvas-first"
        mobileSettingsLabel={
          signMode === 'certificate'
            ? 'Certificate'
            : signMode === 'verify'
              ? 'Verify'
              : 'Signatures'
        }
        mobileSettingsOpen={mobileSettingsOpen}
        onMobileSettingsOpenChange={setMobileSettingsOpen}
        mobileQuickBar={
          <div className="flex flex-col gap-2">
            {modeSwitcher}
            {signMode === 'visual' && (
            <div className="flex items-center gap-2">
              <nav
                aria-label="Field tools"
                data-testid="sign-mobile-quick-bar"
                className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto no-scrollbar py-0.5"
              >
                {fieldTools.map((tool) => {
                  const active = armedTool === tool.id
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectTool(tool.id)}
                      className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'border-accent bg-accent/15 text-accent-text'
                          : 'border-card-border bg-surface text-muted hover:text-foreground'
                      }`}
                    >
                      {tool.icon}
                      <span>{tool.label}</span>
                    </button>
                  )
                })}
              </nav>
              <div
                data-testid="sign-mobile-history-controls"
                className="flex shrink-0 items-center gap-1"
              >
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={!canUndo}
                  aria-label="Undo"
                  className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-card-border bg-surface text-foreground transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Undo2 className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={!canRedo}
                  aria-label="Redo"
                  className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-card-border bg-surface text-foreground transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Redo2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
            )}
            {signMode === 'visual' && selectedField && (
              <div
                role="group"
                aria-label={`${FIELD_LABELS[selectedField.type]} field actions`}
                data-testid="sign-mobile-field-actions"
                className="flex items-center justify-between gap-2 rounded-xl border border-card-border bg-surface px-3 py-2 shadow-sm"
              >
                <span className="truncate text-xs font-medium text-muted">
                  {FIELD_LABELS[selectedField.type]} selected
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={handleEditSelectedFieldMobile}
                    className="inline-flex h-9 min-w-9 cursor-pointer items-center justify-center rounded-full border border-border bg-surface-2 px-3 text-xs font-medium text-foreground transition-colors hover:bg-border/50"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteField(selectedField.id)}
                    className="inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1 rounded-full border border-danger/30 bg-danger-subtle px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        }
        settings={
          <>
            {modeSwitcher}

            {signMode === 'certificate' ? (
              <CertificateSignPanel
                certificateFile={certificateFile}
                onCertificateChange={setCertificateFile}
                passphrase={certPassphrase}
                onPassphraseChange={setCertPassphrase}
                visible={certVisible}
                onVisibleChange={setCertVisible}
                reason={certReason}
                onReasonChange={setCertReason}
                location={certLocation}
                onLocationChange={setCertLocation}
                contactInfo={certContactInfo}
                onContactInfoChange={setCertContactInfo}
                tsaUrl={certTsaUrl}
                onTsaUrlChange={setCertTsaUrl}
                savedLibrary={savedLibrary}
                appearancePreviewUrl={certAppearancePreviewUrl}
                onSelectSavedGraphic={handleSelectCertSavedGraphic}
                onUploadGraphic={handleUploadCertGraphic}
                onClearGraphic={handleClearCertGraphic}
                certError={certError}
                onCertError={setCertError}
              />
            ) : signMode === 'verify' ? (
              <VerifySignaturesPanel
                report={verifyReport}
                loading={verifyLoading}
                error={verifyError}
                onReverify={() => {
                  if (file) void runVerification(file)
                }}
                onSwitchToCertificate={() => setSignMode('certificate')}
              />
            ) : (
              <>
            {verifyReport?.signed && (
              <div
                data-testid="visual-signed-warning"
                className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning-subtle p-3"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
                  <p className="text-xs leading-snug text-foreground">
                    This PDF already has a digital signature. Adding visual overlays rewrites the file and invalidates existing signatures.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSignMode('certificate')}
                  className="inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-accent bg-accent/15 px-2.5 py-1 text-xs font-medium text-accent-text transition-colors hover:bg-accent/20"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Use Digital Certificate instead</span>
                </button>
              </div>
            )}
            {/* 01 — Add fields (desktop sidebar; mobile uses the single-row quick bar above preview) */}
            <div className="hidden lg:flex flex-col gap-3 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 shadow-sm">
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                01 — Add fields
              </h2>
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="Field tools">
                {fieldTools.map((tool) => {
                  const active = armedTool === tool.id
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectTool(tool.id)}
                      className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-2 py-2.5 text-xs font-medium transition-colors cursor-pointer ${
                        active
                          ? 'border-accent bg-accent/15 text-accent-text'
                          : 'border-border bg-surface-2/60 text-muted hover:bg-surface-2 hover:text-foreground'
                      }`}
                    >
                      {tool.icon}
                      <span>{tool.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* 02 — Saved library */}
            <div className="flex flex-col gap-3 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                  02 — Saved library
                </h2>
                <button
                  ref={studioToggleRef}
                  type="button"
                  onClick={() => {
                    if (studioOpen) {
                      setStudioOpen(false)
                    } else {
                      setStudioKind(armedTool === 'initials' ? 'initials' : 'signature')
                      setStudioOpen(true)
                    }
                  }}
                  className="text-xs font-semibold text-accent hover:text-accent-hover transition-colors cursor-pointer"
                >
                  {studioOpen ? 'Cancel' : '+ New'}
                </button>
              </div>

              {studioOpen ? (
                <div className="flex flex-col gap-2.5">
                  <div className="grid grid-cols-2 gap-1 rounded-lg bg-surface-2 p-1" role="group" aria-label="Asset type">
                    {(['signature', 'initials'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        aria-pressed={studioKind === k}
                        onClick={() => setStudioKind(k)}
                        className={`h-8 rounded-md text-xs font-semibold capitalize transition-colors cursor-pointer ${
                          studioKind === k
                            ? 'bg-surface text-foreground shadow-sm ring-1 ring-border'
                            : 'text-muted hover:text-foreground'
                        }`}
                      >
                        {k}
                      </button>
                    ))}
                  </div>
                  <Tabs value={studioTab} onValueChange={setStudioTab}>
                    <TabList className="grid grid-cols-3 gap-1 rounded-lg bg-surface-2 p-1" aria-label="Signature input methods">
                      {(
                        [
                          { id: 'draw', label: 'Draw', icon: Pencil },
                          { id: 'type', label: 'Type', icon: Type },
                          { id: 'upload', label: 'Upload', icon: Upload },
                        ] as const
                      ).map((t) => {
                        const Icon = t.icon
                        const active = studioTab === t.id
                        return (
                          <Tab
                            key={t.id}
                            value={t.id}
                            className={`inline-flex h-8 items-center justify-center gap-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                              active ? 'bg-surface text-foreground shadow-sm ring-1 ring-border' : 'text-muted hover:text-foreground'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t.label}</span>
                          </Tab>
                        )
                      })}
                    </TabList>
                    <TabPanel value="draw" className="focus:outline-none">
                      <DrawStudio
                        kind={studioKind}
                        color={activeColor}
                        onColorChange={setActiveColor}
                        onUse={handleSaveAsset}
                      />
                    </TabPanel>
                    <TabPanel value="type" className="focus:outline-none">
                      <TypeStudio
                        kind={studioKind}
                        color={activeColor}
                        onColorChange={setActiveColor}
                        onUse={handleSaveAsset}
                      />
                    </TabPanel>
                    <TabPanel value="upload" className="focus:outline-none">
                      <UploadStudio
                        kind={studioKind}
                        color={activeColor}
                        onUse={handleSaveAsset}
                      />
                    </TabPanel>
                  </Tabs>
                </div>
              ) : savedLibrary.length > 0 ? (
                <div className="grid grid-cols-2 gap-2">
                  {savedLibrary.map((asset) => {
                    const isArmed = armedTool === asset.kind && armedAssetId === asset.id
                    return (
                      <div key={asset.id} className="group relative">
                        <button
                          type="button"
                          onClick={() => handleSelectSavedAsset(asset)}
                          aria-pressed={isArmed}
                          title={`Click to arm ${asset.label} (${asset.kind})`}
                          className={`w-full rounded-lg border bg-[#F7F6F2] p-2 text-left transition-colors cursor-pointer ${
                            isArmed
                              ? 'border-accent ring-1 ring-accent'
                              : 'border-border hover:border-accent/60'
                          }`}
                        >
                          <div className="flex h-10 items-center justify-center overflow-hidden">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={asset.dataUrl}
                              alt={asset.label}
                              className="max-h-9 max-w-full object-contain"
                            />
                          </div>
                          <span className="mt-1 block truncate text-center text-[10px] font-medium text-neutral-600">
                            {asset.label}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDeleteSavedAsset(asset.id)
                          }}
                          aria-label={`Remove saved ${asset.label}`}
                          className="absolute right-1 top-1 flex h-9 w-9 min-h-9 min-w-9 items-center justify-center rounded-full bg-neutral-900/75 text-white opacity-100 transition-opacity hover:bg-neutral-900 lg:opacity-0 [@media(pointer:coarse)]:opacity-100 lg:group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 cursor-pointer"
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-border bg-background px-3 py-4 text-center">
                  <p className="text-xs text-muted">No saved signatures or initials yet.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setStudioKind('signature')
                      setStudioOpen(true)
                    }}
                    className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-accent hover:text-accent-hover cursor-pointer"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    <span>Create signature or initials</span>
                  </button>
                </div>
              )}
            </div>

            {/* 03 — Selected field */}
            <div
              ref={selectedFieldSectionRef}
              tabIndex={-1}
              data-testid="selected-field-section"
              className="flex flex-col gap-3.5 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 shadow-sm focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                  03 — Selected field
                </h2>
                {selectedField && (
                  <span className="rounded border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-foreground">
                    {FIELD_LABELS[selectedField.type]}
                  </span>
                )}
              </div>

              {selectedField ? (
                <>
                  {(selectedField.type === 'text' || selectedField.type === 'date') && (
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="field-text-input" className="text-xs text-muted">
                        {selectedField.type === 'date' ? 'Date text' : 'Text'}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          ref={fieldTextInputRef}
                          id="field-text-input"
                          type="text"
                          value={selectedField.text ?? ''}
                          onChange={(e) =>
                            updateField(
                              selectedField.id,
                              { text: e.target.value },
                              `text:${selectedField.id}`,
                            )
                          }
                          placeholder={selectedField.type === 'date' ? todayStr : 'Enter text'}
                          maxLength={MAX_TEXT_LENGTH}
                          className="h-9 flex-1 min-w-0 rounded-lg border border-input-border bg-surface-2 px-2.5 text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
                        />
                        {selectedField.type === 'date' && (
                          <button
                            type="button"
                            onClick={() => updateField(selectedField.id, { text: todayStr })}
                            className="h-9 shrink-0 rounded-lg border border-border bg-surface-2 px-2.5 text-xs font-medium text-foreground hover:bg-border/50 cursor-pointer"
                          >
                            Today
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Ink color */}
                  <div className="flex flex-col gap-2">
                    <span className="text-xs text-muted">Ink color</span>
                    <InkSwatches
                      value={selectedField.color}
                      onChange={(hex) => void handleFieldColorChange(selectedField, hex)}
                    />
                  </div>

                  {/* Width or Font size */}
                  {selectedField.type === 'date' || selectedField.type === 'text' ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <label htmlFor="field-fontsize-slider" className="text-muted">Font size</label>
                        <span className="font-mono font-medium tabular-nums text-foreground">
                          {selectedField.fontSize} pt
                        </span>
                      </div>
                      <input
                        id="field-fontsize-slider"
                        type="range"
                        min={8}
                        max={36}
                        step={1}
                        value={selectedField.fontSize}
                        onPointerDown={() => {
                          sliderGestureSeqRef.current += 1
                        }}
                        onChange={(e) =>
                          updateField(
                            selectedField.id,
                            { fontSize: Number(e.target.value) },
                            `slider-font:${selectedField.id}:${sliderGestureSeqRef.current}`,
                          )
                        }
                        className="w-full accent-[var(--accent)] cursor-pointer"
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <label htmlFor="field-width-slider" className="text-muted">
                          {selectedField.type === 'checkmark' ? 'Size' : 'Width'}
                        </label>
                        <span className="font-mono font-medium tabular-nums text-foreground">
                          {selectedField.width.toFixed(selectedField.type === 'checkmark' ? 1 : 0)}%
                        </span>
                      </div>
                      <input
                        id="field-width-slider"
                        type="range"
                        min={selectedField.type === 'checkmark' ? 2 : 6}
                        max={selectedField.type === 'checkmark' ? 15 : 60}
                        step={selectedField.type === 'checkmark' ? 0.5 : 1}
                        value={selectedField.width}
                        onPointerDown={() => {
                          sliderGestureSeqRef.current += 1
                        }}
                        onChange={(e) =>
                          updateField(
                            selectedField.id,
                            { width: Number(e.target.value) },
                            `slider-width:${selectedField.id}:${sliderGestureSeqRef.current}`,
                          )
                        }
                        className="w-full accent-[var(--accent)] cursor-pointer"
                      />
                    </div>
                  )}

                  {/* Position & nudge controls */}
                  <CanvasPositionControls
                    idPrefix="sign-position"
                    targetLabel={FIELD_LABELS[selectedField.type].toLowerCase()}
                    x={selectedField.cx}
                    y={selectedField.cy}
                    onChangeX={(nextX) => updateFieldX(selectedField, nextX)}
                    onChangeY={(nextY) => updateFieldY(selectedField, nextY)}
                    onNudge={nudgeActiveField}
                  />

                  {/* Rotation & Page assignment */}
                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex flex-col gap-1">
                      <label htmlFor="field-rotation-input" className="text-xs text-muted">
                        Rotation (°)
                      </label>
                      <input
                        id="field-rotation-input"
                        type="number"
                        min={-180}
                        max={180}
                        step={1}
                        value={selectedField.rotation}
                        onChange={(e) => {
                          const n = parseFloat(e.target.value)
                          updateField(selectedField.id, {
                            rotation: Number.isNaN(n) ? 0 : clamp(n, -180, 180),
                          })
                        }}
                        className="h-9 w-full rounded-lg border border-input-border bg-surface-2 px-2.5 text-xs font-mono tabular-nums text-foreground focus:border-accent focus:outline-none"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label htmlFor="field-page-input" className="text-xs text-muted">
                        Page
                      </label>
                      <input
                        id="field-page-input"
                        type="number"
                        min={1}
                        max={numPages ?? 1}
                        value={selectedField.page}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10)
                          if (Number.isNaN(n)) return
                          const nextPage = numPages ? clamp(n, 1, numPages) : Math.max(1, n)
                          updateField(selectedField.id, { page: nextPage })
                          setPreviewPage(nextPage)
                        }}
                        className="h-9 w-full rounded-lg border border-input-border bg-surface-2 px-2.5 text-xs font-mono tabular-nums text-foreground focus:border-accent focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Repeat on pages */}
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="repeat-pages-input" className="text-xs text-muted">
                      Repeat on pages
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id="repeat-pages-input"
                        type="text"
                        value={repeatSpec}
                        onChange={(e) => {
                          setRepeatSpec(e.target.value)
                          setRepeatError(null)
                          setRepeatNotice(null)
                        }}
                        placeholder="e.g. 1-3"
                        className="h-9 flex-1 min-w-0 rounded-lg border border-input-border bg-surface-2 px-2.5 text-xs font-mono text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={handleApplyRepeat}
                        disabled={!repeatSpec.trim()}
                        className="h-9 shrink-0 rounded-lg border border-border bg-surface-2 px-3 text-xs font-medium text-foreground hover:bg-border/50 disabled:opacity-40 cursor-pointer transition-colors"
                      >
                        Apply
                      </button>
                    </div>
                    {repeatError && (
                      <p role="alert" className="text-xs text-danger leading-snug">
                        {repeatError}
                      </p>
                    )}
                    {repeatNotice && (
                      <p className="text-xs text-success leading-snug">{repeatNotice}</p>
                    )}
                  </div>

                  {/* Delete field */}
                  <div className="border-t border-border pt-2">
                    <button
                      type="button"
                      onClick={() => handleDeleteField(selectedField.id)}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium text-danger hover:bg-danger-subtle transition-colors cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Delete field</span>
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    <span className="text-xs text-muted">Default ink color</span>
                    <InkSwatches value={activeColor} onChange={setActiveColor} />
                  </div>
                  <p className="text-xs text-muted leading-relaxed">
                    Tap or click anywhere on the page to place a field, or select an existing field to edit its properties.
                  </p>
                </div>
              )}
            </div>

            {/* 04 — Placed fields */}
            <div
              data-testid="placed-fields-section"
              className="flex flex-col gap-2.5 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 shadow-sm"
            >
              <button
                type="button"
                aria-expanded={placedFieldsOpen}
                onClick={() => setPlacedFieldsOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
              >
                <span className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                    04 — Placed fields
                  </span>
                  <span className="rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] font-mono font-medium tabular-nums text-muted">
                    {fields.length}
                  </span>
                </span>
                {placedFieldsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                )}
              </button>

              {placedFieldsOpen && (
                fieldsByPage.length === 0 ? (
                  <p className="text-xs text-muted">No fields placed yet.</p>
                ) : (
                  <div className="flex max-h-96 flex-col gap-3 overflow-y-auto pr-1">
                    {fieldsByPage.map(([pageNum, pageItems]) => {
                      const isCurrentPage = pageNum === previewPage
                      return (
                        <div key={pageNum} className="flex flex-col gap-1">
                          <div
                            className={`px-1 text-[11px] font-semibold ${
                              isCurrentPage ? 'text-accent-text' : 'text-muted'
                            }`}
                          >
                            Page {pageNum} ({pageItems.length})
                          </div>
                          <ul className="flex flex-col gap-1">
                            {pageItems.map((field) => {
                              const isSelected = field.id === selectedFieldId
                              const isEmptyText =
                                field.type === 'text' && !(field.text ?? '').trim()
                              const label = FIELD_LABELS[field.type]
                              const snippet =
                                (field.type === 'date' || field.type === 'text') &&
                                (field.text ?? '').trim()
                                  ? (field.text ?? '').trim()
                                  : null
                              const toolMeta = fieldTools.find((t) => t.id === field.type)
                              return (
                                <li
                                  key={field.id}
                                  className={`group flex items-center gap-1 rounded-lg transition-colors ${
                                    isSelected
                                      ? 'border-l-2 border-accent bg-accent/15'
                                      : 'hover:bg-surface-2/80'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => handleJumpToField(field)}
                                    aria-current={isSelected ? 'true' : undefined}
                                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-xs text-foreground"
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <span
                                        className={`shrink-0 ${
                                          isSelected ? 'text-accent-text' : 'text-muted'
                                        }`}
                                        aria-hidden="true"
                                      >
                                        {toolMeta?.icon}
                                      </span>
                                      <span className="block truncate font-medium">
                                        {snippet ? `${label} · ${snippet}` : label}
                                      </span>
                                    </span>
                                    {isEmptyText && (
                                      <span className="inline-flex shrink-0 items-center gap-1 rounded border border-danger/30 bg-danger-subtle px-1.5 py-0.5 text-[10px] font-semibold text-danger">
                                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                                        <span>Empty text</span>
                                      </span>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteField(field.id)}
                                    aria-label={`Delete ${label} on page ${field.page}`}
                                    title={`Delete ${label}`}
                                    className="mr-1 inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-danger-subtle hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  </button>
                                </li>
                              )
                            })}
                          </ul>
                        </div>
                      )
                    })}
                  </div>
                )
              )}
            </div>
              </>
            )}
          </>
        }
        preview={{
          title: `Placement · ${numPages !== null ? `page ${Math.min(previewPage, numPages)} of ${numPages}` : 'loading…'}`,
          aside: (
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span className="hidden lg:inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={!canUndo}
                  aria-label="Undo"
                  title="Undo (Ctrl+Z)"
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface-2 text-muted transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={!canRedo}
                  aria-label="Redo"
                  title="Redo (Ctrl+Shift+Z)"
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border bg-surface-2 text-muted transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
              </span>
              <button
                type="button"
                onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                disabled={numPages === null || previewPage <= 1}
                aria-label="Previous page"
                className="inline-flex h-9 w-9 sm:h-7 sm:w-auto items-center justify-center gap-1 rounded-md border border-border bg-surface-2 sm:px-2 text-xs font-medium text-muted hover:text-foreground disabled:opacity-40 cursor-pointer transition-colors"
              >
                <ChevronLeft className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                <span className="hidden sm:inline">Previous</span>
              </button>
              <input
                type="number"
                min={1}
                max={numPages ?? 1}
                value={previewPage}
                onChange={(e) => {
                  const n = parseInt(e.target.value, 10)
                  if (Number.isNaN(n)) return
                  setPreviewPage(numPages ? clamp(n, 1, numPages) : Math.max(1, n))
                }}
                aria-label="Preview page number"
                className="h-9 sm:h-7 w-11 sm:w-12 rounded-md border border-input-border bg-surface px-1 text-center text-xs font-mono font-semibold tabular-nums text-foreground focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => setPreviewPage((p) => (numPages ? Math.min(numPages, p + 1) : p + 1))}
                disabled={numPages === null || (numPages !== null && previewPage >= numPages)}
                aria-label="Next page"
                className="inline-flex h-9 w-9 sm:h-7 sm:w-auto items-center justify-center gap-1 rounded-md border border-border bg-surface-2 sm:px-2 text-xs font-medium text-muted hover:text-foreground disabled:opacity-40 cursor-pointer transition-colors"
              >
                <span className="hidden sm:inline">Next</span>
                <ChevronRight className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </button>
            </span>
          ),
          children: (
            <div className="flex flex-col items-center">
              <ScrollableRegion
                variant="pdf"
                aria-label="Signature placement preview"
                className="flex w-full flex-col items-center"
              >
                {docError && isEncrypted && file && !serverPageUrl ? (
                  <div className="flex min-h-[280px] w-full items-center justify-center p-4">
                    <InlinePdfUnlockCard
                      file={file}
                      route="/sign"
                      actionVerb="signing"
                      onUnlocked={handleFileAccepted}
                      onChooseAnotherFile={handleReset}
                    />
                  </div>
                ) : pageError && !serverPageUrl ? (
                  <div className="flex min-h-[280px] flex-col items-center justify-center gap-2 text-center">
                    <AlertTriangle className="h-6 w-6 text-danger" />
                    <p className="text-sm text-muted max-w-[36ch]">{pageError}</p>
                  </div>
                ) : doc || serverPageUrl ? (
                  <div
                    ref={placeRef}
                    data-testid="sign-preview-stage"
                    onClick={(e) => {
                      if (signMode === 'certificate' && certVisible && placeRef.current) {
                        const rect = placeRef.current.getBoundingClientRect()
                        if (rect.width > 0 && rect.height > 0) {
                          const cx = clamp(
                            ((e.clientX - rect.left) / rect.width) * 100,
                            certPlacement.width / 2,
                            100 - certPlacement.width / 2,
                          )
                          const cy = clamp(
                            ((e.clientY - rect.top) / rect.height) * 100,
                            certPlacement.height / 2,
                            100 - certPlacement.height / 2,
                          )
                          setCertPlacement((prev) => ({ ...prev, page: previewPage, cx, cy }))
                        }
                        return
                      }
                      if (signMode === 'visual') {
                        handleStageClick(e)
                      }
                    }}
                    className={`relative w-full max-w-[540px] select-none ${
                      signMode === 'visual' && armedTool ? 'cursor-crosshair' : 'cursor-default'
                    }`}
                    style={{
                      containerType: 'inline-size',
                      ...(pageAspect ? { aspectRatio: `${pageAspect}` } : {}),
                    }}
                  >
                    {serverPageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={serverPageUrl}
                        alt={`PDF page ${previewPage} preview`}
                        onLoad={(e) => {
                          const img = e.currentTarget
                          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                            setPageAspect(img.naturalWidth / img.naturalHeight)
                          }
                        }}
                        className="block h-full w-full rounded-lg border border-card-border bg-background"
                        draggable={false}
                      />
                    ) : (
                      <canvas
                        ref={canvasRef}
                        role="img"
                        aria-label={`PDF page ${previewPage} preview`}
                        className="block h-full w-full rounded-lg border border-card-border bg-background"
                      />
                    )}
                    {pageLoading && (
                      <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-overlay">
                        <span className="animate-pulse-soft text-sm font-medium text-white">Loading page…</span>
                      </div>
                    )}

                    {signMode === 'visual' && pageFields.map((field) => {
                      const isSelected = field.id === selectedFieldId
                      const isImageField = field.type === 'signature' || field.type === 'initials'
                      const isCheckmark = field.type === 'checkmark'
                      const fieldLabel = FIELD_LABELS[field.type]
                      const sizeLabel =
                        field.type === 'date' || field.type === 'text'
                          ? `font size ${field.fontSize} points`
                          : `width ${field.width.toFixed(isCheckmark ? 1 : 0)} percent`

                      return (
                        <div
                          key={field.id}
                          data-testid={`placed-field-${field.type}`}
                          tabIndex={0}
                          role="group"
                          aria-roledescription={`movable ${fieldLabel.toLowerCase()}`}
                          aria-label={`${fieldLabel} field at ${field.cx.toFixed(0)} percent across, ${field.cy.toFixed(0)} percent down, ${sizeLabel}, rotated ${field.rotation} degrees`}
                          onClick={(e) => e.stopPropagation()}
                          onFocus={() => {
                            selectedFieldIdRef.current = field.id
                            setSelectedFieldId(field.id)
                          }}
                          onPointerDown={(e) => {
                            selectedFieldIdRef.current = field.id
                            handleFieldPointerDown(e, field)
                          }}
                          onPointerMove={handleFieldPointerMove}
                          onPointerUp={handlePointerUp}
                          onPointerCancel={handlePointerCancel}
                          onLostPointerCapture={handlePointerCancel}
                          onKeyDown={handleFieldKeyDown}
                          className={`absolute cursor-move touch-none rounded-[2px] focus:outline-none focus-visible:ring-4 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                            isSelected
                              ? 'ring-2 ring-accent bg-accent/5 z-20'
                              : 'ring-1 ring-transparent hover:ring-accent/60 z-10'
                          }`}
                          style={{
                            left: `${field.cx}%`,
                            top: `${field.cy}%`,
                            width: isImageField || isCheckmark ? `${field.width}%` : undefined,
                            aspectRatio: isImageField
                              ? `${field.aspect ?? 2.5}`
                              : isCheckmark
                                ? '1 / 1'
                                : undefined,
                            transform: `translate(-50%, -50%) rotate(${field.rotation}deg)`,
                          }}
                        >
                          {isImageField && field.dataUrl && (
                            /* eslint-disable-next-line @next/next/no-img-element */
                            <img
                              src={field.dataUrl}
                              alt=""
                              className="pointer-events-none block h-full w-full"
                              draggable={false}
                            />
                          )}
                          {(field.type === 'date' || field.type === 'text') && (
                            <span
                              className="pointer-events-none block whitespace-nowrap px-1 py-0.5 font-sans font-medium leading-none"
                              style={{
                                color: field.color,
                                fontSize: `${(field.fontSize / 612) * 100}cqw`,
                              }}
                            >
                              {field.text || (field.type === 'date' ? todayStr : 'Text')}
                            </span>
                          )}
                          {isCheckmark && (
                            <svg
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke={field.color}
                              strokeWidth="3"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              className="pointer-events-none block h-full w-full"
                            >
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          )}
                          {isSelected && (
                            <button
                              type="button"
                              role="slider"
                              aria-valuemin={
                                field.type === 'date' || field.type === 'text'
                                  ? 8
                                  : field.type === 'checkmark'
                                    ? 2
                                    : 6
                              }
                              aria-valuemax={
                                field.type === 'date' || field.type === 'text'
                                  ? 36
                                  : field.type === 'checkmark'
                                    ? 15
                                    : 60
                              }
                              aria-valuenow={
                                field.type === 'date' || field.type === 'text'
                                  ? field.fontSize
                                  : field.width
                              }
                              aria-valuetext={
                                field.type === 'date' || field.type === 'text'
                                  ? `${field.fontSize}pt`
                                  : `${field.width}% of page width`
                              }
                              onClick={(e) => e.stopPropagation()}
                              onPointerDown={(e) => handleResizePointerDown(e, field)}
                              onPointerMove={handleResizePointerMove}
                              onPointerUp={handlePointerUp}
                              onPointerCancel={handlePointerCancel}
                              onLostPointerCapture={handlePointerCancel}
                              onKeyDown={(e) => handleResizeKeyDown(e, field)}
                              aria-label={`Resize ${fieldLabel.toLowerCase()}`}
                              className="absolute -bottom-3 -right-3 h-6 w-6 min-h-6 min-w-6 cursor-nwse-resize touch-none rounded-full border-2 border-white bg-accent shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1"
                            />
                          )}
                        </div>
                      )
                    })}

                    {signMode === 'certificate' && certVisible && (
                      <div
                        data-testid="cert-visible-box"
                        onClick={(e) => e.stopPropagation()}
                        onPointerDown={(e) => handleCertBoxPointerDown(e, 'move')}
                        onPointerMove={handleCertBoxPointerMove}
                        onPointerUp={handleCertBoxPointerUp}
                        onPointerCancel={handleCertBoxPointerUp}
                        className="absolute z-20 flex cursor-move touch-none items-center gap-2 rounded border-2 border-accent bg-accent/15 px-2.5 py-1.5 text-[#1c1b18] shadow-xs"
                        style={{
                          left: `${certPlacement.cx}%`,
                          top: `${certPlacement.cy}%`,
                          width: `${certPlacement.width}%`,
                          height: `${certPlacement.height}%`,
                          transform: 'translate(-50%, -50%)',
                        }}
                      >
                        {certAppearancePreviewUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={certAppearancePreviewUrl}
                            alt=""
                            draggable={false}
                            className="pointer-events-none h-full max-w-[38%] shrink-0 object-contain"
                          />
                        ) : (
                          <Lock className="h-4 w-4 shrink-0 text-[#8a3b1a]" aria-hidden="true" />
                        )}
                        <div className="min-w-0 flex-1 overflow-hidden leading-tight">
                          <div className="truncate text-[10px] font-semibold">
                            Digitally signed by {certSignerLabel}
                          </div>
                          <div className="truncate font-mono text-[9px] tabular-nums text-[#4a463f]">
                            Date: {utcNowLabel}
                          </div>
                          {certReason.trim() && (
                            <div className="truncate text-[9px] text-[#4a463f]">
                              Reason: {certReason.trim()}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          aria-label="Resize digital signature box"
                          onClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => handleCertBoxPointerDown(e, 'resize')}
                          onPointerMove={handleCertBoxPointerMove}
                          onPointerUp={handleCertBoxPointerUp}
                          onPointerCancel={handleCertBoxPointerUp}
                          className="absolute -bottom-2 -right-2 h-4 w-4 cursor-nwse-resize touch-none rounded-sm border border-white bg-accent shadow"
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex min-h-[280px] items-center justify-center">
                    <span className="animate-pulse-soft text-sm text-muted">Rendering page…</span>
                  </div>
                )}
              </ScrollableRegion>
              <p className="mt-2.5 text-center text-xs text-muted">
                {signMode === 'certificate'
                  ? certVisible
                    ? 'Click anywhere on the page or drag the highlighted box to position your visible digital signature.'
                    : 'Invisible signature enabled — the cryptographic signature will be embedded without adding a visual box.'
                  : signMode === 'verify'
                    ? 'Browse pages while reviewing embedded signature details.'
                    : 'Tap or click anywhere on the page to place the selected field. Drag any field, use arrow keys when focused (Shift for 5%, +/− to resize, Delete to remove), or edit the position controls.'}
              </p>
              <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {liveStatus}
              </div>
            </div>
          ),
        }}
      />
  )
}
