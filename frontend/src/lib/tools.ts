import type { ComponentType } from 'react'
import {
  AlignLeft,
  Crop,
  Eye,
  FileCode2,
  FileImage,
  FileOutput,
  FilePenLine,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  GitCompareArrows,
  Globe,
  Grid,
  Hash,
  Highlighter,
  Image as ImageIcon,
  Layers,
  Layers2,
  LayoutGrid,
  Lock,
  Maximize,
  Minimize2,
  PenLine,
  Presentation,
  RefreshCw,
  RotateCw,
  Scissors,
  ScrollText,
  Shrink,
  SlidersHorizontal,
  Table2,
  Type,
  Unlock,
  Workflow,
  Wrench,
} from 'lucide-react'
import { MAX_TOTAL_UPLOAD_BYTES } from '@/lib/limits'

export type ToolSuite = 'pdf' | 'image' | 'office'

export type ToolTone = 'organize' | 'optimize' | 'convert' | 'security'

export type InputCategory = 'pdf' | 'image' | 'docx' | 'pptx' | 'xlsx'

export type ToolCategory = 'pdf' | 'image' | 'office'

export const SUITE_LABELS: Record<ToolSuite, string> = {
  pdf: 'PDF',
  image: 'Image',
  office: 'Office',
}

/** Display badge label for a tool in search results (distinguishes Custom Workflows from standalone PDF tools). */
export function getToolSearchBadgeLabel(tool: Tool): string {
  return tool.href === WORKFLOWS_CHAIN_TOOL.href ? 'Workflow' : SUITE_LABELS[tool.suite]
}

export const TONE_SECTIONS: readonly { tone: ToolTone; label: string }[] = [
  { tone: 'organize', label: 'Organize' },
  { tone: 'optimize', label: 'Optimize' },
  { tone: 'convert', label: 'Convert' },
  { tone: 'security', label: 'Security' },
]

export interface Tool {
  name: string
  description: string
  href: string
  suite: ToolSuite
  tone: ToolTone
  keywords: string[]
  icon: ComponentType<{ className?: string }>
  /** File categories this tool accepts when chained from another tool's output. */
  accepts: readonly InputCategory[]
  /**
   * Optional MIME allowlist when a tool accepts only a subset of its category
   * (e.g. Images to PDF accepts raster formats; standard image tools accept JPG/PNG/WEBP).
   */
  acceptedMimeTypes?: readonly string[]
  /** Lower number = higher priority in the quick-chain bar (1 = highest). */
  chainPriority?: number
  /** Whether the tool accepts a PDF file as input (used to derive post-result chaining targets). */
  acceptsPdf?: boolean
  /** Whether the tool accepts multiple files at once (via batch mode or multi-file workspace). */
  supportsMultiFile?: boolean
}

const STANDARD_IMAGE_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/avif',
] as const
const CONVERT_IMAGE_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'image/gif',
  'image/svg+xml',
] as const
const IMAGES_TO_PDF_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'image/gif',
] as const

export interface HomepageSuite {
  id: ToolCategory
  title: string
  shortLabel: string
  description: string
  href: `/tools?category=${ToolCategory}`
  toolCount: number
  featuredTools: Tool[]
}

/**
 * Top-level Workflows page metadata kept for post-result chaining and unlock return handoff
 * without duplicating Custom Workflows inside navigation tool grids or menus.
 */
const WORKFLOWS_CHAIN_TOOL: Tool = {
  name: 'Custom Workflows',
  description: 'Chain several PDF steps once, then run the whole recipe on a fresh file.',
  href: '/workflows',
  suite: 'pdf',
  tone: 'organize',
  keywords: ['pipeline', 'chain', 'recipe', 'automate', 'batch', 'steps'],
  icon: Workflow,
  accepts: ['pdf'],
  chainPriority: 17,
  acceptsPdf: true,
  supportsMultiFile: true,
}

export const PDF_TOOLS: Tool[] = [
  {
    name: 'Merge PDF',
    description: 'Combine multiple PDF files into one document in seconds.',
    href: '/merge',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['combine', 'join', 'concat', 'append', 'pdf'],
    icon: Layers,
    accepts: ['pdf'],
    chainPriority: 13,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Split PDF',
    description: 'Extract specific page ranges or split every page into separate PDFs.',
    href: '/split',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['extract', 'pages', 'separate', 'divide', 'cut'],
    icon: Scissors,
    accepts: ['pdf'],
    chainPriority: 7,
    acceptsPdf: true,
  },
  {
    name: 'Compress PDF',
    description: 'Reduce PDF file size while maintaining maximum quality.',
    href: '/compress',
    suite: 'pdf',
    tone: 'optimize',
    keywords: ['shrink', 'reduce', 'optimize', 'smaller', 'size', 'ghostscript'],
    icon: Minimize2,
    accepts: ['pdf'],
    chainPriority: 1,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Repair PDF',
    description: 'Recover content and rebuild structure from damaged or corrupt PDF files.',
    href: '/repair',
    suite: 'pdf',
    tone: 'optimize',
    keywords: ['repair', 'fix', 'corrupt', 'recover', 'damaged', 'broken', 'rebuild'],
    icon: Wrench,
    accepts: ['pdf'],
    chainPriority: 19,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'PDF to Images',
    description: 'Convert PDF pages or extract embedded images as PNG, JPG, or WebP.',
    href: '/pdf-to-images',
    suite: 'pdf',
    tone: 'convert',
    keywords: [
      'png',
      'jpg',
      'jpeg',
      'webp',
      'export',
      'extract',
      'embedded',
      'render',
      'raster',
      'picture',
      'photo',
      'photos',
      'diagram',
      'images',
    ],
    icon: ImageIcon,
    accepts: ['pdf'],
    chainPriority: 12,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Images to PDF',
    description: 'Convert PNG, JPG, WebP, HEIC, AVIF, BMP, TIFF, and GIF images into a single PDF document.',
    href: '/images-to-pdf',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif', 'avif', 'iphone', 'bmp', 'tif', 'tiff', 'gif', 'photo', 'picture', 'combine'],
    icon: FileImage,
    accepts: ['image'],
    acceptedMimeTypes: IMAGES_TO_PDF_MIMES,
    chainPriority: 4,
    acceptsPdf: false,
    supportsMultiFile: true,
  },
  {
    name: 'Extract Text',
    description: 'Extract raw text content from your PDF documents instantly.',
    href: '/extract-text',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['txt', 'copy', 'plain text', 'scrape', 'read'],
    icon: AlignLeft,
    accepts: ['pdf'],
    chainPriority: 18,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'PDF to Markdown',
    description: 'Extract headings, tables, lists, and styling into clean Markdown.',
    href: '/pdf-to-markdown',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['md', 'markdown', 'export', 'convert'],
    icon: ScrollText,
    accepts: ['pdf'],
    chainPriority: 14,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Compare PDF',
    description: 'Spot text and visual differences between two versions of a PDF.',
    href: '/compare',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['diff', 'difference', 'changes', 'redline', 'versions'],
    icon: GitCompareArrows,
    accepts: ['pdf'],
    chainPriority: 16,
    acceptsPdf: true,
  },
  {
    name: 'Markdown to PDF',
    description: 'Write or paste Markdown and export a clean, print-ready PDF.',
    href: '/markdown-to-pdf',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['md', 'gfm', 'print', 'export'],
    icon: FileCode2,
    accepts: [],
    acceptsPdf: false,
  },
  {
    name: 'HTML to PDF',
    description: 'Turn sanitized HTML and CSS into a polished PDF document.',
    href: '/html-to-pdf',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['webpage', 'website', 'url', 'css', 'web', 'print', 'export'],
    icon: Globe,
    accepts: [],
    acceptsPdf: false,
  },
  {
    name: 'PDF to Word',
    description: 'Convert PDF pages to editable DOCX, with automatic scan cleanup.',
    href: '/pdf-to-docx',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['docx', 'doc', 'document', 'editable', 'microsoft word'],
    icon: FileText,
    accepts: ['pdf'],
    chainPriority: 11,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'PDF to Excel',
    description: 'Extract PDF tables into editable Excel spreadsheets (.xlsx).',
    href: '/pdf-to-xlsx',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['xlsx', 'xls', 'excel', 'spreadsheet', 'table', 'tables', 'csv', 'extract', 'convert'],
    icon: Table2,
    accepts: ['pdf'],
    chainPriority: 11,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'PDF to PPT',
    description: 'Convert PDF presentations into editable PowerPoint (.pptx) slides.',
    href: '/pdf-to-pptx',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'convert'],
    icon: Presentation,
    accepts: ['pdf'],
    chainPriority: 11,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'True Redact',
    description: 'Permanently remove text, images, form fields, and hidden metadata.',
    href: '/redact',
    suite: 'pdf',
    tone: 'security',
    keywords: ['censor', 'pii', 'blackout', 'privacy', 'sanitize', 'metadata', 'remove'],
    icon: Highlighter,
    accepts: ['pdf'],
    chainPriority: 2,
    acceptsPdf: true,
  },
  {
    name: 'Edit Metadata',
    description: 'Inspect, edit, or permanently scrub hidden PDF properties and active content.',
    href: '/metadata',
    suite: 'pdf',
    tone: 'security',
    keywords: [
      'metadata',
      'properties',
      'exif',
      'xmp',
      'sanitize',
      'scrub',
      'clean',
      'author',
      'title',
      'privacy',
    ],
    icon: SlidersHorizontal,
    accepts: ['pdf'],
    chainPriority: 6,
    acceptsPdf: true,
  },
  {
    name: 'Protect PDF',
    description: 'Add a password to encrypt and secure your PDF document.',
    href: '/protect',
    suite: 'pdf',
    tone: 'security',
    keywords: ['password', 'encrypt', 'lock', 'secure'],
    icon: Lock,
    accepts: ['pdf'],
    chainPriority: 3,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Flatten PDF',
    description: 'Lock filled form fields and annotations into static page content.',
    href: '/flatten',
    suite: 'pdf',
    tone: 'security',
    keywords: ['flatten', 'lock', 'forms', 'acroform', 'annotations', 'comments', 'static', 'bake'],
    icon: Layers2,
    accepts: ['pdf'],
    chainPriority: 7,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Unlock PDF',
    description: 'Remove password protection and security restrictions from your PDF.',
    href: '/unlock',
    suite: 'pdf',
    tone: 'security',
    keywords: ['password', 'decrypt', 'remove password', 'unprotect'],
    icon: Unlock,
    accepts: ['pdf'],
    chainPriority: 15,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Rotate PDF',
    description: 'Rotate individual or all pages inside your PDF document.',
    href: '/rotate',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['turn', 'orientation', 'landscape', 'portrait', 'angle'],
    icon: RotateCw,
    accepts: ['pdf'],
    chainPriority: 9,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Crop PDF',
    description: 'Trim margins and crop pages in your PDF without re-encoding text or vectors.',
    href: '/crop-pdf',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['trim', 'margins', 'cropbox', 'borders', 'cut', 'frame', 'page size', 'scan'],
    icon: Crop,
    accepts: ['pdf'],
    chainPriority: 8,
    acceptsPdf: true,
  },
  {
    name: 'Organize PDF',
    description: 'Rearrange, delete, or reorder pages in your PDF document.',
    href: '/organize',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['reorder', 'rearrange', 'delete pages', 'sort', 'pages'],
    icon: Grid,
    accepts: ['pdf'],
    chainPriority: 8,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Multiple Pages per Sheet',
    description: 'Arrange multiple PDF pages onto one sheet for handouts or printing.',
    href: '/nup',
    suite: 'pdf',
    tone: 'organize',
    keywords: [
      'nup',
      'n-up',
      'pages per sheet',
      'multiple pages',
      'handout',
      'slides',
      'print',
      'grid',
      '2-up',
      '4-up',
      '6-up',
      '9-up',
      '16-up',
    ],
    icon: LayoutGrid,
    accepts: ['pdf'],
    chainPriority: 9,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Watermark PDF',
    description: 'Add a text watermark overlay to every page in your PDF.',
    href: '/watermark',
    suite: 'pdf',
    tone: 'security',
    keywords: ['stamp', 'overlay', 'draft', 'confidential', 'text'],
    icon: Type,
    accepts: ['pdf'],
    chainPriority: 6,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Add Page Numbers',
    description: 'Stamp dynamic page numbers onto your PDF headers or footers.',
    href: '/add-page-numbers',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['pagination', 'header', 'footer', 'number', 'stamp'],
    icon: Hash,
    accepts: ['pdf'],
    chainPriority: 4,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'OCR PDF',
    description: 'Convert scanned PDFs into searchable text, with optional deskew and shadow cleanup.',
    href: '/ocr',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['scan', 'scanned', 'searchable', 'tesseract', 'deskew', 'recognize'],
    icon: Eye,
    accepts: ['pdf'],
    chainPriority: 10,
    acceptsPdf: true,
    supportsMultiFile: true,
  },
  {
    name: 'Sign PDF',
    description: 'Draw, type, or upload a signature and stamp it onto your PDF.',
    href: '/sign',
    suite: 'pdf',
    tone: 'security',
    keywords: ['signature', 'esign', 'autograph', 'initials', 'stamp'],
    icon: PenLine,
    accepts: ['pdf'],
    chainPriority: 5,
    acceptsPdf: true,
  },
  {
    name: 'Edit PDF',
    description:
      'Annotate pages with highlights, shapes, whiteout, images, sticky notes, and ink, and fill interactive PDF forms.',
    href: '/edit',
    suite: 'pdf',
    tone: 'organize',
    keywords: [
      'edit',
      'annotate',
      'highlight',
      'sticky note',
      'comment',
      'shape',
      'arrow',
      'whiteout',
      'image',
      'picture',
      'photo',
      'draw',
      'freehand',
      'ink',
      'text box',
      'form',
      'acroform',
      'fill',
      'markup',
    ],
    icon: FilePenLine,
    accepts: ['pdf'],
    chainPriority: 11,
    acceptsPdf: true,
  },
]

export const IMAGE_TOOLS: Tool[] = [
  {
    name: 'Compress Image',
    description: 'Reduce image file sizes for JPG, PNG, WEBP, HEIC, and AVIF with customizable quality levels.',
    href: '/compress-image',
    suite: 'image',
    tone: 'optimize',
    keywords: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'avif', 'shrink', 'reduce', 'optimize', 'photo'],
    icon: Shrink,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 1,
    supportsMultiFile: true,
  },
  {
    name: 'Resize Image',
    description: 'Resize image dimensions by percentage or specific pixel dimensions.',
    href: '/resize-image',
    suite: 'image',
    tone: 'optimize',
    keywords: ['scale', 'dimensions', 'width', 'height', 'pixels', 'photo', 'heic', 'heif', 'avif'],
    icon: Maximize,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 2,
    supportsMultiFile: true,
  },
  {
    name: 'Crop Image',
    description: 'Crop and trim specific areas of your images interactively.',
    href: '/crop-image',
    suite: 'image',
    tone: 'optimize',
    keywords: ['trim', 'cut', 'frame', 'photo', 'heic', 'heif', 'avif'],
    icon: Crop,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 6,
  },
  {
    name: 'Convert Image',
    description: 'Convert HEIC, AVIF, PNG, JPG, WEBP, BMP, TIFF, GIF, or SVG images between formats.',
    href: '/convert-image',
    suite: 'image',
    tone: 'convert',
    keywords: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif', 'avif', 'iphone', 'bmp', 'tiff', 'gif', 'ico', 'svg', 'format', 'photo'],
    icon: RefreshCw,
    accepts: ['image'],
    acceptedMimeTypes: CONVERT_IMAGE_MIMES,
    chainPriority: 3,
    supportsMultiFile: true,
  },
  {
    name: 'Rotate Image',
    description: 'Rotate, flip, or straighten images by any angle.',
    href: '/rotate-image',
    suite: 'image',
    tone: 'organize',
    keywords: [
      'turn',
      'flip',
      'mirror',
      'straighten',
      'angle',
      'orientation',
      '90',
      '180',
      '270',
      'photo',
      'heic',
      'heif',
      'avif',
    ],
    icon: RotateCw,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 7,
    supportsMultiFile: true,
  },
  {
    name: 'Watermark Image',
    description: 'Add a custom text watermark overlay to your images.',
    href: '/watermark-image',
    suite: 'image',
    tone: 'security',
    keywords: ['stamp', 'overlay', 'copyright', 'text', 'photo', 'heic', 'heif', 'avif'],
    icon: Type,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 5,
    supportsMultiFile: true,
  },
  {
    name: 'Image Metadata',
    description: 'Inspect EXIF, GPS, and camera metadata, or permanently scrub hidden photo data.',
    href: '/image-metadata',
    suite: 'image',
    tone: 'security',
    keywords: [
      'exif',
      'gps',
      'metadata',
      'camera',
      'scrub',
      'privacy',
      'iptc',
      'xmp',
      'location',
      'photo',
      'strip',
      'remove',
      'heic',
      'heif',
      'avif',
    ],
    icon: SlidersHorizontal,
    accepts: ['image'],
    acceptedMimeTypes: STANDARD_IMAGE_MIMES,
    chainPriority: 4,
    supportsMultiFile: true,
  },
]

export const OFFICE_TOOLS: Tool[] = [
  {
    name: 'Merge Word',
    description: 'Combine multiple Word documents (.docx) into a single document.',
    href: '/merge-docx',
    suite: 'office',
    tone: 'organize',
    keywords: ['docx', 'doc', 'word', 'combine', 'join', 'document', 'microsoft word'],
    icon: FilePlus2,
    accepts: ['docx'],
    chainPriority: 3,
    supportsMultiFile: true,
  },
  {
    name: 'Word to PDF',
    description: 'Convert DOCX documents to high-quality PDF files.',
    href: '/docx-to-pdf',
    suite: 'office',
    tone: 'convert',
    keywords: ['docx', 'doc', 'word', 'document', 'microsoft word', 'convert', 'pdf'],
    icon: FileOutput,
    accepts: ['docx'],
    chainPriority: 1,
    supportsMultiFile: true,
  },
  {
    name: 'Word to Images',
    description: 'Convert your Word document pages into PNG or JPG image files.',
    href: '/docx-to-images',
    suite: 'office',
    tone: 'convert',
    keywords: ['docx', 'doc', 'word', 'png', 'jpg', 'jpeg', 'document', 'microsoft word'],
    icon: ImageIcon,
    accepts: ['docx'],
    chainPriority: 2,
    supportsMultiFile: true,
  },
  {
    name: 'Excel to PDF',
    description: 'Convert Excel spreadsheets (.xlsx) into high-quality PDF files.',
    href: '/xlsx-to-pdf',
    suite: 'office',
    tone: 'convert',
    keywords: ['xlsx', 'xls', 'excel', 'spreadsheet', 'workbook', 'sheet', 'convert', 'pdf'],
    icon: FileSpreadsheet,
    accepts: ['xlsx'],
    chainPriority: 1,
    supportsMultiFile: true,
  },
  {
    name: 'PPT to PDF',
    description: 'Convert PowerPoint presentations (.pptx) into high-quality PDF files.',
    href: '/pptx-to-pdf',
    suite: 'office',
    tone: 'convert',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'convert', 'pdf'],
    icon: Presentation,
    accepts: ['pptx'],
    chainPriority: 1,
    supportsMultiFile: true,
  },
  {
    name: 'PPT to Images',
    description: 'Convert PowerPoint slides into clean PNG or JPG images.',
    href: '/pptx-to-images',
    suite: 'office',
    tone: 'convert',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'png', 'jpg'],
    icon: FileImage,
    accepts: ['pptx'],
    chainPriority: 2,
    supportsMultiFile: true,
  },
  {
    name: 'Merge PPT',
    description: 'Combine multiple PowerPoint slide decks (.pptx) into a single presentation.',
    href: '/merge-pptx',
    suite: 'office',
    tone: 'organize',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'combine', 'join'],
    icon: Layers,
    accepts: ['pptx'],
    chainPriority: 3,
    supportsMultiFile: true,
  },
]

/** Flat view over the three sections — the single list code should iterate. */
export const TOOLS: Tool[] = [...PDF_TOOLS, ...IMAGE_TOOLS, ...OFFICE_TOOLS]

/**
 * Default search pool: all standalone catalog tools plus top-level Custom Workflows,
 * kept separate from `TOOLS` so browse grids and catalog parity stay unchanged.
 */
export const SEARCHABLE_TOOLS: Tool[] = [...TOOLS, WORKFLOWS_CHAIN_TOOL]

/** Normalize an internal route by stripping trailing slashes (e.g. `/compress/` -> `/compress`). */
export function normalizeToolRoute(route: string): string {
  return route.trim().replace(/\/+$/, '') || '/'
}

/**
 * Validate a `returnTo` route against the known internal tool catalog, excluding `excludeRoute`
 * (defaults to `/unlock`). Rejects external URLs, protocol-relative paths, query strings,
 * hashes, and unknown routes to prevent open redirects.
 */
export function resolveReturnTool(
  returnTo: string | null | undefined,
  excludeRoute = '/unlock',
): Tool | null {
  if (!returnTo) return null
  const trimmed = returnTo.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\')
  ) {
    return null
  }
  const normalized = normalizeToolRoute(trimmed)
  if (normalized === normalizeToolRoute(excludeRoute)) return null
  if (normalized === WORKFLOWS_CHAIN_TOOL.href) return WORKFLOWS_CHAIN_TOOL
  return TOOLS.find((tool) => tool.href === normalized) ?? null
}

/** Build the `/unlock` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildUnlockHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/unlock')
  if (!tool) return '/unlock'
  return `/unlock?returnTo=${encodeURIComponent(tool.href)}`
}

/** Build the `/repair` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildRepairHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/repair')
  if (!tool) return '/repair'
  return `/repair?returnTo=${encodeURIComponent(tool.href)}`
}

/** Build the `/ocr` handoff URL, attaching `returnTo` only for valid internal tool routes. */
export function buildOcrHandoffHref(returnToRoute: string): string {
  const tool = resolveReturnTool(returnToRoute, '/ocr')
  if (!tool) return '/ocr'
  return `/ocr?returnTo=${encodeURIComponent(tool.href)}`
}

export interface ToolSection {
  tone: ToolTone
  label: string
  tools: Tool[]
}

export type CatalogView = 'all' | ToolSuite

export type SuiteDisplayMode = 'flat' | 'grouped'

export interface SuiteLayout<T extends CatalogView = CatalogView> {
  id: T
  label: string
  displayMode: SuiteDisplayMode
  tools: Tool[]
  sections: ToolSection[]
}

/**
 * Shared presentation mode per catalog view across `/tools`, desktop Tools menu,
 * and mobile drawer. Large/combined views group by task tone; smaller suites stay flat.
 */
export const SUITE_DISPLAY_MODE: Record<CatalogView, SuiteDisplayMode> = {
  all: 'grouped',
  pdf: 'grouped',
  image: 'flat',
  office: 'flat',
}

/**
 * Case-insensitive keyword search across a tool list (defaults to all searchable tools,
 * including Custom Workflows). Multi-word queries are tokenized with AND semantics:
 * every token must match some field, so reordered queries like "word merge" still find Merge Word.
 */
export function searchTools(query: string, tools: Tool[] = SEARCHABLE_TOOLS): Tool[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return tools
  return tools.filter((tool) => {
    const fields = [
      tool.name,
      tool.description,
      tool.suite,
      SUITE_LABELS[tool.suite],
      ...tool.keywords,
    ].map((field) => field.toLowerCase())
    return tokens.every((token) => fields.some((field) => field.includes(token)))
  })
}

/** Group tools into Organize, Optimize, Convert, and Security sections, omitting empty groups. */
export function groupToolsByTone(tools: Tool[]): ToolSection[] {
  return TONE_SECTIONS.map(({ tone, label }) => ({
    tone,
    label,
    tools: tools.filter((tool) => tool.tone === tone),
  })).filter((section) => section.tools.length > 0)
}

function buildSuiteLayout<T extends CatalogView>(id: T, label: string, tools: Tool[]): SuiteLayout<T> {
  const displayMode = SUITE_DISPLAY_MODE[id]
  return {
    id,
    label,
    displayMode,
    tools,
    sections: displayMode === 'grouped' ? groupToolsByTone(tools) : [],
  }
}

const SUITE_LAYOUTS: { [K in CatalogView]: SuiteLayout<K> } = {
  all: buildSuiteLayout('all', 'All', TOOLS),
  pdf: buildSuiteLayout('pdf', SUITE_LABELS.pdf, PDF_TOOLS),
  image: buildSuiteLayout('image', SUITE_LABELS.image, IMAGE_TOOLS),
  office: buildSuiteLayout('office', SUITE_LABELS.office, OFFICE_TOOLS),
}

/** Return the shared layout metadata (display mode, ordered tools, and tone sections) for a catalog view. */
export function getSuiteLayout<T extends CatalogView>(view: T): SuiteLayout<T> {
  return SUITE_LAYOUTS[view]
}

/** Ordered per-suite layout definitions shared by navigation menus. */
export const TOOL_SUITE_LAYOUTS: readonly SuiteLayout<ToolSuite>[] = [
  SUITE_LAYOUTS.pdf,
  SUITE_LAYOUTS.image,
  SUITE_LAYOUTS.office,
]

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const EXTENSION_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.docx': DOCX_MIME,
  '.pptx': PPTX_MIME,
  '.xlsx': XLSX_MIME,
}

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/heic-sequence': 'image/heic',
  'image/x-heic': 'image/heic',
  'image/heif-sequence': 'image/heif',
  'image/x-heif': 'image/heif',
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
      ? (MIME_ALIASES[rawMime] ?? rawMime)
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
  if (normalizedMime === XLSX_MIME) {
    return { category: 'xlsx', mimeType: XLSX_MIME }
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
  const chainablePool = [...TOOLS, WORKFLOWS_CHAIN_TOOL]
  const compatible = chainablePool.filter((tool) => {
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

/**
 * Tools whose backend endpoint enforces the 30 MB aggregate upload cap
 * (`validate_total_size`): merge, images-to-pdf, office merges, sign, compare, workflows.
 * Batch chaining must not silently truncate file sets over the cap for these targets.
 */
export const AGGREGATE_TOOL_HREFS: ReadonlySet<string> = new Set([
  '/merge',
  '/images-to-pdf',
  '/merge-docx',
  '/merge-pptx',
  '/sign',
  '/compare',
  '/workflows',
])

/**
 * Return compatible multi-file next-step tools for a set of files (such as completed batch
 * outputs or unpacked ZIP entries), excluding the current route. Only tools that accept EVERY
 * file in the list and support multi-file input (`supportsMultiFile`) are returned.
 *
 * When `totalBytes` is provided and exceeds the aggregate cap, aggregate tools
 * (`AGGREGATE_TOOL_HREFS`) are excluded — they would silently truncate the set.
 */
export function getBatchChainableTools({
  route = '',
  files,
  totalBytes,
}: {
  route?: string
  files: ReadonlyArray<{ mimeType?: string | null; fileName?: string | null }>
  totalBytes?: number
}): { recommended: Tool[]; all: Tool[] } {
  if (files.length === 0) return { recommended: [], all: [] }

  const detectedFiles = files.map((file) => detectInputFile(file.mimeType, file.fileName))
  if (detectedFiles.some((detected) => detected === null)) {
    return { recommended: [], all: [] }
  }

  const current = route.replace(/\/+$/, '')
  const overAggregateCap = totalBytes !== undefined && totalBytes > MAX_TOTAL_UPLOAD_BYTES
  const chainablePool = [...TOOLS, WORKFLOWS_CHAIN_TOOL]
  const compatible = chainablePool.filter((tool) => {
    if (!tool.supportsMultiFile) return false
    if (tool.href === current) return false
    if (overAggregateCap && AGGREGATE_TOOL_HREFS.has(tool.href)) return false
    return detectedFiles.every((detected) => {
      if (!detected) return false
      if (!tool.accepts.includes(detected.category)) return false
      if (tool.acceptedMimeTypes && !tool.acceptedMimeTypes.includes(detected.mimeType)) {
        return false
      }
      return true
    })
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
  keywords?: readonly string[]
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
 * Derived directly from `PDF_TOOLS` via `acceptsPdf`, so every PDF-accepting tool is reachable
 * and any removed route is caught by the catalog test.
 */
export const CHAIN_TARGETS: ChainTarget[] = [...PDF_TOOLS, WORKFLOWS_CHAIN_TOOL]
  .filter((tool) => tool.acceptsPdf)
  .map((tool) => ({
    label: SHORT_CHAIN_LABELS[tool.href] ?? tool.name,
    name: tool.name,
    href: tool.href,
    tone: tool.tone,
    description: tool.description,
    keywords: tool.keywords,
    icon: tool.icon,
  }))

export const TOOL_COUNT = TOOLS.length

/** PDF export routes surfaced alongside the Office suite on `/tools?category=office`. */
export const OFFICE_RELATED_PDF_EXPORT_HREFS = [
  '/pdf-to-docx',
  '/pdf-to-xlsx',
  '/pdf-to-pptx',
] as const

function pickTools(catalog: Tool[], hrefs: readonly string[]): Tool[] {
  const byHref = new Map(catalog.map((tool) => [tool.href, tool]))
  return hrefs.map((href) => {
    const tool = byHref.get(href)
    if (!tool) {
      throw new Error(`Homepage showcase references unknown tool route: ${href}`)
    }
    return tool
  })
}

export const HOMEPAGE_QUICK_TOOLS: Tool[] = pickTools(TOOLS, [
  '/compress',
  '/merge',
  '/split',
  '/pdf-to-docx',
  '/docx-to-pdf',
  '/compress-image',
])

export const HOMEPAGE_SUITES: HomepageSuite[] = [
  {
    id: 'pdf',
    title: 'PDF Suite',
    shortLabel: 'PDF',
    description: 'Organize, convert, redact, and sign PDFs.',
    href: '/tools?category=pdf',
    toolCount: PDF_TOOLS.length,
    featuredTools: pickTools(PDF_TOOLS, ['/compress', '/merge', '/split', '/pdf-to-docx']),
  },
  {
    id: 'image',
    title: 'Image Suite',
    shortLabel: 'Image',
    description: 'Compress, resize, crop, and convert images.',
    href: '/tools?category=image',
    toolCount: IMAGE_TOOLS.length,
    featuredTools: pickTools(IMAGE_TOOLS, [
      '/compress-image',
      '/resize-image',
      '/crop-image',
      '/convert-image',
    ]),
  },
  {
    id: 'office',
    title: 'Office Suite',
    shortLabel: 'Office',
    description: 'Merge and convert Word, Excel, and PowerPoint files.',
    href: '/tools?category=office',
    toolCount: OFFICE_TOOLS.length,
    featuredTools: pickTools(OFFICE_TOOLS, [
      '/docx-to-pdf',
      '/pptx-to-pdf',
      '/merge-docx',
      '/merge-pptx',
    ]),
  },
]
