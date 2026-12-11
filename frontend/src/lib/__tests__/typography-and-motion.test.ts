import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const APP_DIR = join(process.cwd(), 'src', 'app')
const FONTS_DIR = join(APP_DIR, 'fonts')
// OFL notices must ship with the served export: next/font/local emits only the
// WOFF2 files, so the license texts live in public/fonts (copied verbatim to out/).
const PUBLIC_FONTS_DIR = join(process.cwd(), 'public', 'fonts')

describe('self-hosted typography and reduced-motion guards', () => {
  it('bundles Inter and Geist Mono variable WOFF2 files and OFL licenses', () => {
    for (const file of ['inter-latin-wght-normal.woff2', 'geist-mono-latin-wght-normal.woff2']) {
      expect(existsSync(join(FONTS_DIR, file)), `missing ${file}`).toBe(true)
    }
    for (const file of ['OFL-inter.txt', 'OFL-geist-mono.txt']) {
      expect(existsSync(join(PUBLIC_FONTS_DIR, file)), `missing shipped license ${file}`).toBe(true)
    }
  })

  it('loads both variable fonts via next/font/local in layout.tsx', () => {
    const layout = readFileSync(join(APP_DIR, 'layout.tsx'), 'utf8')

    expect(layout).toContain('next/font/local')
    expect(layout).not.toContain('next/font/google')
    expect(layout).toContain('./fonts/inter-latin-wght-normal.woff2')
    expect(layout).toContain('./fonts/geist-mono-latin-wght-normal.woff2')
    expect(layout).toContain('--font-inter')
    expect(layout).toContain('--font-geist-mono')
    expect(layout).toMatch(/inter\.variable/)
    expect(layout).toMatch(/geistMono\.variable/)
  })

  it('wires font CSS variables ahead of system fallbacks and retains Inter stylistic alternates', () => {
    const css = readFileSync(join(APP_DIR, 'globals.css'), 'utf8')

    expect(css).toMatch(/--font-sans:\s*var\(--font-inter\),/)
    expect(css).toMatch(/--font-mono:\s*var\(--font-geist-mono\),/)
    expect(css).toMatch(/font-feature-settings:\s*"cv11",\s*"ss01"/)
  })

  it('disables all custom infinite animations and hover lift after their declarations under prefers-reduced-motion', () => {
    const css = readFileSync(join(APP_DIR, 'globals.css'), 'utf8')

    const customAnimations = [
      '.animate-orb-1',
      '.animate-orb-2',
      '.animate-marching-ants',
      '.animate-sweep',
      '.animate-pulse-soft',
      '.animate-float-soft',
    ]

    const lastAnimationIndex = Math.max(
      ...customAnimations.map((selector) => css.indexOf(`${selector} {`)),
    )
    expect(lastAnimationIndex).toBeGreaterThan(-1)

    const reducedMotionAfterAnimations = css.slice(lastAnimationIndex)
    const match = reducedMotionAfterAnimations.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/,
    )
    expect(match).not.toBeNull()

    const block = match![1]
    for (const selector of customAnimations) {
      expect(block).toContain(selector)
    }
    expect(block).toMatch(/animation:\s*none/)
    expect(block).toMatch(/\.glass-panel-hover:hover\s*\{[^}]*transform:\s*none/)
  })
})
