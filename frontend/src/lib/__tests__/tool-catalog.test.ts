import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  CHAIN_TARGETS,
  HOMEPAGE_SUITES,
  IMAGE_TOOLS,
  OFFICE_TOOLS,
  PDF_TOOLS,
  TOOL_COUNT,
  TOOLS,
} from '@/lib/tools'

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
})
