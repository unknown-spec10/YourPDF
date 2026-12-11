import type { ComponentType } from 'react'
import {
  Crop,
  Eye,
  File,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  GitCompareArrows,
  Globe,
  Grid,
  Hash,
  Highlighter,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize,
  PenLine,
  RefreshCw,
  RotateCw,
  Scissors,
  Type,
  Unlock,
  Workflow,
} from 'lucide-react'

export type ToolTone = 'organize' | 'convert' | 'security'

export type InputCategory = 'pdf' | 'image' | 'docx' | 'pptx'

export interface Tool {
  name: string
  description: string
  href: string
  tone: ToolTone
  icon: ComponentType<{ className?: string }>
  /** File categories this tool accepts when chained from another tool's output. */
  accepts: readonly InputCategory[]
  /**
   * Optional MIME allowlist when a tool accepts only a subset of its category
   * (e.g. Images to PDF accepts PNG/JPEG only; standard image tools accept JPG/PNG/WEBP).
   */
  acceptedMimeTypes?: readonly string[]
  /** Lower number = higher priority in the quick-chain bar (1 = highest). */
  chainPriority?: number
}

const STANDARD_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const
const CONVERT_IMAGE_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'image/gif',
  'image/svg+xml',
] as const
const IMAGES_TO_PDF_MIMES = ['image/png', 'image/jpeg'] as const

export const PDF_TOOLS: Tool[] = [
  {
    name: 'Merge PDF',
    description: 'Combine multiple PDF files into one document in seconds.',
    href: '/merge',
    tone: 'organize',
    icon: Layers,
    accepts: ['pdf'],
    chainPriority: 13,
  },
  {
    name: 'Custom Workflows',
    description: 'Chain several PDF steps once, then run the whole recipe on a fresh file.',
    href: '/workflows',
    tone: 'organize',
    icon: Workflow,
    accepts: ['pdf'],
    chainPriority: 17,
  },
  {
    name: 'Split PDF',
    description: 'Extract specific page ranges or split every page into separate PDFs.',
    href: '/split',
    tone: 'organize',
    icon: Scissors,
    accepts: ['pdf'],
    chainPriority: 7,
  },
  {
    name: 'Compress PDF',
    description: 'Reduce PDF file size while maintaining maximum quality.',
    href: '/compress',
    tone: 'convert',
    icon: FileSpreadsheet,
    accepts: ['pdf'],
    chainPriority: 1,
  },
  {
    name: 'PDF to Images',
    description: 'Convert PDF pages into clean, high-quality PNG or JPG files.',
    href: '/pdf-to-images',
    tone: 'convert',
    icon: ImageIcon,
    accepts: ['pdf'],
    chainPriority: 12,
  },
  {
    name: 'Images to PDF',
    description: 'Convert PNG, JPG or JPEG images into a single PDF document.',
    href: '/images-to-pdf',
    tone: 'convert',
    icon: FileImage,
    accepts: ['image'],
    acceptedMimeTypes: IMAGES_TO_PDF_MIMES,
    chainPriority: 4,
  },
  {
    name: 'Extract Text',
    description: 'Extract raw text content from your PDF documents instantly.',
    href: '/extract-text',
    tone: 'convert',
    icon: FileText,
    accepts: ['pdf'],
    chainPriority: 18,
  },
  {
    name: 'PDF to Markdown',
    description: 'Extract headings, tables, lists, and styling into clean Markdown.',
    href: '/pdf-to-markdown',
    tone: 'convert',
    icon: FileText,
    accepts: ['pdf'],
    chainPriority: 14,
  },
  {
    name: 'Compare PDF',
    description: 'Spot text and visual differences between two versions of a PDF.',
    href: '/compare',
    tone: 'security',
    icon: GitCompareArrows,
    accepts: ['pdf'],
    chainPriority: 16,
  },
  {
    name: 'Markdown to PDF',
    description: 'Write or paste Markdown and export a clean, print-ready PDF.',
    href: '/markdown-to-pdf',
    tone: 'convert',
    icon: FileCode2,
    accepts: [],
  },
  {
    name: 'HTML to PDF',
    description: 'Turn sanitized HTML and CSS into a polished PDF document.',
    href: '/html-to-pdf',
    tone: 'convert',
    icon: Globe,
    accepts: [],
  },
  {
    name: 'PDF to Word',
    description: 'Convert PDF pages to editable DOCX, with automatic scan cleanup.',
    href: '/pdf-to-docx',
    tone: 'convert',
    icon: FileText,
    accepts: ['pdf'],
    chainPriority: 11,
  },
  {
    name: 'Word to PDF',
    description: 'Convert DOCX documents to high-quality PDF files.',
    href: '/docx-to-pdf',
    tone: 'convert',
    icon: File,
    accepts: ['docx'],
    chainPriority: 1,
  },
  {
    name: 'True Redact',
    description: 'Permanently remove text, images, widgets, and hidden metadata.',
    href: '/redact',
    tone: 'security',
    icon: Highlighter,
    accepts: ['pdf'],
    chainPriority: 2,
  },
  {
    name: 'Protect PDF',
    description: 'Add a password to encrypt and secure your PDF document.',
    href: '/protect',
    tone: 'security',
    icon: Lock,
    accepts: ['pdf'],
    chainPriority: 3,
  },
  {
    name: 'Unlock PDF',
    description: 'Remove password protection and security restrictions from your PDF.',
    href: '/unlock',
    tone: 'security',
    icon: Unlock,
    accepts: ['pdf'],
    chainPriority: 15,
  },
  {
    name: 'Rotate PDF',
    description: 'Rotate individual or all pages inside your PDF document.',
    href: '/rotate',
    tone: 'organize',
    icon: RotateCw,
    accepts: ['pdf'],
    chainPriority: 9,
  },
  {
    name: 'Organize PDF',
    description: 'Rearrange, delete, or reorder pages in your PDF document.',
    href: '/organize',
    tone: 'organize',
    icon: Grid,
    accepts: ['pdf'],
    chainPriority: 8,
  },
  {
    name: 'Watermark PDF',
    description: 'Add a text watermark overlay to every page in your PDF.',
    href: '/watermark',
    tone: 'security',
    icon: Type,
    accepts: ['pdf'],
    chainPriority: 6,
  },
  {
    name: 'Add Page Numbers',
    description: 'Stamp dynamic page numbers onto your PDF headers or footers.',
    href: '/add-page-numbers',
    tone: 'organize',
    icon: Hash,
    accepts: ['pdf'],
    chainPriority: 4,
  },
  {
    name: 'OCR PDF',
    description: 'Convert scanned PDFs into searchable text, with optional deskew and shadow cleanup.',
    href: '/ocr',
    tone: 'convert',
    icon: Eye,
    accepts: ['pdf'],
    chainPriority: 10,
  },
  {
    name: 'Sign PDF',
    description: 'Draw, type, or upload a signature and stamp it onto your PDF.',
    href: '/sign',
    tone: 'security',
    icon: PenLine,
    accepts: ['pdf'],
    chainPriority: 5,
  },
]

export const IMAGE_TOOLS: Tool[] = [
  {
    name: 'Compress Image',
    description: 'Reduce image file sizes for JPG, PNG, and WEBP with customizable quality levels.',
    href: '/compress-image',
    tone: 'convert',
    icon: FileSpreadsheet,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 1,
  },
  {
    name: 'Resize Image',
    description: 'Resize image dimensions by percentage or specific pixel dimensions.',
    href: '/resize-image',
    tone: 'convert',
    icon: Maximize,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 2,
  },
  {
    name: 'Crop Image',
    description: 'Crop and trim specific areas of your images interactively.',
    href: '/crop-image',
    tone: 'convert',
    icon: Crop,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 6,
  },
  {
    name: 'Convert Image',
    description: 'Convert images to PNG, JPG, WEBP, BMP, or TIFF formats.',
    href: '/convert-image',
    tone: 'convert',
    icon: RefreshCw,
    accepts: ['image'],
    acceptedMimeTypes: CONVERT_IMAGE_MIMES,
    chainPriority: 3,
  },
  {
    name: 'Rotate Image',
    description: 'Rotate images by 90, 180, or 270 degrees.',
    href: '/rotate-image',
    tone: 'organize',
    icon: RotateCw,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 7,
  },
  {
    name: 'Watermark Image',
    description: 'Add a custom text watermark overlay to your images.',
    href: '/watermark-image',
    tone: 'security',
    icon: Type,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 5,
  },
]

export const OFFICE_TOOLS: Tool[] = [
  {
    name: 'Merge Word',
    description: 'Combine multiple Word documents (.docx) into a single document.',
    href: '/merge-docx',
    tone: 'organize',
    icon: FileText,
    accepts: ['docx'],
    chainPriority: 3,
  },
  {
    name: 'Word to Images',
    description: 'Convert your Word document pages into PNG or JPG image files.',
    href: '/docx-to-images',
    tone: 'convert',
    icon: ImageIcon,
    accepts: ['docx'],
    chainPriority: 2,
  },
  {
    name: 'PPT to PDF',
    description: 'Convert PowerPoint presentations (.pptx) into high-quality PDF files.',
    href: '/pptx-to-pdf',
    tone: 'convert',
    icon: File,
    accepts: ['pptx'],
    chainPriority: 1,
  },
  {
    name: 'PPT to Images',
    description: 'Convert PowerPoint slides into clean PNG or JPG images.',
    href: '/pptx-to-images',
    tone: 'convert',
    icon: FileImage,
    accepts: ['pptx'],
    chainPriority: 2,
  },
  {
    name: 'Merge PPT',
    description: 'Combine multiple PowerPoint slide decks (.pptx) into a single presentation.',
    href: '/merge-pptx',
    tone: 'organize',
    icon: Layers,
    accepts: ['pptx'],
    chainPriority: 3,
  },
]

/** Flat view over the three sections — the single list code should iterate. */
export const TOOLS: Tool[] = [...PDF_TOOLS, ...IMAGE_TOOLS, ...OFFICE_TOOLS]

export const TOOL_COUNT = TOOLS.length

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

const EXTENSION_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.docx': DOCX_MIME,
  '.pptx': PPTX_MIME,
}

export function detectInputFile(
  mimeType?: string | null,
  fileName?: string | null,
): { category: InputCategory; mimeType: string } | null {
  const rawMime = (mimeType ?? '').split(';')[0].trim().toLowerCase()
  const dot = fileName ? fileName.lastIndexOf('.') : -1
  const ext = dot >= 0 && fileName ? fileName.slice(dot).toLowerCase() : ''

  if (ext === '.zip' || rawMime === 'application/zip') return null

  const normalizedMime =
    rawMime && rawMime !== 'application/octet-stream'
      ? rawMime === 'image/jpg'
        ? 'image/jpeg'
        : rawMime
      : (EXTENSION_TO_MIME[ext] ?? '')

  if (normalizedMime === 'application/pdf') {
    return { category: 'pdf', mimeType: 'application/pdf' }
  }
  if (normalizedMime.startsWith('image/')) {
    return { category: 'image', mimeType: normalizedMime }
  }
  if (normalizedMime === DOCX_MIME) {
    return { category: 'docx', mimeType: DOCX_MIME }
  }
  if (normalizedMime === PPTX_MIME) {
    return { category: 'pptx', mimeType: PPTX_MIME }
  }
  return null
}

/**
 * Return compatible next-step tools for a result file, excluding the current route.
 * `recommended` holds up to four high-frequency quick-chain targets; `all` holds every
 * compatible tool in the catalog sorted by chain priority.
 */
export function getChainableTools({
  route = '',
  mimeType,
  fileName,
}: {
  route?: string
  mimeType?: string | null
  fileName?: string | null
}): { recommended: Tool[]; all: Tool[] } {
  let detected = detectInputFile(mimeType, fileName)
  if (!detected && route.replace(/\/+$/, '') === '/workflows') {
    // Workflow completion always produces result.pdf; callers there pass only
    // route/busyTarget/onChain, so chaining must not silently vanish.
    detected = { category: 'pdf', mimeType: 'application/pdf' }
  }
  if (!detected) return { recommended: [], all: [] }

  const current = route.replace(/\/+$/, '')
  const compatible = TOOLS.filter((tool) => {
    if (tool.href === current) return false
    if (!tool.accepts.includes(detected.category)) return false
    if (tool.acceptedMimeTypes && !tool.acceptedMimeTypes.includes(detected.mimeType)) {
      return false
    }
    return true
  }).sort((a, b) => (a.chainPriority ?? 999) - (b.chainPriority ?? 999))

  return {
    recommended: compatible.slice(0, 4),
    all: compatible,
  }
}

export interface ChainTarget {
  label: string
  name: string
  href: string
  tone: ToolTone
  description: string
  icon: Tool['icon']
}

export const QUICK_CHAIN_HREFS = [
  '/compress',
  '/redact',
  '/protect',
  '/add-page-numbers',
  '/sign',
] as const

const SHORT_CHAIN_LABELS: Record<string, string> = {
  '/compress': 'Compress',
  '/redact': 'Redact',
  '/protect': 'Protect',
  '/add-page-numbers': 'Page Numbers',
  '/sign': 'Sign',
}

/**
 * The "continue with this file" chain offered after a PDF result.
 *
 * Derived directly from `PDF_TOOLS` via `accepts`, so every PDF-accepting tool is reachable
 * and any removed route is caught by the catalog test. Kept alongside
 * `getChainableTools` (the MIME/category-aware resolver) because earlier callers
 * (#59's ChainBar) import this shape — deleting it breaks them at compile time.
 */
export const CHAIN_TARGETS: ChainTarget[] = PDF_TOOLS.filter((tool) =>
  tool.accepts.includes('pdf'),
).map((tool) => ({
  label: SHORT_CHAIN_LABELS[tool.href] ?? tool.name,
  name: tool.name,
  href: tool.href,
  tone: tool.tone,
  description: tool.description,
  icon: tool.icon,
}))
