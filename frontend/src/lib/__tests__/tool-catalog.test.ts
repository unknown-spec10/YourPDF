import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { CHAIN_TARGETS, TOOL_COUNT, TOOLS } from '@/lib/tools'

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

  it('chain targets point at real tool pages', () => {
    const routes = new Set(pageRoutes())
    const dangling = CHAIN_TARGETS.map((target) => target.href).filter((href) => !routes.has(href))

    expect(dangling).toEqual([])
  })

  it('chain targets cover all 18 PDF-accepting tools and exclude non-PDF inputs', () => {
    const hrefs = new Set(CHAIN_TARGETS.map((target) => target.href))

    expect(CHAIN_TARGETS).toHaveLength(18)
    expect(hrefs.has('/images-to-pdf')).toBe(false)
    expect(hrefs.has('/markdown-to-pdf')).toBe(false)
    expect(hrefs.has('/html-to-pdf')).toBe(false)
    expect(hrefs.has('/docx-to-pdf')).toBe(false)
    expect(hrefs.has('/sign')).toBe(true)
    expect(hrefs.has('/redact')).toBe(true)
    expect(hrefs.has('/workflows')).toBe(true)
  })
})
