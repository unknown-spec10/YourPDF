'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  Sun,
  Moon,
  Menu,
  X,
  ShieldCheck,
  ArrowLeftRight,
  ChevronDown,
  LayoutGrid,
  ArrowRight,
} from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { useAppStore } from '@/lib/store'
import { IAP_ENABLED, buildSwitchAccountHref } from '@/lib/iap'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, TOOLS } from '@/lib/tools'

type SuiteId = 'pdf' | 'image' | 'office'

const TOOL_SUITES: { id: SuiteId; label: string; tools: typeof PDF_TOOLS }[] = [
  { id: 'pdf', label: 'PDF', tools: PDF_TOOLS },
  { id: 'image', label: 'Image', tools: IMAGE_TOOLS },
  { id: 'office', label: 'Office', tools: OFFICE_TOOLS },
]

const TOOL_HREFS = new Set(TOOLS.map((tool) => tool.href))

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
    >
      <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
    </svg>
  )
}

export default function Navbar() {
  const pathname = usePathname()
  const normalizedPathname = normalizePath(pathname)
  const { theme, toggleTheme, setTheme } = useAppStore()
  const [mounted, setMounted] = useState(false)
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false)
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
    const href = theme === 'dark' ? '/brand/yourpdf-icon-dark.png' : '/brand/yourpdf-icon-light.png'
    document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]').forEach((link) => {
      link.href = href
    })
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
      if (!toolsMenuRef.current?.contains(event.target as Node)) {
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

  const isToolsActive = normalizedPathname === '/tools' || TOOL_HREFS.has(normalizedPathname)
  const isHowItWorksActive = normalizedPathname === '/how-it-works'

  return (
    <header className="sticky top-0 z-50 w-full border-b border-border/70 bg-background/80 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5 sm:px-6">
        {/* Logo. Two lockups rather than one tinted asset: the mark's black arm and the
            wordmark's ink are part of the design, so a single recoloured file would lose the
            contrast the brand relies on. Intrinsic width/height prevent a layout shift. */}
        <Link href="/" className="group flex items-center" aria-label="YourPDF — home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/yourpdf-lockup-light.png"
            alt="YourPDF"
            width={419}
            height={140}
            className="h-8 w-auto transition-transform duration-200 group-hover:scale-[1.02] dark:hidden"
          />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/yourpdf-lockup-dark.png"
            alt="YourPDF"
            width={428}
            height={140}
            className="hidden h-8 w-auto transition-transform duration-200 group-hover:scale-[1.02] dark:block"
          />
        </Link>

        {/* Navigation (Desktop) */}
        <nav className="hidden items-center gap-1 text-sm font-medium md:flex" aria-label="Primary">
          <div className="relative" ref={toolsMenuRef}>
            <button
              ref={toolsButtonRef}
              type="button"
              onClick={() => setIsToolsMenuOpen((open) => !open)}
              aria-expanded={isToolsMenuOpen}
              aria-haspopup="true"
              aria-controls="desktop-tools-menu"
              className={`relative inline-flex items-center gap-1 rounded-md px-3 py-2 transition-colors duration-150 cursor-pointer ${
                isToolsActive || isToolsMenuOpen
                  ? 'text-foreground'
                  : 'text-muted hover:text-foreground'
              }`}
            >
              <span>Tools</span>
              <ChevronDown
                className={`h-3.5 w-3.5 text-muted transition-transform duration-150 ${
                  isToolsMenuOpen ? 'rotate-180 text-foreground' : ''
                }`}
                aria-hidden="true"
              />
              {isToolsActive && (
                <motion.div
                  layoutId="navbarActiveIndicator"
                  className="absolute inset-x-3 -bottom-[13px] h-[2px] rounded-full bg-accent"
                  transition={{ type: 'spring', stiffness: 380, damping: 32 }}
                />
              )}
            </button>

            <AnimatePresence>
              {isToolsMenuOpen && (
                <motion.div
                  id="desktop-tools-menu"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={{ duration: 0.15, ease: 'easeOut' }}
                  className="absolute top-full left-1/2 mt-2.5 w-[min(46rem,calc(100vw-2.5rem))] -translate-x-1/2 rounded-2xl border border-border bg-surface p-4 shadow-lg"
                >
                  <div className="mb-3 flex items-center justify-between border-b border-border pb-3">
                    <Link
                      href="/tools"
                      onClick={() => setIsToolsMenuOpen(false)}
                      className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
                    >
                      <LayoutGrid className="h-4 w-4 text-accent" aria-hidden="true" />
                      <span>All tools</span>
                      <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
                        {TOOLS.length}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                    </Link>
                  </div>

                  <div className="grid max-h-[calc(100dvh-10rem)] grid-cols-3 gap-5 overflow-y-auto pr-1">
                    {/* PDF Suite (2 columns) */}
                    <div className="col-span-2">
                      <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
                        PDF
                      </p>
                      <ul className="grid grid-cols-2 gap-x-2 gap-y-0.5">
                        {PDF_TOOLS.map((tool) => {
                          const Icon = tool.icon
                          const isCurrent = normalizedPathname === tool.href
                          return (
                            <li key={tool.href}>
                              <Link
                                href={tool.href}
                                onClick={() => setIsToolsMenuOpen(false)}
                                aria-current={isCurrent ? 'page' : undefined}
                                className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                                  isCurrent
                                    ? 'bg-surface-2 font-semibold text-foreground'
                                    : 'text-muted hover:bg-surface-2 hover:text-foreground'
                                }`}
                              >
                                <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}>
                                  <Icon className="h-3.5 w-3.5" />
                                </span>
                                <span className="truncate">{tool.name}</span>
                              </Link>
                            </li>
                          )
                        })}
                      </ul>
                    </div>

                    {/* Image & Office Suites (1 column) */}
                    <div className="col-span-1 flex flex-col gap-4 border-l border-border/70 pl-4">
                      <div>
                        <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
                          Image
                        </p>
                        <ul className="flex flex-col gap-0.5">
                          {IMAGE_TOOLS.map((tool) => {
                            const Icon = tool.icon
                            const isCurrent = normalizedPathname === tool.href
                            return (
                              <li key={tool.href}>
                                <Link
                                  href={tool.href}
                                  onClick={() => setIsToolsMenuOpen(false)}
                                  aria-current={isCurrent ? 'page' : undefined}
                                  className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                                    isCurrent
                                      ? 'bg-surface-2 font-semibold text-foreground'
                                      : 'text-muted hover:bg-surface-2 hover:text-foreground'
                                  }`}
                                >
                                  <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}>
                                    <Icon className="h-3.5 w-3.5" />
                                  </span>
                                  <span className="truncate">{tool.name}</span>
                                </Link>
                              </li>
                            )
                          })}
                        </ul>
                      </div>

                      <div>
                        <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
                          Office
                        </p>
                        <ul className="flex flex-col gap-0.5">
                          {OFFICE_TOOLS.map((tool) => {
                            const Icon = tool.icon
                            const isCurrent = normalizedPathname === tool.href
                            return (
                              <li key={tool.href}>
                                <Link
                                  href={tool.href}
                                  onClick={() => setIsToolsMenuOpen(false)}
                                  aria-current={isCurrent ? 'page' : undefined}
                                  className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                                    isCurrent
                                      ? 'bg-surface-2 font-semibold text-foreground'
                                      : 'text-muted hover:bg-surface-2 hover:text-foreground'
                                  }`}
                                >
                                  <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}>
                                    <Icon className="h-3.5 w-3.5" />
                                  </span>
                                  <span className="truncate">{tool.name}</span>
                                </Link>
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <Link
            href="/how-it-works"
            aria-current={isHowItWorksActive ? 'page' : undefined}
            className={`relative rounded-md px-3 py-2 transition-colors duration-150 ${
              isHowItWorksActive ? 'text-foreground' : 'text-muted hover:text-foreground'
            }`}
          >
            <span>How It Works</span>
            {isHowItWorksActive && (
              <motion.div
                layoutId="navbarActiveIndicator"
                className="absolute inset-x-3 -bottom-[13px] h-[2px] rounded-full bg-accent"
                transition={{ type: 'spring', stiffness: 380, damping: 32 }}
              />
            )}
          </Link>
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
            onClick={toggleTheme}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer"
            aria-label="Toggle theme"
          >
            {mounted && theme === 'dark' ? (
              <Sun className="h-[18px] w-[18px]" />
            ) : (
              <Moon className="h-[18px] w-[18px]" />
            )}
          </button>

          {/* Mobile Menu Toggle */}
          <button
            ref={menuButtonRef}
            onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer md:hidden"
            aria-label="Toggle mobile menu"
            aria-expanded={isMobileMenuOpen}
          >
            {isMobileMenuOpen ? (
              <X className="h-5 w-5" />
            ) : (
              <Menu className="h-5 w-5" />
            )}
          </button>
        </div>
      </div>

      {/* Mobile Menu Dropdown */}
      <AnimatePresence>
        {isMobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: 'easeInOut' }}
            className="overflow-hidden border-t border-border/70 bg-background/95 backdrop-blur-xl md:hidden"
          >
            <nav className="flex max-h-[calc(100dvh-4rem)] flex-col gap-1 overflow-y-auto px-5 py-4 text-[15px] font-medium" aria-label="Mobile">
              <Link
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
              </Link>

              {TOOL_SUITES.map((suite) => {
                const isExpanded = expandedMobileSuite === suite.id
                return (
                  <div key={suite.id} className="flex flex-col">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedMobileSuite((current) => (current === suite.id ? null : suite.id))
                      }
                      aria-expanded={isExpanded}
                      aria-controls={`mobile-suite-${suite.id}`}
                      className="flex items-center justify-between rounded-lg px-3 py-2.5 text-left text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer"
                    >
                      <span>{suite.label} tools</span>
                      <ChevronDown
                        className={`h-4 w-4 transition-transform duration-150 ${
                          isExpanded ? 'rotate-180 text-foreground' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>
                    {isExpanded && (
                      <ul
                        id={`mobile-suite-${suite.id}`}
                        className="mt-1 mb-2 ml-3 flex flex-col gap-0.5 border-l border-border pl-3"
                      >
                        {suite.tools.map((tool) => {
                          const Icon = tool.icon
                          const isCurrent = normalizedPathname === tool.href
                          return (
                            <li key={tool.href}>
                              <Link
                                href={tool.href}
                                onClick={() => setIsMobileMenuOpen(false)}
                                aria-current={isCurrent ? 'page' : undefined}
                                className={`flex items-center gap-2 rounded-lg px-2.5 py-2 text-[14px] transition-colors duration-150 ${
                                  isCurrent
                                    ? 'bg-surface-2 font-semibold text-foreground'
                                    : 'text-muted hover:bg-surface-2 hover:text-foreground'
                                }`}
                              >
                                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                                <span className="truncate">{tool.name}</span>
                              </Link>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )
              })}

              <Link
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
              </Link>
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
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  )
}
