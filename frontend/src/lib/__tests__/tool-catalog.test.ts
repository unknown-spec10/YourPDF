import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { getChainableTools, TOOLS } from '@/lib/tools'

/**
 * The tool catalog and the App Router are two hand-maintained lists of the same thing.
 *
 * A tool card pointing at a route that no longer exists is a 404 on the home page; a page with
 * no card is unreachable. Both happen silently, so they are compared here instead.
 */

const APP_DIR = join(process.cwd(), 'src', 'app')

/** Routes that are real but are not tools (index, marketing, placeholder). */
const NON_TOOL_ROUTES = new Set(['tools', 'how-it-works'])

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
    ]

    for (const sample of samples) {
      const { recommended, all } = getChainableTools(sample)
      expect(all.length).toBeGreaterThan(0)
      expect(recommended.length).toBeLessThanOrEqual(4)
      const dangling = all.map((tool) => tool.href).filter((href) => !routes.has(href))
      expect(dangling).toEqual([])
    }

    // Respect MIME compatibility: WEBP is not offered to Images to PDF (PNG/JPEG only)
    const webpTools = getChainableTools({ mimeType: 'image/webp', fileName: 'photo.webp' }).all
    expect(webpTools.some((t) => t.href === '/images-to-pdf')).toBe(false)
    expect(webpTools.some((t) => t.href === '/compress-image')).toBe(true)

    // BMP is only offered to Convert Image
    const bmpTools = getChainableTools({ mimeType: 'image/bmp', fileName: 'photo.bmp' }).all
    expect(bmpTools.map((t) => t.href)).toEqual(['/convert-image'])
  })
})
