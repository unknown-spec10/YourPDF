import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { getAllRouteHrefs, getRouteMetadata } from '@/lib/routeMetadata'

const APP_DIR = join(process.cwd(), 'src', 'app')

function clientRouteDirs(): string[] {
  return readdirSync(APP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '__tests__')
    .filter((entry) => existsSync(join(APP_DIR, entry.name, 'page.tsx')))
    .map((entry) => entry.name)
    .sort()
}

describe('routeMetadata', () => {
  it('provides a unique title and non-empty description for every client route', () => {
    const dirs = clientRouteDirs()
    const expectedHrefs = dirs.map((dir) => `/${dir}`)

    expect(getAllRouteHrefs()).toEqual(expectedHrefs)

    const titles = new Set<string>()
    for (const href of expectedHrefs) {
      const meta = getRouteMetadata(href)
      expect(typeof meta.title).toBe('string')
      expect((meta.title as string).trim().length).toBeGreaterThan(0)
      expect(typeof meta.description).toBe('string')
      expect((meta.description as string).trim().length).toBeGreaterThan(0)
      titles.add(meta.title as string)
    }

    expect(titles.size).toBe(expectedHrefs.length)
  })

  it('has a Server Component layout.tsx in every client route directory', () => {
    const missing = clientRouteDirs().filter(
      (dir) => !existsSync(join(APP_DIR, dir, 'layout.tsx')),
    )
    expect(missing).toEqual([])
  })

  it('throws for an unknown route', () => {
    expect(() => getRouteMetadata('/does-not-exist')).toThrow(/No metadata configured/)
  })
})
