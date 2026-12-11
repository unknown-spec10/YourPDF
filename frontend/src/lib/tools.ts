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

export type ToolCategory = 'pdf' | 'image' | 'office'

export interface Tool {
  name: string
  description: string
  href: string
  tone: ToolTone
  icon: ComponentType<{ className?: string }>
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
    tone: 'organize',
    icon: Layers,
  },
  {
    name: 'Custom Workflows',
    description: 'Chain several PDF steps once, then run the whole recipe on a fresh file.',
    href: '/workflows',
    tone: 'organize',
    icon: Workflow,
  },
  {
    name: 'Split PDF',
    description: 'Extract specific page ranges or split every page into separate PDFs.',
    href: '/split',
    tone: 'organize',
    icon: Scissors,
  },
  {
    name: 'Compress PDF',
    description: 'Reduce PDF file size while maintaining maximum quality.',
    href: '/compress',
    tone: 'convert',
    icon: FileSpreadsheet,
  },
  {
    name: 'PDF to Images',
    description: 'Convert PDF pages into clean, high-quality PNG or JPG files.',
    href: '/pdf-to-images',
    tone: 'convert',
    icon: ImageIcon,
  },
  {
    name: 'Images to PDF',
    description: 'Convert PNG, JPG or JPEG images into a single PDF document.',
    href: '/images-to-pdf',
    tone: 'convert',
    icon: FileImage,
  },
  {
    name: 'Extract Text',
    description: 'Extract raw text content from your PDF documents instantly.',
    href: '/extract-text',
    tone: 'convert',
    icon: FileText,
  },
  {
    name: 'PDF to Markdown',
    description: 'Extract headings, tables, lists, and styling into clean Markdown.',
    href: '/pdf-to-markdown',
    tone: 'convert',
    icon: FileText,
  },
  {
    name: 'Compare PDF',
    description: 'Spot text and visual differences between two versions of a PDF.',
    href: '/compare',
    tone: 'security',
    icon: GitCompareArrows,
  },
  {
    name: 'Markdown to PDF',
    description: 'Write or paste Markdown and export a clean, print-ready PDF.',
    href: '/markdown-to-pdf',
    tone: 'convert',
    icon: FileCode2,
  },
  {
    name: 'HTML to PDF',
    description: 'Turn sanitized HTML and CSS into a polished PDF document.',
    href: '/html-to-pdf',
    tone: 'convert',
    icon: Globe,
  },
  {
    name: 'PDF to Word',
    description: 'Convert PDF pages to editable DOCX, with automatic scan cleanup.',
    href: '/pdf-to-docx',
    tone: 'convert',
    icon: FileText,
  },
  {
    name: 'Word to PDF',
    description: 'Convert DOCX documents to high-quality PDF files.',
    href: '/docx-to-pdf',
    tone: 'convert',
    icon: File,
  },
  {
    name: 'True Redact',
    description: 'Permanently remove text, images, widgets, and hidden metadata.',
    href: '/redact',
    tone: 'security',
    icon: Highlighter,
  },
  {
    name: 'Protect PDF',
    description: 'Add a password to encrypt and secure your PDF document.',
    href: '/protect',
    tone: 'security',
    icon: Lock,
  },
  {
    name: 'Unlock PDF',
    description: 'Remove password protection and security restrictions from your PDF.',
    href: '/unlock',
    tone: 'security',
    icon: Unlock,
  },
  {
    name: 'Rotate PDF',
    description: 'Rotate individual or all pages inside your PDF document.',
    href: '/rotate',
    tone: 'organize',
    icon: RotateCw,
  },
  {
    name: 'Organize PDF',
    description: 'Rearrange, delete, or reorder pages in your PDF document.',
    href: '/organize',
    tone: 'organize',
    icon: Grid,
  },
  {
    name: 'Watermark PDF',
    description: 'Add a text watermark overlay to every page in your PDF.',
    href: '/watermark',
    tone: 'security',
    icon: Type,
  },
  {
    name: 'Add Page Numbers',
    description: 'Stamp dynamic page numbers onto your PDF headers or footers.',
    href: '/add-page-numbers',
    tone: 'organize',
    icon: Hash,
  },
  {
    name: 'OCR PDF',
    description: 'Convert scanned PDFs into searchable text, with optional deskew and shadow cleanup.',
    href: '/ocr',
    tone: 'convert',
    icon: Eye,
  },
  {
    name: 'Sign PDF',
    description: 'Draw, type, or upload a signature and stamp it onto your PDF.',
    href: '/sign',
    tone: 'security',
    icon: PenLine,
  },
]

export const IMAGE_TOOLS: Tool[] = [
  {
    name: 'Compress Image',
    description: 'Reduce image file sizes for JPG, PNG, and WEBP with customizable quality levels.',
    href: '/compress-image',
    tone: 'convert',
    icon: FileSpreadsheet,
  },
  {
    name: 'Resize Image',
    description: 'Resize image dimensions by percentage or specific pixel dimensions.',
    href: '/resize-image',
    tone: 'convert',
    icon: Maximize,
  },
  {
    name: 'Crop Image',
    description: 'Crop and trim specific areas of your images interactively.',
    href: '/crop-image',
    tone: 'convert',
    icon: Crop,
  },
  {
    name: 'Convert Image',
    description: 'Convert images to PNG, JPG, WEBP, BMP, or TIFF formats.',
    href: '/convert-image',
    tone: 'convert',
    icon: RefreshCw,
  },
  {
    name: 'Rotate Image',
    description: 'Rotate images by 90, 180, or 270 degrees.',
    href: '/rotate-image',
    tone: 'organize',
    icon: RotateCw,
  },
  {
    name: 'Watermark Image',
    description: 'Add a custom text watermark overlay to your images.',
    href: '/watermark-image',
    tone: 'security',
    icon: Type,
  },
]

export const OFFICE_TOOLS: Tool[] = [
  {
    name: 'Merge Word',
    description: 'Combine multiple Word documents (.docx) into a single document.',
    href: '/merge-docx',
    tone: 'organize',
    icon: FileText,
  },
  {
    name: 'Word to Images',
    description: 'Convert your Word document pages into PNG or JPG image files.',
    href: '/docx-to-images',
    tone: 'convert',
    icon: ImageIcon,
  },
  {
    name: 'PPT to PDF',
    description: 'Convert PowerPoint presentations (.pptx) into high-quality PDF files.',
    href: '/pptx-to-pdf',
    tone: 'convert',
    icon: File,
  },
  {
    name: 'PPT to Images',
    description: 'Convert PowerPoint slides into clean PNG or JPG images.',
    href: '/pptx-to-images',
    tone: 'convert',
    icon: FileImage,
  },
  {
    name: 'Merge PPT',
    description: 'Combine multiple PowerPoint slide decks (.pptx) into a single presentation.',
    href: '/merge-pptx',
    tone: 'organize',
    icon: Layers,
  },
]

/** Flat view over the three sections — the single list code should iterate. */
export const TOOLS: Tool[] = [...PDF_TOOLS, ...IMAGE_TOOLS, ...OFFICE_TOOLS]

/**
 * The "continue with this file" chain offered after a PDF result.
 *
 * Lives in the catalog, not in `ToolShell`, so adding or removing a chainable tool is a data
 * change and a removed route is caught by the catalog test.
 */
export const CHAIN_TARGETS = [
  { label: 'Compress', href: '/compress' },
  { label: 'Redact', href: '/redact' },
  { label: 'Protect', href: '/protect' },
  { label: 'Add page numbers', href: '/add-page-numbers' },
] as const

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
