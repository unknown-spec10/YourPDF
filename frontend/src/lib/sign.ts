import { parsePageSpec } from '@/lib/pageRanges'

export type FieldType = 'signature' | 'initials' | 'date' | 'text' | 'checkmark'
export type AssetKind = 'signature' | 'initials'

export const INK_COLORS = [
  { id: 'black', label: 'Black ink', hex: '#111827' },
  { id: 'navy', label: 'Navy blue ink', hex: '#1E3A8A' },
  { id: 'crimson', label: 'Crimson red ink', hex: '#B91C1C' },
] as const

export type InkColorHex = (typeof INK_COLORS)[number]['hex']

export const DEFAULT_INK_COLOR: InkColorHex = '#1E3A8A'
export const LEGACY_STORAGE_KEY = 'yourpdf.signature'
export const LIBRARY_STORAGE_KEY = 'yourpdf.signatures.v2'
export const MAX_SAVED_ASSETS = 10
export const MAX_PLACEMENTS = 100
export const MAX_UNIQUE_ASSETS = 10
export const MAX_TEXT_LENGTH = 200

export interface SavedAsset {
  id: string
  kind: AssetKind
  label: string
  dataUrl: string
  aspect: number
  color: InkColorHex
}

export interface SignField {
  id: string
  type: FieldType
  page: number
  cx: number
  cy: number
  width: number
  fontSize: number
  rotation: number
  color: InkColorHex
  text?: string
  dataUrl?: string
  aspect?: number
  assetId?: string
}

export interface PlacementPayload {
  type: FieldType
  page: number
  cx: number
  cy: number
  rotation: number
  color: InkColorHex
  width?: number
  font_size?: number
  text?: string
  asset_index?: number
}

export function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`
}

export function isInkColor(value: unknown): value is InkColorHex {
  return typeof value === 'string' && INK_COLORS.some((c) => c.hex === value)
}

export function loadSavedLibrary(): SavedAsset[] {
  try {
    const raw = localStorage.getItem(LIBRARY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid: SavedAsset[] = []
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        (item.kind === 'signature' || item.kind === 'initials') &&
        typeof item.dataUrl === 'string' &&
        item.dataUrl.startsWith('data:image/') &&
        typeof item.aspect === 'number' &&
        Number.isFinite(item.aspect) &&
        item.aspect > 0
      ) {
        valid.push({
          id: item.id,
          kind: item.kind,
          label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.kind === 'initials' ? 'Initials' : 'Signature',
          dataUrl: item.dataUrl,
          aspect: item.aspect,
          color: isInkColor(item.color) ? item.color : '#111827',
        })
      }
      if (valid.length >= MAX_SAVED_ASSETS) break
    }
    return valid
  } catch {
    return []
  }
}

export function saveSavedLibrary(assets: SavedAsset[]): void {
  try {
    localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(assets.slice(0, MAX_SAVED_ASSETS)))
  } catch {
    // quota / private browsing mode: still works in memory for this session
  }
}

export function readLegacySignature(): string | null {
  try {
    const stored = localStorage.getItem(LEGACY_STORAGE_KEY)
    if (stored && stored.startsWith('data:image/')) return stored
  } catch {
    // ignore
  }
  return null
}

export function clearLegacySignature(): void {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // ignore
  }
}

export function dataURLToBlob(dataUrl: string): Blob {
  const [head, b64] = dataUrl.split(',')
  const mime = /data:(.*?);/.exec(head)?.[1] ?? 'image/png'
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  const num = parseInt(clean, 16)
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255]
}

/**
 * Recolors all visible pixels of a transparent signature/initials PNG to `hexColor`
 * while preserving alpha transparency.
 */
export function tintImageDataUrl(dataUrl: string, hexColor: InkColorHex): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const c = document.createElement('canvas')
        c.width = img.naturalWidth || 1
        c.height = img.naturalHeight || 1
        const ctx = c.getContext('2d')
        if (!ctx) {
          resolve(dataUrl)
          return
        }
        ctx.drawImage(img, 0, 0)
        const imageData = ctx.getImageData(0, 0, c.width, c.height)
        const px = imageData.data
        const [r, g, b] = hexToRgb(hexColor)
        for (let i = 0; i < px.length; i += 4) {
          if (px[i + 3] > 0) {
            px[i] = r
            px[i + 1] = g
            px[i + 2] = b
          }
        }
        ctx.putImageData(imageData, 0, 0)
        resolve(c.toDataURL('image/png'))
      } catch {
        resolve(dataUrl)
      }
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

export interface RepeatResult {
  fields: SignField[]
  added: number
  error: string | null
}

/**
 * Duplicate `targetField` onto every page specified by `spec` (except its current page)
 * as independent, unlinked copies. Uses `parsePageSpec` so reversed ranges like `5-2`
 * are rejected consistently with the backend.
 */
export function repeatFieldOnPages(
  fields: SignField[],
  targetField: SignField,
  spec: string,
  numPages: number | null,
): RepeatResult {
  // Client-only expansion (never sent to a backend parser): keep accepting `-3` as before.
  const parsed = parsePageSpec(spec, numPages ?? undefined, { allowOpenStart: true })
  if (!parsed.valid) {
    return {
      fields,
      added: 0,
      error: parsed.error ?? 'Invalid page range.',
    }
  }

  const uniquePages = Array.from(new Set(parsed.pages)).filter((p) => p !== targetField.page)
  if (uniquePages.length === 0) {
    return {
      fields,
      added: 0,
      error: `Field is already on page ${targetField.page}. Enter additional pages (e.g. 1-${numPages ?? 3}).`,
    }
  }

  if (fields.length + uniquePages.length > MAX_PLACEMENTS) {
    return {
      fields,
      added: 0,
      error: `Repeating onto ${uniquePages.length} pages would exceed the ${MAX_PLACEMENTS}-field limit.`,
    }
  }

  const copies: SignField[] = uniquePages.map((page) => ({
    ...targetField,
    id: createId(targetField.type),
    page,
  }))

  return {
    fields: [...fields, ...copies],
    added: copies.length,
    error: null,
  }
}

export function buildSignFormData(file: File, fields: SignField[]): FormData {
  if (fields.length === 0) {
    throw new Error('Place at least one field on the PDF before signing.')
  }
  if (fields.length > MAX_PLACEMENTS) {
    throw new Error(`Maximum ${MAX_PLACEMENTS} fields per signing request.`)
  }

  const assetIndexByDataUrl = new Map<string, number>()
  const uniqueAssetDataUrls: string[] = []
  const placements: PlacementPayload[] = []

  for (const field of fields) {
    const base: PlacementPayload = {
      type: field.type,
      page: field.page,
      cx: Number(field.cx.toFixed(3)),
      cy: Number(field.cy.toFixed(3)),
      rotation: Number(field.rotation.toFixed(2)),
      color: field.color,
    }

    if (field.type === 'signature' || field.type === 'initials') {
      if (!field.dataUrl) {
        throw new Error(`Missing image data for ${field.type} field on page ${field.page}.`)
      }
      let idx = assetIndexByDataUrl.get(field.dataUrl)
      if (idx === undefined) {
        if (uniqueAssetDataUrls.length >= MAX_UNIQUE_ASSETS) {
          throw new Error(`Maximum ${MAX_UNIQUE_ASSETS} unique signature/initials images per request.`)
        }
        idx = uniqueAssetDataUrls.length
        assetIndexByDataUrl.set(field.dataUrl, idx)
        uniqueAssetDataUrls.push(field.dataUrl)
      }
      placements.push({
        ...base,
        asset_index: idx,
        width: Number(field.width.toFixed(2)),
      })
    } else if (field.type === 'date' || field.type === 'text') {
      const text = (field.text ?? '').trim()
      if (field.type === 'text' && !text) {
        throw new Error(`Text field on page ${field.page} cannot be empty.`)
      }
      placements.push({
        ...base,
        text,
        font_size: Number(field.fontSize.toFixed(2)),
      })
    } else if (field.type === 'checkmark') {
      placements.push({
        ...base,
        width: Number(field.width.toFixed(2)),
      })
    }
  }

  const formData = new FormData()
  formData.append('file', file)
  formData.append('placements', JSON.stringify(placements))
  uniqueAssetDataUrls.forEach((dataUrl, idx) => {
    formData.append('assets', dataURLToBlob(dataUrl), `asset_${idx}.png`)
  })
  return formData
}
