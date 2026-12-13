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
    expect(layout).toMatch(/const geistMono = localFont\(\{[\s\S]*?preload:\s*false[\s\S]*?\}\)/)
  })

  it('wires font CSS variables ahead of system fallbacks and retains Inter stylistic alternates', () => {
    const css = readFileSync(join(APP_DIR, 'globals.css'), 'utf8')

    expect(css).toMatch(/--font-sans:\s*var\(--font-inter\),/)
    expect(css).toMatch(/--font-mono:\s*var\(--font-geist-mono\),/)
    expect(css).toMatch(/font-feature-settings:\s*"cv11",\s*"ss01"/)
  })

  it('disables all custom animations after their declarations under prefers-reduced-motion', () => {
    const css = readFileSync(join(APP_DIR, 'globals.css'), 'utf8')

    const customAnimations = [
      '.animate-orb-1',
      '.animate-orb-2',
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
  })

  it('paints ambient orbs with radial gradients instead of expensive blur-[ filters', () => {
    const layout = readFileSync(join(APP_DIR, 'layout.tsx'), 'utf8')
    const css = readFileSync(join(APP_DIR, 'globals.css'), 'utf8')

    for (const orbClass of ['animate-orb-1', 'animate-orb-2']) {
      const orbElementMatch = layout.match(new RegExp(`<div[^>]*${orbClass}[^>]*>`))
      expect(orbElementMatch, `missing ${orbClass} element in layout.tsx`).not.toBeNull()
      expect(orbElementMatch![0]).not.toMatch(/blur-\[/)
      expect(orbElementMatch![0]).not.toMatch(/bg-accent\//)

      const ruleMatch = css.match(new RegExp(`\\.${orbClass}\\s*\\{([\\s\\S]*?)\\}`))
      expect(ruleMatch, `missing .${orbClass} rule in globals.css`).not.toBeNull()
      expect(ruleMatch![1]).toContain('radial-gradient(')
      expect(ruleMatch![1]).toMatch(/var\(--accent(?:-rgb)?\)/)
      expect(ruleMatch![1]).not.toMatch(/filter:\s*blur\(/)
    }
  })
})
