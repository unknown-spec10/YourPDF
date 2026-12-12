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

export type ToolSuite = 'pdf' | 'image' | 'office'

export type ToolTone = 'organize' | 'convert' | 'security'

export type ToolCategory = 'pdf' | 'image' | 'office'

export const SUITE_LABELS: Record<ToolSuite, string> = {
  pdf: 'PDF',
  image: 'Image',
  office: 'Office',
}

export const TONE_SECTIONS: readonly { tone: ToolTone; label: string }[] = [
  { tone: 'organize', label: 'Organize' },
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
  /** Whether the tool accepts a PDF file as input (used to derive post-result chaining targets). */
  acceptsPdf?: boolean
}

export interface HomepageSuite {
  id: ToolCategory
  title: string
  shortLabel: string
  description: string
  href: `/tools?category=${ToolCategory}`
  toolCount: number
  featuredTools: Tool[]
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
    acceptsPdf: true,
  },
  {
    name: 'Custom Workflows',
    description: 'Chain several PDF steps once, then run the whole recipe on a fresh file.',
    href: '/workflows',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['pipeline', 'chain', 'recipe', 'automate', 'batch', 'steps'],
    icon: Workflow,
    acceptsPdf: true,
  },
  {
    name: 'Split PDF',
    description: 'Extract specific page ranges or split every page into separate PDFs.',
    href: '/split',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['extract', 'pages', 'separate', 'divide', 'cut'],
    icon: Scissors,
    acceptsPdf: true,
  },
  {
    name: 'Compress PDF',
    description: 'Reduce PDF file size while maintaining maximum quality.',
    href: '/compress',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['shrink', 'reduce', 'optimize', 'smaller', 'size', 'ghostscript'],
    icon: FileSpreadsheet,
    acceptsPdf: true,
  },
  {
    name: 'PDF to Images',
    description: 'Convert PDF pages into clean, high-quality PNG or JPG files.',
    href: '/pdf-to-images',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['png', 'jpg', 'jpeg', 'export', 'render', 'raster', 'picture'],
    icon: ImageIcon,
    acceptsPdf: true,
  },
  {
    name: 'Images to PDF',
    description: 'Convert PNG, JPG or JPEG images into a single PDF document.',
    href: '/images-to-pdf',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['png', 'jpg', 'jpeg', 'photo', 'picture', 'combine'],
    icon: FileImage,
    acceptsPdf: false,
  },
  {
    name: 'Extract Text',
    description: 'Extract raw text content from your PDF documents instantly.',
    href: '/extract-text',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['txt', 'copy', 'plain text', 'scrape', 'read'],
    icon: FileText,
    acceptsPdf: true,
  },
  {
    name: 'PDF to Markdown',
    description: 'Extract headings, tables, lists, and styling into clean Markdown.',
    href: '/pdf-to-markdown',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['md', 'markdown', 'export', 'convert'],
    icon: FileText,
    acceptsPdf: true,
  },
  {
    name: 'Compare PDF',
    description: 'Spot text and visual differences between two versions of a PDF.',
    href: '/compare',
    suite: 'pdf',
    tone: 'security',
    keywords: ['diff', 'difference', 'changes', 'redline', 'versions'],
    icon: GitCompareArrows,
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
    acceptsPdf: false,
  },
  {
    name: 'HTML to PDF',
    description: 'Turn sanitized HTML and CSS into a polished PDF document.',
    href: '/html-to-pdf',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['webpage', 'css', 'web', 'print', 'export'],
    icon: Globe,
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
    acceptsPdf: true,
  },
  {
    name: 'True Redact',
    description: 'Permanently remove text, images, form fields, and hidden metadata.',
    href: '/redact',
    suite: 'pdf',
    tone: 'security',
    keywords: ['censor', 'pii', 'blackout', 'privacy', 'sanitize', 'metadata', 'remove'],
    icon: Highlighter,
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
    acceptsPdf: true,
  },
  {
    name: 'Unlock PDF',
    description: 'Remove password protection and security restrictions from your PDF.',
    href: '/unlock',
    suite: 'pdf',
    tone: 'security',
    keywords: ['password', 'decrypt', 'remove password', 'unprotect'],
    icon: Unlock,
    acceptsPdf: true,
  },
  {
    name: 'Rotate PDF',
    description: 'Rotate individual or all pages inside your PDF document.',
    href: '/rotate',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['turn', 'orientation', 'landscape', 'portrait', 'angle'],
    icon: RotateCw,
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
    acceptsPdf: true,
  },
  {
    name: 'Watermark PDF',
    description: 'Add a text watermark overlay to every page in your PDF.',
    href: '/watermark',
    suite: 'pdf',
    tone: 'security',
    keywords: ['stamp', 'overlay', 'draft', 'confidential', 'text'],
    icon: Type,
    acceptsPdf: true,
  },
  {
    name: 'Add Page Numbers',
    description: 'Stamp dynamic page numbers onto your PDF headers or footers.',
    href: '/add-page-numbers',
    suite: 'pdf',
    tone: 'organize',
    keywords: ['pagination', 'header', 'footer', 'number', 'stamp'],
    icon: Hash,
    acceptsPdf: true,
  },
  {
    name: 'OCR PDF',
    description: 'Convert scanned PDFs into searchable text, with optional deskew and shadow cleanup.',
    href: '/ocr',
    suite: 'pdf',
    tone: 'convert',
    keywords: ['scan', 'scanned', 'searchable', 'tesseract', 'deskew', 'recognize'],
    icon: Eye,
    acceptsPdf: true,
  },
  {
    name: 'Sign PDF',
    description: 'Draw, type, or upload a signature and stamp it onto your PDF.',
    href: '/sign',
    suite: 'pdf',
    tone: 'security',
    keywords: ['signature', 'esign', 'autograph', 'initials', 'stamp'],
    icon: PenLine,
    acceptsPdf: true,
  },
]

export const IMAGE_TOOLS: Tool[] = [
  {
    name: 'Compress Image',
    description: 'Reduce image file sizes for JPG, PNG, and WEBP with customizable quality levels.',
    href: '/compress-image',
    suite: 'image',
    tone: 'convert',
    keywords: ['jpg', 'jpeg', 'png', 'webp', 'shrink', 'reduce', 'optimize', 'photo'],
    icon: FileSpreadsheet,
  },
  {
    name: 'Resize Image',
    description: 'Resize image dimensions by percentage or specific pixel dimensions.',
    href: '/resize-image',
    suite: 'image',
    tone: 'convert',
    keywords: ['scale', 'dimensions', 'width', 'height', 'pixels', 'photo'],
    icon: Maximize,
  },
  {
    name: 'Crop Image',
    description: 'Crop and trim specific areas of your images interactively.',
    href: '/crop-image',
    suite: 'image',
    tone: 'convert',
    keywords: ['trim', 'cut', 'frame', 'photo'],
    icon: Crop,
  },
  {
    name: 'Convert Image',
    description: 'Convert images to PNG, JPG, WEBP, BMP, or TIFF formats.',
    href: '/convert-image',
    suite: 'image',
    tone: 'convert',
    keywords: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'format', 'photo'],
    icon: RefreshCw,
  },
  {
    name: 'Rotate Image',
    description: 'Rotate images by 90, 180, or 270 degrees.',
    href: '/rotate-image',
    suite: 'image',
    tone: 'organize',
    keywords: ['turn', 'flip', 'orientation', '90', '180', '270', 'photo'],
    icon: RotateCw,
  },
  {
    name: 'Watermark Image',
    description: 'Add a custom text watermark overlay to your images.',
    href: '/watermark-image',
    suite: 'image',
    tone: 'security',
    keywords: ['stamp', 'overlay', 'copyright', 'text', 'photo'],
    icon: Type,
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
    icon: FileText,
  },
  {
    name: 'Word to PDF',
    description: 'Convert DOCX documents to high-quality PDF files.',
    href: '/docx-to-pdf',
    suite: 'office',
    tone: 'convert',
    keywords: ['docx', 'doc', 'word', 'document', 'microsoft word', 'convert', 'pdf'],
    icon: File,
  },
  {
    name: 'Word to Images',
    description: 'Convert your Word document pages into PNG or JPG image files.',
    href: '/docx-to-images',
    suite: 'office',
    tone: 'convert',
    keywords: ['docx', 'doc', 'word', 'png', 'jpg', 'jpeg', 'document', 'microsoft word'],
    icon: ImageIcon,
  },
  {
    name: 'PPT to PDF',
    description: 'Convert PowerPoint presentations (.pptx) into high-quality PDF files.',
    href: '/pptx-to-pdf',
    suite: 'office',
    tone: 'convert',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'convert', 'pdf'],
    icon: File,
  },
  {
    name: 'PPT to Images',
    description: 'Convert PowerPoint slides into clean PNG or JPG images.',
    href: '/pptx-to-images',
    suite: 'office',
    tone: 'convert',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'png', 'jpg'],
    icon: FileImage,
  },
  {
    name: 'Merge PPT',
    description: 'Combine multiple PowerPoint slide decks (.pptx) into a single presentation.',
    href: '/merge-pptx',
    suite: 'office',
    tone: 'organize',
    keywords: ['pptx', 'ppt', 'powerpoint', 'slides', 'presentation', 'deck', 'combine', 'join'],
    icon: Layers,
  },
]

/** Flat view over the three sections — the single list code should iterate. */
export const TOOLS: Tool[] = [...PDF_TOOLS, ...IMAGE_TOOLS, ...OFFICE_TOOLS]

export interface ChainTarget {
  label: string
  name: string
  href: string
  tone: ToolTone
  description: string
  icon: ComponentType<{ className?: string }>
}

/** Priority order for the 4 quick-action buttons in ChainBar. */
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

export interface ToolSection {
  tone: ToolTone
  label: string
  tools: Tool[]
}

/**
 * Case-insensitive keyword search across a tool list (defaults to all tools).
 * Multi-word queries are tokenized with AND semantics: every token must match
 * some field, so reordered queries like "word merge" still find Merge Word.
 */
export function searchTools(query: string, tools: Tool[] = TOOLS): Tool[] {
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

/** Group tools into Organize, Convert, and Security sections, omitting empty groups. */
export function groupToolsByTone(tools: Tool[]): ToolSection[] {
  return TONE_SECTIONS.map(({ tone, label }) => ({
    tone,
    label,
    tools: tools.filter((tool) => tool.tone === tone),
  })).filter((section) => section.tools.length > 0)
}

/**
 * The "continue with this file" chain offered after a PDF result.
 *
 * Derived directly from `PDF_TOOLS` via `acceptsPdf`, so every PDF-accepting tool is reachable
 * and any removed route is caught by the catalog test.
 */
export const CHAIN_TARGETS: ChainTarget[] = PDF_TOOLS.filter((tool) => tool.acceptsPdf).map(
  (tool) => ({
    label: SHORT_CHAIN_LABELS[tool.href] ?? tool.name,
    name: tool.name,
    href: tool.href,
    tone: tool.tone,
    description: tool.description,
    icon: tool.icon,
  }),
)

export const TOOL_COUNT = TOOLS.length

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

export const HOMEPAGE_SUITES: HomepageSuite[] = [
  {
    id: 'pdf',
    title: 'PDF Suite',
    shortLabel: 'PDF',
    description: 'Organize, convert, redact, and sign PDFs.',
    href: '/tools?category=pdf',
    toolCount: PDF_TOOLS.length,
    featuredTools: pickTools(PDF_TOOLS, ['/merge', '/redact', '/sign', '/compare']),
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
    description: 'Merge and convert Word and PowerPoint files.',
    href: '/tools?category=office',
    toolCount: OFFICE_TOOLS.length,
    featuredTools: pickTools(OFFICE_TOOLS, [
      '/merge-docx',
      '/pptx-to-pdf',
      '/docx-to-images',
      '/merge-pptx',
    ]),
  },
]
