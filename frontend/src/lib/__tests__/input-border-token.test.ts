import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * The --input-border token is contrast-calibrated (WCAG non-text 3:1 against the
 * surface it sits on). These guards keep the calibrated values from drifting,
 * keep the @theme mapping that makes `border-input-border` exist, and keep the
 * no-op `placeholder-muted` class (missing the `:` variant separator, so Tailwind
 * generates nothing) from creeping back.
 */

const SRC_DIR = join(process.cwd(), 'src')
const GLOBALS_CSS = join(SRC_DIR, 'app', 'globals.css')

function collectTsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return collectTsxFiles(full)
    return entry.name.endsWith('.tsx') ? [full] : []
  })
}

describe('input-border token', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8')

  it('defines the calibrated light and dark values', () => {
    expect(css).toContain('--input-border: #878277')
    expect(css).toContain('--input-border: #76736b')
  })

  it('maps the token into the Tailwind theme', () => {
    expect(css).toContain('--color-input-border: var(--input-border)')
  })

  it('declares light and dark color-scheme on :root and .dark', () => {
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*light;/)
    expect(css).toMatch(/\.dark\s*\{[^}]*color-scheme:\s*dark;/)
  })

  it('has no bare placeholder-muted no-op classes in app pages', () => {
    const offenders = collectTsxFiles(join(SRC_DIR, 'app')).filter((file) =>
      readFileSync(file, 'utf8').includes('placeholder-muted'),
    )
    expect(offenders).toEqual([])
  })
})
