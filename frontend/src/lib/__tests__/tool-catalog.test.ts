import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  CHAIN_TARGETS,
  HOMEPAGE_QUICK_TOOLS,
  HOMEPAGE_SUITES,
  IMAGE_TOOLS,
  OFFICE_RELATED_PDF_EXPORT_HREFS,
  OFFICE_TOOLS,
  PDF_TOOLS,
  SEARCHABLE_TOOLS,
  SUITE_DISPLAY_MODE,
  TOOL_COUNT,
  TOOL_SUITE_LAYOUTS,
  TOOLS,
  getBatchChainableTools,
  getChainableTools,
  getSuiteLayout,
  getToolSearchBadgeLabel,
  groupToolsByTone,
  searchTools,
} from '@/lib/tools'
import {
  KNOWN_TOOL_ROUTE_NAMES,
  KNOWN_TOOL_ROUTES,
  resolveReturnTool,
} from '@/lib/toolRoutes'

/**
 * The tool catalog and the App Router are two hand-maintained lists of the same thing.
 *
 * A tool card pointing at a route that no longer exists is a 404 on the home page; a page with
 * no card is unreachable. Both happen silently, so they are compared here instead.
 */

const APP_DIR = join(process.cwd(), 'src', 'app')

/** Routes that are real but are not standalone catalog tool cards. */
const NON_TOOL_ROUTES = new Set(['tools', 'how-it-works', 'workflows'])

function pageRoutes(): string[] {
  return readdirSync(APP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      try {
        readFileSync(join(APP_DIR, entry.name, 'page.tsx'), 'utf8')
        return true
      } catch {
        return false
      }
    })
    .map((entry) => `/${entry.name}`)
    .sort()
}

function catalogHrefs(): string[] {
  return TOOLS.map((tool) => tool.href).sort()
}

describe('tool catalog', () => {
  it('every card points at a page that exists', () => {
    const routes = new Set(pageRoutes())
    const dangling = catalogHrefs().filter((href) => !routes.has(href))

    expect(dangling).toEqual([])
  })

  it('every tool page has a card', () => {
    const hrefs = new Set(catalogHrefs())
    const unlisted = pageRoutes().filter(
      (route) => !hrefs.has(route) && !NON_TOOL_ROUTES.has(route.slice(1)),
    )

    expect(unlisted).toEqual([])
  })

  it('hrefs are unique', () => {
    const hrefs = catalogHrefs()

    expect(new Set(hrefs).size).toBe(hrefs.length)
  })

  it('keeps KNOWN_TOOL_ROUTES in exact parity with TOOLS and excludes /workflows', () => {
    expect([...KNOWN_TOOL_ROUTES].sort()).toEqual(catalogHrefs())
    expect(KNOWN_TOOL_ROUTES).not.toContain('/workflows')
  })

  it('keeps KNOWN_TOOL_ROUTE_NAMES in exact parity with TOOLS and resolves /workflows', () => {
    const expectedByHref = Object.fromEntries(TOOLS.map((tool) => [tool.href, tool.name]))
    expect(KNOWN_TOOL_ROUTE_NAMES).toEqual(expectedByHref)
    expect('/workflows' in KNOWN_TOOL_ROUTE_NAMES).toBe(false)
    expect(resolveReturnTool('/workflows')).toEqual({
      href: '/workflows',
      name: 'Custom Workflows',
    })
  })

  it('every chainable tool route resolves to a real tool page', () => {
    const routes = new Set(pageRoutes())
    const samples = [
      { mimeType: 'application/pdf', fileName: 'report.pdf' },
      { mimeType: 'image/png', fileName: 'photo.png' },
      { mimeType: 'image/webp', fileName: 'photo.webp' },
      { mimeType: 'image/bmp', fileName: 'photo.bmp' },
      {
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileName: 'doc.docx',
      },
      {
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        fileName: 'deck.pptx',
      },
      {
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        fileName: 'budget.xlsx',
      },
    ]

    for (const sample of samples) {
      const { recommended, all } = getChainableTools(sample)
      expect(all.length).toBeGreaterThan(0)
      expect(recommended.length).toBeLessThanOrEqual(4)
      const dangling = all.map((tool) => tool.href).filter((href) => !routes.has(href))
      expect(dangling).toEqual([])
    }

    // Respect MIME compatibility: WEBP, BMP, TIFF, and GIF all chain into Images to PDF
    const webpTools = getChainableTools({ mimeType: 'image/webp', fileName: 'photo.webp' }).all
    expect(webpTools.some((t) => t.href === '/images-to-pdf')).toBe(true)
    expect(webpTools.some((t) => t.href === '/compress-image')).toBe(true)

    // BMP, TIFF, and GIF are offered to Images to PDF and Convert Image
    for (const sample of [
      { mimeType: 'image/bmp', fileName: 'photo.bmp' },
      { mimeType: 'image/tiff', fileName: 'scan.tiff' },
      { mimeType: 'image/gif', fileName: 'anim.gif' },
    ]) {
      const chained = getChainableTools(sample).all
      expect(chained.map((t) => t.href)).toEqual(['/convert-image', '/images-to-pdf'])
    }

    // HEIC, HEIF, and AVIF chain into all seven image and Images-to-PDF tools (even by extension)
    for (const sample of [
      { mimeType: 'image/heic', fileName: 'iphone.heic' },
      { mimeType: '', fileName: 'iphone.heic' },
      { mimeType: 'image/heif', fileName: 'photo.heif' },
      { mimeType: 'image/avif', fileName: 'hero.avif' },
    ]) {
      const chained = getChainableTools(sample).all
      const hrefs = chained.map((t) => t.href)
      expect(hrefs).toContain('/convert-image')
      expect(hrefs).toContain('/images-to-pdf')
      expect(hrefs).toContain('/compress-image')
      expect(hrefs).toContain('/resize-image')
      expect(hrefs).toContain('/crop-image')
      expect(hrefs).toContain('/rotate-image')
      expect(hrefs).toContain('/watermark-image')
    }
  })

  it('chain targets cover all 28 PDF-accepting tools and exclude non-PDF inputs', () => {
    const hrefs = new Set(CHAIN_TARGETS.map((target) => target.href))

    expect(CHAIN_TARGETS).toHaveLength(28)
    expect(hrefs.has('/bookmarks')).toBe(true)
    expect(hrefs.has('/nup')).toBe(true)
    expect(hrefs.has('/resize-pdf')).toBe(true)
    expect(hrefs.has('/pdf-to-xlsx')).toBe(true)
    expect(hrefs.has('/pdf-to-pptx')).toBe(true)
    expect(hrefs.has('/images-to-pdf')).toBe(false)
    expect(hrefs.has('/markdown-to-pdf')).toBe(false)
    expect(hrefs.has('/html-to-pdf')).toBe(false)
    expect(hrefs.has('/docx-to-pdf')).toBe(false)
    expect(hrefs.has('/repair')).toBe(true)
    expect(hrefs.has('/crop-pdf')).toBe(true)
    expect(hrefs.has('/flatten')).toBe(true)
    expect(hrefs.has('/sign')).toBe(true)
    expect(hrefs.has('/edit')).toBe(true)
    expect(hrefs.has('/redact')).toBe(true)
    expect(hrefs.has('/metadata')).toBe(true)
    expect(hrefs.has('/workflows')).toBe(true)
  })

  it('every tool has explicit suite matching its catalog list and non-empty keywords', () => {
    expect(TOOL_COUNT).toBe(TOOLS.length)
    expect(PDF_TOOLS.every((tool) => tool.suite === 'pdf')).toBe(true)
    expect(IMAGE_TOOLS.every((tool) => tool.suite === 'image')).toBe(true)
    expect(OFFICE_TOOLS.every((tool) => tool.suite === 'office')).toBe(true)
    expect(TOOLS.every((tool) => tool.keywords.length > 0)).toBe(true)
  })

  it('assigns Word to PDF and PPT to PDF to the same suite consistently', () => {
    const wordToPdf = TOOLS.find((tool) => tool.href === '/docx-to-pdf')
    const pptToPdf = TOOLS.find((tool) => tool.href === '/pptx-to-pdf')

    expect(wordToPdf).toBeDefined()
    expect(pptToPdf).toBeDefined()
    expect(wordToPdf?.suite).toBe('office')
    expect(pptToPdf?.suite).toBe('office')
  })

  it('searches across all suites including format synonyms', () => {
    const names = (query: string) => searchTools(query).map((tool) => tool.name)

    expect(names('ppt')).toContain('PPT to PDF')
    expect(names('pptx')).toContain('PPT to PDF')
    expect(names('powerpoint')).toContain('PPT to PDF')
    expect(names('word')).toContain('Word to PDF')
    expect(names('docx')).toContain('Word to PDF')
    expect(names('excel')).toEqual(expect.arrayContaining(['Excel to PDF', 'PDF to Excel']))
    expect(names('xlsx')).toEqual(expect.arrayContaining(['Excel to PDF', 'PDF to Excel']))
    expect(names('spreadsheet')).toEqual(expect.arrayContaining(['Excel to PDF', 'PDF to Excel']))
    expect(names('pdf to ppt')).toContain('PDF to PPT')
    expect(names('resize')).toContain('Resize Image')
    expect(names('resize')).toContain('Resize PDF Pages')
    expect(names('a4')).toContain('Resize PDF Pages')
    expect(names('standardize')).toContain('Resize PDF Pages')
    expect(names('crop')).toContain('Crop Image')
    expect(names('heic')).toContain('Convert Image')
    expect(names('heic')).toContain('Images to PDF')
    expect(names('avif')).toContain('Compress Image')
    expect(names('merge word')).toContain('Merge Word')
    // Tokenized AND semantics: token order does not matter, every token must match.
    expect(names('word merge')).toContain('Merge Word')
    expect(names('pdf word')).toContain('Word to PDF')
    expect(names('merge word')).not.toContain('Word to PDF')
<    expect(names('extract images')).toContain('PDF to Images')
    expect(names('extract embedded images')).toContain('PDF to Images')
    expect(names('extract photos')).toContain('PDF to Images')
    expect(names('pdf to webp')).toContain('PDF to Images')
    expect(names('webp')).toContain('PDF to Images')
    expect(names('extract')).toEqual(
      expect.arrayContaining(['PDF to Images', 'Extract Text', 'Split PDF']),
    )
    // Custom Workflows and HTML to PDF natural keyword discovery
    expect(SEARCHABLE_TOOLS).toHaveLength(TOOLS.length + 1)
    expect(names('workflow')).toContain('Custom Workflows')
    expect(names('pipeline')).toContain('Custom Workflows')
    expect(names('url')).toContain('HTML to PDF')
    expect(names('website')).toContain('HTML to PDF')
    expect(names('repair')).toContain('Repair PDF')
    expect(names('corrupt')).toContain('Repair PDF')
    expect(names('recover')).toContain('Repair PDF')
    expect(names('fix')).toContain('Repair PDF')
  })

  it('groups tools into Organize, Optimize, Convert, and Security sections without empty groups', () => {
    const allGrouped = groupToolsByTone(TOOLS)
    expect(allGrouped.map((section) => section.label)).toEqual([
      'Organize',
      'Optimize',
      'Convert',
      'Security',
    ])
    expect(allGrouped.reduce((sum, section) => sum + section.tools.length, 0)).toBe(TOOL_COUNT)

    const pdfGrouped = groupToolsByTone(PDF_TOOLS)
    expect(pdfGrouped.map((section) => section.label)).toEqual([
      'Organize',
      'Optimize',
      'Convert',
      'Security',
    ])
    expect(TOOLS.find((tool) => tool.href === '/compress')?.tone).toBe('optimize')
    expect(TOOLS.find((tool) => tool.href === '/repair')?.tone).toBe('optimize')
    expect(TOOLS.find((tool) => tool.href === '/compress-image')?.tone).toBe('optimize')
    expect(TOOLS.find((tool) => tool.href === '/resize-image')?.tone).toBe('optimize')
    expect(TOOLS.find((tool) => tool.href === '/crop-image')?.tone).toBe('optimize')
    expect(TOOLS.find((tool) => tool.href === '/compare')?.tone).toBe('organize')

    const officeGrouped = groupToolsByTone(OFFICE_TOOLS)
    expect(officeGrouped.map((section) => section.label)).toEqual(['Organize', 'Convert'])
  })

  it('assigns a distinct icon to every tool within each suite', () => {
    for (const suiteTools of [PDF_TOOLS, IMAGE_TOOLS, OFFICE_TOOLS]) {
      const icons = suiteTools.map((tool) => tool.icon)
      expect(new Set(icons).size).toBe(suiteTools.length)
    }
  })

  it('exposes the six quick-task hero tools and rebalanced homepage suites', () => {
    expect(HOMEPAGE_QUICK_TOOLS.map((tool) => tool.href)).toEqual([
      '/compress',
      '/merge',
      '/split',
      '/pdf-to-docx',
      '/docx-to-pdf',
      '/compress-image',
    ])

    const pdfSuite = HOMEPAGE_SUITES.find((suite) => suite.id === 'pdf')
    const officeSuite = HOMEPAGE_SUITES.find((suite) => suite.id === 'office')
    expect(pdfSuite?.featuredTools.map((tool) => tool.href)).toEqual([
      '/compress',
      '/merge',
      '/split',
      '/pdf-to-docx',
    ])
    expect(officeSuite?.featuredTools.map((tool) => tool.href)).toEqual([
      '/docx-to-pdf',
      '/pptx-to-pdf',
      '/merge-docx',
      '/merge-pptx',
    ])
  })

  it('homepage showcase links resolve to valid catalog entries and real App Router pages', () => {
    const routes = new Set(pageRoutes())
    const catalogByHref = new Map(TOOLS.map((tool) => [tool.href, tool]))

    expect(HOMEPAGE_SUITES.map((suite) => suite.id)).toEqual(['pdf', 'image', 'office'])
    expect(HOMEPAGE_SUITES.reduce((sum, suite) => sum + suite.toolCount, 0)).toBe(TOOL_COUNT)

    const expectedCounts = {
      pdf: PDF_TOOLS.length,
      image: IMAGE_TOOLS.length,
      office: OFFICE_TOOLS.length,
    }

    for (const suite of HOMEPAGE_SUITES) {
      expect(suite.toolCount).toBe(expectedCounts[suite.id])
      expect(suite.featuredTools.length).toBeGreaterThan(0)
      expect(suite.featuredTools.length).toBeLessThanOrEqual(4)
      expect(suite.href).toBe(`/tools?category=${suite.id}`)
      expect(routes.has('/tools')).toBe(true)

      for (const tool of suite.featuredTools) {
        expect(catalogByHref.get(tool.href)).toEqual(tool)
        expect(routes.has(tool.href)).toBe(true)
      }
    }
  })

  it('getBatchChainableTools intersects compatible multi-file tools and excludes single-file tools and current route', () => {
    const pdfTargets = getBatchChainableTools({
      route: '/split',
      files: [
        { mimeType: 'application/pdf', fileName: 'part-1.pdf' },
        { mimeType: 'application/pdf', fileName: 'part-2.pdf' },
      ],
    })
    const pdfHrefs = pdfTargets.all.map((tool) => tool.href)
    expect(pdfHrefs).toContain('/compress')
    expect(pdfHrefs).toContain('/merge')
    expect(pdfHrefs).toContain('/protect')
    expect(pdfHrefs).toContain('/organize')
    expect(pdfHrefs).toContain('/workflows')
    // Single-file-only PDF tools and current route are excluded
    expect(pdfHrefs).not.toContain('/split')
    expect(pdfHrefs).not.toContain('/sign')
    expect(pdfHrefs).not.toContain('/redact')
    expect(pdfHrefs).not.toContain('/compare')

    // /workflows is excluded when it is already the current route
    const fromWorkflows = getBatchChainableTools({
      route: '/workflows',
      files: [
        { mimeType: 'application/pdf', fileName: 'part-1.pdf' },
        { mimeType: 'application/pdf', fileName: 'part-2.pdf' },
      ],
    }).all.map((tool) => tool.href)
    expect(fromWorkflows).not.toContain('/workflows')
    expect(fromWorkflows).toContain('/merge')

    // Mixed PNG + BMP intersects to Convert Image and Images to PDF only
    const mixedImages = getBatchChainableTools({
      route: '/pdf-to-images',
      files: [
        { mimeType: 'image/png', fileName: 'page-1.png' },
        { mimeType: 'image/bmp', fileName: 'page-2.bmp' },
      ],
    })
    expect(mixedImages.all.map((tool) => tool.href)).toEqual(['/convert-image', '/images-to-pdf'])

    // Incompatible PDF + PNG yields empty intersection
    expect(
      getBatchChainableTools({
        route: '/compress',
        files: [
          { mimeType: 'application/pdf', fileName: 'a.pdf' },
          { mimeType: 'image/png', fileName: 'b.png' },
        ],
      }).all,
    ).toEqual([])

    // Any undetectable file (e.g. .zip) yields empty intersection
    expect(
      getBatchChainableTools({
        route: '/pdf-to-images',
        files: [{ mimeType: 'application/zip', fileName: 'images.zip' }],
      }).all,
    ).toEqual([])

    // Over the 30 MB aggregate cap, aggregate targets (merge, images-to-pdf, workflows, ...)
    // drop out while per-file batch tools remain; at the cap they stay.
    const pdfPair = [
      { mimeType: 'application/pdf', fileName: 'part-1.pdf' },
      { mimeType: 'application/pdf', fileName: 'part-2.pdf' },
    ]
    const overCapHrefs = getBatchChainableTools({
      route: '/split',
      files: pdfPair,
      totalBytes: 31 * 1024 * 1024,
    }).all.map((tool) => tool.href)
    expect(overCapHrefs).not.toContain('/merge')
    expect(overCapHrefs).not.toContain('/workflows')
    expect(overCapHrefs).toContain('/compress')

    const atCapHrefs = getBatchChainableTools({
      route: '/split',
      files: pdfPair,
      totalBytes: 30 * 1024 * 1024,
    }).all.map((tool) => tool.href)
    expect(atCapHrefs).toContain('/merge')
    expect(atCapHrefs).toContain('/workflows')
  })

  it('exposes Office related PDF exports including PDF to Word and badges Custom Workflows as Workflow', () => {
    expect(OFFICE_RELATED_PDF_EXPORT_HREFS).toEqual([
      '/pdf-to-docx',
      '/pdf-to-xlsx',
      '/pdf-to-pptx',
    ])

    const pdfHrefs = new Set(PDF_TOOLS.map((tool) => tool.href))
    for (const href of OFFICE_RELATED_PDF_EXPORT_HREFS) {
      expect(pdfHrefs.has(href)).toBe(true)
    }

    const workflowsTool = SEARCHABLE_TOOLS.find((tool) => tool.href === '/workflows')
    expect(workflowsTool).toBeDefined()
    expect(getToolSearchBadgeLabel(workflowsTool!)).toBe('Workflow')
    expect(getToolSearchBadgeLabel(PDF_TOOLS[0])).toBe('PDF')
    expect(getToolSearchBadgeLabel(IMAGE_TOOLS[0])).toBe('Image')
    expect(getToolSearchBadgeLabel(OFFICE_TOOLS[0])).toBe('Office')
  })

  it('exposes shared suite display modes and layout helpers for browse surfaces', () => {
    expect(SUITE_DISPLAY_MODE).toEqual({
      all: 'grouped',
      pdf: 'grouped',
      image: 'flat',
      office: 'flat',
    })

    const allLayout = getSuiteLayout('all')
    expect(allLayout.displayMode).toBe('grouped')
    expect(allLayout.tools).toEqual(TOOLS)
    expect(allLayout.sections.map((section) => section.label)).toEqual([
      'Organize',
      'Optimize',
      'Convert',
      'Security',
    ])

    const pdfLayout = getSuiteLayout('pdf')
    expect(pdfLayout.displayMode).toBe('grouped')
    expect(pdfLayout.tools).toEqual(PDF_TOOLS)
    expect(pdfLayout.sections.map((section) => section.label)).toEqual([
      'Organize',
      'Optimize',
      'Convert',
      'Security',
    ])
    expect(pdfLayout.sections.reduce((sum, section) => sum + section.tools.length, 0)).toBe(
      PDF_TOOLS.length,
    )

    const imageLayout = getSuiteLayout('image')
    expect(imageLayout.displayMode).toBe('flat')
    expect(imageLayout.tools).toEqual(IMAGE_TOOLS)
    expect(imageLayout.sections).toEqual([])

    const officeLayout = getSuiteLayout('office')
    expect(officeLayout.displayMode).toBe('flat')
    expect(officeLayout.tools).toEqual(OFFICE_TOOLS)
    expect(officeLayout.sections).toEqual([])

    expect(TOOL_SUITE_LAYOUTS.map((suite) => suite.id)).toEqual(['pdf', 'image', 'office'])
    for (const layout of [allLayout, ...TOOL_SUITE_LAYOUTS]) {
      expect(layout.tools.some((tool) => tool.href === '/workflows')).toBe(false)
    }
  })
})
