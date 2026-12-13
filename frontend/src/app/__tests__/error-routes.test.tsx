import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import RouteError from '../error'
import GlobalError from '../global-error'
import HowItWorksPage from '../how-it-works/page'

describe('App Router error.tsx', () => {
  it('renders branded recovery actions without leaking raw error text and calls reset()', () => {
    const reset = vi.fn()
    const error = new Error('TypeError: Cannot read properties of undefined (reading pdfjsWorker)')

    render(<RouteError error={error} reset={reset} />)

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /this view ran into a problem/i })).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('pdfjsWorker')

    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    expect(reset).toHaveBeenCalledTimes(1)

    const browseLink = screen.getByRole('link', { name: /browse tools/i })
    expect(browseLink.getAttribute('href')).toMatch(/^\/tools\/?$/)

    const homeLink = screen.getByRole('link', { name: /back to home/i })
    expect(homeLink).toHaveAttribute('href', '/')
  })
})

describe('App Router global-error.tsx', () => {
  afterEach(() => {
    localStorage.clear()
    document.documentElement.classList.remove('dark')
    vi.restoreAllMocks()
  })

  function renderGlobalError() {
    const reset = vi.fn()
    const error = new Error('Fatal RootLayout failure in Providers')
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      return render(<GlobalError error={error} reset={reset} />)
    } finally {
      consoleErrorSpy.mockRestore()
    }
  }

  it('renders a theme-aware recovery page with lockup image, Browse tools link, and CSS tokens', () => {
    renderGlobalError()

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /something went wrong/i })).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('RootLayout')
    expect(alert).not.toHaveTextContent('Providers')

    const lockup = screen.getByRole('img', { name: /yourpdf/i })
    expect(lockup).toHaveAttribute('id', 'theme-lockup')
    expect(lockup).toHaveAttribute('src', '/brand/yourpdf-lockup-dark.png')

    expect(screen.getByRole('button', { name: /reload page/i })).toBeInTheDocument()
    const browseLink = screen.getByRole('link', { name: /browse tools/i })
    expect(browseLink).toHaveAttribute('href', '/tools/')

    const homeLink = screen.getByRole('link', { name: /back to home/i })
    expect(homeLink).toHaveAttribute('href', '/')

    const styles = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n')
    expect(styles).toContain('color-scheme: light;')
    expect(styles).toContain('color-scheme: dark;')
    expect(styles).toContain('--background: #f5f2eb;')
    expect(styles).toContain('--background: #161614;')
    expect(styles).toContain('var(--background)')

    const scripts = Array.from(document.querySelectorAll('script')).map((s) => s.textContent ?? '')
    expect(scripts.some((s) => s.includes("localStorage.getItem('yourpdf-theme')"))).toBe(true)
    expect(scripts.some((s) => s.includes('/brand/yourpdf-lockup-light.png'))).toBe(true)
  })

  it('switches to the light lockup and removes .dark when yourpdf-theme is light', () => {
    localStorage.setItem('yourpdf-theme', 'light')
    document.documentElement.classList.add('dark')

    renderGlobalError()

    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(screen.getByRole('img', { name: /yourpdf/i })).toHaveAttribute(
      'src',
      '/brand/yourpdf-lockup-light.png',
    )
  })

  it('falls back safely to dark mode when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })

    renderGlobalError()

    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(screen.getByRole('img', { name: /yourpdf/i })).toHaveAttribute(
      'src',
      '/brand/yourpdf-lockup-dark.png',
    )
  })
})

describe('global-error token parity with globals.css', () => {
  // global-error.tsx cannot import globals.css (it renders when the root layout itself
  // failed), so it hardcodes a copy of both palettes. This guard fails loudly if the copy
  // drifts from the source palette instead of silently desyncing the error page.
  const TOKEN_NAMES = [
    '--background',
    '--foreground',
    '--surface',
    '--surface-2',
    '--border',
    '--accent',
    '--accent-hover',
    '--accent-foreground',
    '--ring',
    '--muted',
    '--danger',
    '--danger-subtle',
    '--shadow-lg',
  ] as const

  function paletteBlocks(css: string): { light: Map<string, string>; dark: Map<string, string> } {
    const [lightPart, rest = ''] = css.split(/\.dark\s*\{/)
    // Bound the dark palette at its closing brace: later @theme mappings redeclare
    // some tokens (e.g. --shadow-lg: var(--shadow-lg)) and must not overwrite values.
    const darkPart = rest.split(/\n\}/)[0] ?? ''
    const parse = (part: string) => {
      const map = new Map<string, string>()
      for (const match of part.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
        map.set(match[1], match[2].trim())
      }
      return map
    }
    return { light: parse(lightPart), dark: parse(darkPart) }
  }

  // Normalize a CSS color to [r, g, b, a] across hex / rgb() / rgba() / color-mix() / var().
  function normalizeColor(raw: string, vars: Map<string, string>): [number, number, number, number] {
    const value = raw.trim().toLowerCase()
    const varMatch = value.match(/^var\((--[a-z0-9-]+)\)$/)
    if (varMatch) {
      const resolved = vars.get(varMatch[1])
      if (!resolved) throw new Error(`unresolved CSS variable ${varMatch[1]}`)
      return normalizeColor(resolved, vars)
    }
    const hex = value.match(/^#([0-9a-f]{6})$/)
    if (hex) {
      const n = parseInt(hex[1], 16)
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]
    }
    const fn = value.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[/,]\s*([\d.]+))?\s*\)$/)
    if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] ? Number(fn[4]) : 1]
    const mix = value.match(
      /^color-mix\(in srgb,\s*(#[0-9a-f]{6}|var\(--[a-z0-9-]+\))\s+([\d.]+)%,\s*transparent\)$/,
    )
    if (mix) {
      const [r, g, b] = normalizeColor(mix[1], vars)
      return [r, g, b, Number(mix[2]) / 100]
    }
    throw new Error(`cannot normalize color: ${raw}`)
  }

  function normalizeShadow(raw: string, vars: Map<string, string>): string {
    return raw
      .replace(/rgba?\([^)]*\)/i, (segment) => {
        const [r, g, b, a] = normalizeColor(segment, vars)
        return `rgba(${r},${g},${b},${a})`
      })
      .replace(/\s+/g, ' ')
      .trim()
  }

  const globals = readFileSync(join(process.cwd(), 'src/app/globals.css'), 'utf8')
  const globalError = readFileSync(join(process.cwd(), 'src/app/global-error.tsx'), 'utf8')
  const globalsPalettes = paletteBlocks(globals)
  const errorPalettes = paletteBlocks(globalError)

  for (const theme of ['light', 'dark'] as const) {
    it(`matches every hardcoded token in the ${theme} palette`, () => {
      const expected = globalsPalettes[theme]
      const actual = errorPalettes[theme]
      for (const token of TOKEN_NAMES) {
        const expectedRaw = expected.get(token)
        const actualRaw = actual.get(token)
        expect(actualRaw, `${token} missing from global-error ${theme} palette`).toBeDefined()
        expect(expectedRaw, `${token} missing from globals.css ${theme} palette`).toBeDefined()
        if (token === '--shadow-lg') {
          expect(normalizeShadow(actualRaw!, actual), token).toBe(
            normalizeShadow(expectedRaw!, expected),
          )
        } else {
          const [ar, ag, ab, aa] = normalizeColor(actualRaw!, actual)
          const [er, eg, eb, ea] = normalizeColor(expectedRaw!, expected)
          expect([ar, ag, ab], token).toEqual([er, eg, eb])
          expect(aa, token).toBeCloseTo(ea, 3)
        }
      }

      // --danger-border exists only in global-error (derived from --danger): its RGB channels
      // must track the theme's --danger exactly; the alpha is global-error's own choice.
      const [dr, dg, db] = normalizeColor(expected.get('--danger')!, expected)
      const [br, bg, bb] = normalizeColor(actual.get('--danger-border')!, actual)
      expect([br, bg, bb], '--danger-border channels').toEqual([dr, dg, db])
    })
  }
})

describe('How It Works CTA', () => {
  it('uses the standardized accent primary CTA styling', () => {
    render(<HowItWorksPage />)

    const cta = screen.getByRole('link', { name: /browse tools/i })
    expect(cta).toHaveAttribute('href', '/tools')
    expect(cta).toHaveClass('bg-accent', 'text-accent-foreground', 'hover:bg-accent-hover')
    expect(cta).not.toHaveClass('bg-foreground')
  })
})
