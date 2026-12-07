import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * The UI branches on notice *codes*, never on prose (AGENTS.md). A renamed or removed code in
 * notices.py would turn a user-visible branch into dead code without failing any build.
 */
const FRONTEND = resolve(process.cwd(), 'src')
const BACKEND = resolve(process.cwd(), '..', 'backend', 'app')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

describe('notice codes used by the frontend', () => {
  it('every code the UI branches on exists in notices.py', () => {
    const notices = readFileSync(resolve(BACKEND, 'notices.py'), 'utf8')
    const codes = new Set<string>()
    for (const file of sourceFiles(FRONTEND)) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/(?:noticeCode\s*===?|code\s*===?)\s*['"]([A-Z][A-Z_]+)['"]/g)) {
        codes.add(match[1])
      }
    }
    expect(codes.size).toBeGreaterThan(0)
    const missing = [...codes].filter((code) => !new RegExp(`^${code}\\s*=`, 'm').test(notices))
    expect(missing).toEqual([])
  })
})
