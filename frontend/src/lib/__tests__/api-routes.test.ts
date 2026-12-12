import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Every endpoint a page posts to must exist.
 *
 * The pages and the routers are two hand-maintained lists of the same thing; a renamed route
 * is otherwise a 404 only the page that calls it would notice (and several pages have no
 * test). Frontend production code must call the canonical `/api/v1/*` paths directly; any
 * unversioned `/api/*` literal fails the suite immediately.
 */
const SRC = resolve(process.cwd(), 'src')
const BACKEND = resolve(process.cwd(), '..', 'backend', 'app')

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(path)
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

/** Strip comments so prose examples do not count as calls. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function backendRoutes(): Set<string> {
  const routes = new Set<string>()
  for (const file of readdirSync(join(BACKEND, 'routers'))) {
    if (!file.endsWith('.py')) continue
    const source = readFileSync(join(BACKEND, 'routers', file), 'utf8')
    for (const match of source.matchAll(/@router\.(?:post|get)\("([^"]+)"/g)) {
      routes.add(`/api/v1${match[1]}`)
    }
  }
  return routes
}

function usedEndpoints(): Map<string, string> {
  const used = new Map<string, string>()
  for (const path of walk(SRC)) {
    const source = withoutComments(readFileSync(path, 'utf8'))
    for (const match of source.matchAll(/['"`}](\/api\/v1\/[a-z0-9][a-z0-9/-]*)['"`]/g)) {
      const endpoint = match[1]
      used.set(endpoint, `${path}: ${endpoint}`)
    }
  }
  return used
}

function legacyEndpoints(): string[] {
  const legacy: string[] = []
  for (const path of walk(SRC)) {
    const source = withoutComments(readFileSync(path, 'utf8'))
    for (const match of source.matchAll(/['"`}](\/api\/(?!v1\/)[a-z0-9][a-z0-9/-]*)['"`]/g)) {
      legacy.push(`${path}: ${match[1]}`)
    }
  }
  return legacy
}

describe('frontend endpoints exist on the backend', () => {
  it('every /api/v1 literal resolves to a registered route', () => {
    const routes = backendRoutes()
    const missing = [...usedEndpoints()]
      .filter(([endpoint]) => !routes.has(endpoint))
      .map(([endpoint, where]) => `${endpoint} (${where})`)

    expect(missing).toEqual([])
  })

  it('no production file uses an unversioned /api/* literal', () => {
    expect(legacyEndpoints()).toEqual([])
  })

  it('discovers a meaningful number of endpoints', () => {
    // A broken scan that finds nothing would pass the test above vacuously.
    expect(usedEndpoints().size).toBeGreaterThan(20)
  })
})
