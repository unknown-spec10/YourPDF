'use client'

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import AppLink from '@/components/AppLink'
import { usePathname } from 'next/navigation'
import { Sun, Moon, Menu, X, ShieldCheck, ArrowLeftRight, ChevronDown } from 'lucide-react'
import { useAppStore } from '@/lib/store'
import { IAP_ENABLED, buildSwitchAccountHref } from '@/lib/iap'
import { KNOWN_TOOL_ROUTE_SET } from '@/lib/toolRoutes'
import type { SuiteId } from './NavbarToolsMenu'

const DesktopToolsMenu = dynamic(
  () => import('./NavbarToolsMenu').then((mod) => mod.DesktopToolsMenu),
  {
    ssr: false,
    loading: () => <div className="py-6 text-center text-xs text-muted">Loading tools…</div>,
  },
)

const MobileToolSuites = dynamic(
  () => import('./NavbarToolsMenu').then((mod) => mod.MobileToolSuites),
  {
    ssr: false,
    loading: () => <div className="py-3 text-center text-xs text-muted">Loading tools…</div>,
  },
)

function normalizePath(path: string | null): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '')
}

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      stroke="currentColor"
      strokeWidth="2"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
    </svg>
  )
}

export default function Navbar() {
  const pathname = usePathname()
  const normalizedPathname = normalizePath(pathname)
  const { theme, toggleTheme, setTheme } = useAppStore()
  const hasPendingNavigation = useAppStore((state) => state.pendingNavigation !== null)
  const [mounted, setMounted] = useState(false)
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false)
  const [hasOpenedMobileMenu, setHasOpenedMobileMenu] = useState(false)
  const [isToolsMenuOpen, setIsToolsMenuOpen] = useState(false)
  const [expandedMobileSuite, setExpandedMobileSuite] = useState<SuiteId | null>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const toolsButtonRef = useRef<HTMLButtonElement>(null)
  const toolsMenuRef = useRef<HTMLDivElement>(null)

  /// Where the account chooser should return to. Built on the client because the static export
  // cannot know the current query string at build time.
  const [switchAccountHref, setSwitchAccountHref] = useState<string | null>(null)
  useEffect(() => {
    if (!IAP_ENABLED) return
    setSwitchAccountHref(buildSwitchAccountHref(window.location.pathname, window.location.search))
  }, [])

  // Theme-aware favicon. The OS-driven `media` attributes cannot follow an in-app toggle, so the
  // icon is swapped from the same state that drives the `dark` class. The tab icon then matches
  // what the user is actually looking at, not what their desktop is set to.
  useEffect(() => {
    const targetPath =
      theme === 'dark' ? '/brand/yourpdf-favicon-dark.png' : '/brand/yourpdf-favicon-light.png'
    const iconLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))
    if (iconLinks.length === 0) return

    const getPathname = (link: HTMLLinkElement): string | null => {
      const rawHref = link.getAttribute('href')
      if (!rawHref) return null
      try {
        return new URL(rawHref, window.location.origin).pathname
      } catch {
        return rawHref
      }
    }

    const activeLink = iconLinks.find((link) => getPathname(link) === targetPath) ?? iconLinks[0]
    for (const link of iconLinks) {
      if (link !== activeLink) {
        link.remove()
      }
    }

    if (getPathname(activeLink) !== targetPath) {
      activeLink.href = targetPath
    }
  }, [theme])

  // The mobile panel is a disclosure, not a modal, so it needs no focus trap — but it does need
  // the two things a keyboard user expects: Escape closes it, and focus lands back on the button
  // that opened it instead of being dropped at the top of the document.
  useEffect(() => {
    if (!isMobileMenuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setIsMobileMenuOpen(false)
      menuButtonRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isMobileMenuOpen])

  // Desktop tools switcher disclosure: Escape closes and restores focus to the trigger button,
  // and clicking outside closes the menu.
  useEffect(() => {
    if (!isToolsMenuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setIsToolsMenuOpen(false)
      toolsButtonRef.current?.focus()
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        !toolsMenuRef.current?.contains(target) &&
        !toolsButtonRef.current?.contains(target)
      ) {
        setIsToolsMenuOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [isToolsMenuOpen])

  // Avoid hydration mismatch by waiting until mounted on client
  useEffect(() => {
    setMounted(true)
    const savedTheme = localStorage.getItem('yourpdf-theme') as 'light' | 'dark' | null
    if (savedTheme) {
      setTheme(savedTheme)
      if (savedTheme === 'dark') {
        document.documentElement.classList.add('dark')
      } else {
        document.documentElement.classList.remove('dark')
      }
    } else {
      // Default is dark mode
      document.documentElement.classList.add('dark')
    }
  }, [setTheme])

  // Close menus when pathname changes
  useEffect(() => {
    setIsMobileMenuOpen(false)
    setIsToolsMenuOpen(false)
    setExpandedMobileSuite(null)
  }, [pathname])

  // Close menus cleanly when the global leave confirmation dialog appears so overlays do not stack
  useEffect(() => {
    if (!hasPendingNavigation) return
    setIsMobileMenuOpen(false)
    setIsToolsMenuOpen(false)
    setExpandedMobileSuite(null)
  }, [hasPendingNavigation])

  const isWorkflowsActive = normalizedPathname === '/workflows'
  const isHowItWorksActive = normalizedPathname === '/how-it-works'
  const isToolsActive =
    normalizedPathname === '/tools' || KNOWN_TOOL_ROUTE_SET.has(normalizedPathname)

  return (
    <header className="sticky top-0 z-50 w-full border-b border-border/70 bg-background/80 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5 sm:px-6">
        {/* Logo. Two lockups rather than one tinted asset: the mark's black arm and the
            wordmark's ink are part of the design, so a single recoloured file would lose the
            contrast the brand relies on. Intrinsic width/height prevent a layout shift. */}
        <AppLink href="/" className="group flex items-center" aria-label="YourPDF — home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            id="theme-lockup"
            src={
              theme === 'dark'
                ? '/brand/yourpdf-lockup-dark.png'
                : '/brand/yourpdf-lockup-light.png'
            }
            alt="YourPDF"
            width={theme === 'dark' ? 428 : 414}
            height={140}
            className="h-8 w-auto transition-transform duration-200 group-hover:scale-[1.02]"
          />
        </AppLink>

        {/* Navigation (Desktop) */}
        <nav className="hidden items-center gap-1 text-sm font-medium md:flex" aria-label="Primary">
          <div className="relative flex items-center">
            <button
              ref={toolsButtonRef}
              type="button"
              onClick={() => setIsToolsMenuOpen((open) => !open)}
              aria-expanded={isToolsMenuOpen}
              aria-controls={isToolsMenuOpen ? 'desktop-tools-menu' : undefined}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-2 transition-colors duration-150 cursor-pointer ${
                isToolsActive || isToolsMenuOpen
                  ? 'text-foreground'
                  : 'text-muted hover:text-foreground'
              }`}
            >
              <span>Tools</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ${
                  isToolsMenuOpen ? 'rotate-180 text-foreground' : 'text-muted'
                }`}
                aria-hidden="true"
              />
            </button>
            {isToolsActive && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-3 -bottom-[13px] h-[2px] rounded-full bg-accent transition-opacity duration-150 motion-reduce:transition-none"
              />
            )}
          </div>

          <AppLink
            href="/workflows"
            aria-current={isWorkflowsActive ? 'page' : undefined}
            className={`relative rounded-md px-3 py-2 transition-colors duration-150 ${
              isWorkflowsActive ? 'text-foreground' : 'text-muted hover:text-foreground'
            }`}
          >
            <span>Workflows</span>
            {isWorkflowsActive && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-3 -bottom-[13px] h-[2px] rounded-full bg-accent transition-opacity duration-150 motion-reduce:transition-none"
              />
            )}
          </AppLink>

          <AppLink
            href="/how-it-works"
            aria-current={isHowItWorksActive ? 'page' : undefined}
            className={`relative rounded-md px-3 py-2 transition-colors duration-150 ${
              isHowItWorksActive ? 'text-foreground' : 'text-muted hover:text-foreground'
            }`}
          >
            <span>How It Works</span>
            {isHowItWorksActive && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-3 -bottom-[13px] h-[2px] rounded-full bg-accent transition-opacity duration-150 motion-reduce:transition-none"
              />
            )}
          </AppLink>
        </nav>

        {/* Action Buttons */}
        <div className="flex items-center gap-2">
          {/* Trust pill. It says what is actually true of this architecture: the file is uploaded,
              processed and deleted when the response is returned. It deliberately does NOT claim
              "files never leave your device" — that would be false for a server-side service. */}
          <span
            className="hidden items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-[11px] font-medium text-muted lg:inline-flex"
            title="Files are processed on our server and deleted the moment your result is returned. No account history, no stored documents."
          >
            <ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden="true" />
            Zero retention
          </span>

          {switchAccountHref && (
            <a
              href={switchAccountHref}
              className="hidden h-9 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground lg:flex"
              title="Opens Google's account chooser so you can sign in as a different Google account. Your Google session is not ended, so choosing the same account signs you back in."
            >
              <ArrowLeftRight className="h-[15px] w-[15px]" aria-hidden="true" />
              <span>Switch account</span>
            </a>
          )}

          <a
            href="https://github.com/unknown-spec10/YourPDF"
            target="_blank"
            rel="noopener noreferrer"
            className="hidden h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground sm:flex"
            title="View source on GitHub"
            aria-label="View source on GitHub"
          >
            <GithubIcon className="h-[18px] w-[18px]" />
          </a>

          {/* Theme Toggle */}
          <button
            type="button"
            onClick={toggleTheme}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer"
            aria-label={
              mounted
                ? theme === 'dark'
                  ? 'Dark theme on. Switch to light theme'
                  : 'Light theme on. Switch to dark theme'
                : 'Toggle theme'
            }
            aria-pressed={mounted ? theme === 'dark' : undefined}
          >
            {mounted && theme === 'dark' ? (
              <Sun className="h-[18px] w-[18px]" aria-hidden="true" />
            ) : (
              <Moon className="h-[18px] w-[18px]" aria-hidden="true" />
            )}
          </button>

          {/* Mobile Menu Toggle */}
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => {
              if (!isMobileMenuOpen) setHasOpenedMobileMenu(true)
              setIsMobileMenuOpen((open) => !open)
            }}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer md:hidden"
            aria-label="Toggle mobile menu"
            aria-expanded={isMobileMenuOpen}
            aria-controls={isMobileMenuOpen ? 'mobile-nav-panel' : undefined}
          >
            {isMobileMenuOpen ? (
              <X className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Menu className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {isToolsMenuOpen && (
        <div
          id="desktop-tools-menu"
          ref={toolsMenuRef}
          className="animate-panel-enter absolute top-full left-1/2 mt-2.5 hidden max-h-[calc(100dvh-5.5rem)] w-[min(46rem,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-2xl border border-border bg-surface p-4 shadow-lg md:flex md:flex-col"
        >
          <DesktopToolsMenu
            normalizedPathname={normalizedPathname}
            onSelect={() => setIsToolsMenuOpen(false)}
          />
        </div>
      )}

      {/* Mobile Menu Dropdown */}
      <div
        id={isMobileMenuOpen ? 'mobile-nav-panel' : undefined}
        aria-hidden={!isMobileMenuOpen}
        inert={!isMobileMenuOpen ? true : undefined}
        className={`grid overflow-hidden transition-[grid-template-rows,opacity,visibility] duration-200 ease-in-out motion-reduce:transition-none md:hidden ${
          isMobileMenuOpen
            ? 'visible grid-rows-[1fr] border-t border-border/70 bg-background/95 opacity-100 backdrop-blur-xl'
            : 'pointer-events-none invisible grid-rows-[0fr] opacity-0'
        }`}
      >
        <div className="min-h-0 overflow-hidden">
          {hasOpenedMobileMenu && (
            <nav className="flex max-h-[calc(100dvh-4rem)] flex-col gap-1 overflow-y-auto px-5 py-4 text-[15px] font-medium" aria-label="Mobile">
              <AppLink
                href="/tools"
                onClick={() => setIsMobileMenuOpen(false)}
                aria-current={normalizedPathname === '/tools' ? 'page' : undefined}
                className={`rounded-lg px-3 py-2.5 transition-colors duration-150 ${
                  normalizedPathname === '/tools'
                    ? 'bg-surface-2 text-foreground'
                    : 'text-muted hover:bg-surface-2 hover:text-foreground'
                }`}
              >
                All tools
              </AppLink>

              <MobileToolSuites
                normalizedPathname={normalizedPathname}
                isOpen={isMobileMenuOpen}
                expandedSuite={expandedMobileSuite}
                onToggleSuite={(suiteId) =>
                  setExpandedMobileSuite((current) => (current === suiteId ? null : suiteId))
                }
                onSelect={() => setIsMobileMenuOpen(false)}
              />

              <AppLink
                href="/workflows"
                onClick={() => setIsMobileMenuOpen(false)}
                aria-current={isWorkflowsActive ? 'page' : undefined}
                className={`rounded-lg px-3 py-2.5 transition-colors duration-150 ${
                  isWorkflowsActive
                    ? 'bg-surface-2 text-foreground'
                    : 'text-muted hover:bg-surface-2 hover:text-foreground'
                }`}
              >
                Workflows
              </AppLink>

              <AppLink
                href="/how-it-works"
                onClick={() => setIsMobileMenuOpen(false)}
                aria-current={isHowItWorksActive ? 'page' : undefined}
                className={`rounded-lg px-3 py-2.5 transition-colors duration-150 ${
                  isHowItWorksActive
                    ? 'bg-surface-2 text-foreground'
                    : 'text-muted hover:bg-surface-2 hover:text-foreground'
                }`}
              >
                How It Works
              </AppLink>
              <a
                href="https://github.com/unknown-spec10/YourPDF"
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-lg px-3 py-2.5 text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground sm:hidden"
              >
                GitHub
              </a>
              {switchAccountHref && (
                <a
                  href={switchAccountHref}
                  onClick={() => setIsMobileMenuOpen(false)}
                  className="mt-1 flex items-center gap-2 rounded-lg border-t border-border/70 px-3 pt-3 pb-2.5 text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground lg:hidden"
                >
                  <ArrowLeftRight className="h-[15px] w-[15px]" aria-hidden="true" />
                  Switch account
                </a>
              )}
            </nav>
          )}
        </div>
      </div>
    </header>
  )
}
