import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Every FormData key a page sends must be a parameter of the route it calls.
 *
 * A misspelt key (`date_size` vs `dateSize`) is a 422 the server explains with a field name
 * most users never see, and several complex pages (sign, merge, split, organize, watermark,
 * compress) have no page test. Keys are read from `form.append('key', …)` calls and from the
 * object literal handed to `buildSingleFileFormData` / `buildMultiFileFormData`; the field
 * names those builders append themselves are counted as known.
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

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** route path -> declared parameter names, read from the router signatures. */
function routeParams(): Map<string, Set<string>> {
  const routes = new Map<string, Set<string>>()
  for (const file of readdirSync(join(BACKEND, 'routers'))) {
    if (!file.endsWith('.py')) continue
    const source = readFileSync(join(BACKEND, 'routers', file), 'utf8')
    const pattern = /@router\.post\("([^"]+)"\)\s*\n(?:async )?def \w+\(([\s\S]*?)\n?\)\s*:/g
    for (const match of source.matchAll(pattern)) {
      const params = new Set<string>()
      // Split the signature at depth 0 so `dict[str, int]` and `File(...)` stay intact.
      let depth = 0
      let current = ''
      for (const char of match[2]) {
        if ('([{'.includes(char)) depth++
        if (')]}'.includes(char)) depth--
        if (char === ',' && depth === 0) {
          const name = current.trim().match(/^(\w+)/)?.[1]
          if (name && name !== 'self') params.add(name)
          current = ''
        } else {
          current += char
        }
      }
      const name = current.trim().match(/^(\w+)/)?.[1]
      if (name) params.add(name)
      routes.set(`/api/v1${match[1]}`, params)
    }
  }
  return routes
}

/** Top-level keys of an object literal, ignoring spreads and nested values. */
function objectKeys(literal: string): string[] {
  const keys: string[] = []
  let depth = 0
  let current = ''
  const parts: string[] = []
  for (const char of literal) {
    if ('([{'.includes(char)) depth++
    if (')]}'.includes(char)) depth--
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current)
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed || trimmed.startsWith('...')) continue
    const key = trimmed.match(/^(\w+)\s*(?::|$)/)?.[1]
    if (key) keys.push(key)
  }
  return keys
}

interface Submission {
  file: string
  endpoint: string
  key: string
}

function legacyEndpoints(): string[] {
  const legacy: string[] = []
  for (const path of walk(SRC)) {
    const source = withoutComments(readFileSync(path, 'utf8'))
    for (const match of source.matchAll(/['"`}](\/api\/(?!v1\/)[a-z0-9][a-z0-9/-]*)['"`]/g)) {
      legacy.push(`${path.replace(SRC, 'src')}: ${match[1]}`)
    }
  }
  return legacy
}

function submissions(): Submission[] {
  const found: Submission[] = []
  for (const path of walk(SRC)) {
    const source = withoutComments(readFileSync(path, 'utf8'))
    const endpoints = [...source.matchAll(/['"`}](\/api\/v1\/[a-z0-9][a-z0-9/-]*)['"`]/g)].map((m) => ({
      index: m.index ?? 0,
      endpoint: m[1],
    }))
    if (!endpoints.length) continue
    const nearest = (index: number) =>
      endpoints.reduce((best, e) => (Math.abs(e.index - index) < Math.abs(best.index - index) ? e : best)).endpoint

    for (const match of source.matchAll(/(?:formData|form|data)\.append\(\s*'(\w+)'/g)) {
      found.push({ file: path, endpoint: nearest(match.index ?? 0), key: match[1] })
    }
    for (const match of source.matchAll(
      /build(?:Single|Multi)FileFormData\(\s*[^,)]+(?:,\s*(\{[^}]*\}))?/g,
    )) {
      for (const key of objectKeys(match[1] ?? '')) {
        found.push({ file: path, endpoint: nearest(match.index ?? 0), key })
      }
    }
  }
  return found
}

describe('frontend form fields are declared by the routes', () => {
  it('every submitted key is a route parameter', () => {
    const routes = routeParams()
    // Appended by the shared builders themselves, not by pages.
    const builderFields = new Set(['file', 'files'])
    const problems = submissions()
      .filter(({ endpoint, key }) => !builderFields.has(key) && !routes.get(endpoint)?.has(key))
      .map(({ file, endpoint, key }) => `${endpoint} has no '${key}' (${file.replace(SRC, 'src')})`)

    expect(problems).toEqual([])
  })

  it('no production file uses an unversioned /api/* literal', () => {
    expect(legacyEndpoints()).toEqual([])
  })

  it('discovers a meaningful number of submissions', () => {
    expect(submissions().length).toBeGreaterThan(15)
  })
})
