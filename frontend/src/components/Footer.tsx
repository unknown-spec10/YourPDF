import AppLink from '@/components/AppLink'
import { PRIVACY_COPY } from '@/lib/privacyCopy'

export default function Footer() {
  const currentYear = new Date().getFullYear()

  return (
    <footer className="w-full border-t border-border/70 bg-background">
      <div className="mx-auto max-w-7xl px-5 py-10 sm:px-6">
        <div className="flex flex-col gap-8 md:flex-row md:items-start md:justify-between">
          <div className="max-w-xs">
            <p className="text-[15px] font-semibold tracking-tight text-foreground">YourPDF</p>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              Free, open-source PDF utilities. No account, no tracking, no data stored.
            </p>
            <p className="mt-3 text-xs text-muted">
              Developed by <span className="font-medium text-foreground">Deep Podder</span>
              {' · '}
              <a
                href="mailto:conect.deeppodder@gmail.com"
                className="inline-flex min-h-6 items-center transition-colors hover:text-foreground"
              >
                conect.deeppodder@gmail.com
              </a>
            </p>
          </div>

          <nav className="grid grid-cols-2 gap-8 text-sm sm:gap-16" aria-label="Footer">
            <div className="flex flex-col gap-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted">Product</p>
              <AppLink href="/tools" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                Tools
              </AppLink>
              <AppLink href="/workflows" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                Workflows
              </AppLink>
              <AppLink href="/tools?category=pdf" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                PDF tools
              </AppLink>
              <AppLink href="/tools?category=image" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                Image tools
              </AppLink>
              <AppLink href="/tools?category=office" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                Office tools
              </AppLink>
              <AppLink href="/how-it-works" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                How it works
              </AppLink>
            </div>
            <div className="flex flex-col gap-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted">Project</p>
              <AppLink href="/how-it-works#privacy" className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground">
                Privacy
              </AppLink>
              <a
                href="https://github.com/unknown-spec10/YourPDF"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-6 items-center text-muted transition-colors hover:text-foreground"
              >
                GitHub
              </a>
            </div>
          </nav>
        </div>

        <div className="mt-10 flex flex-col gap-2 border-t border-border/70 pt-6 text-xs text-muted sm:flex-row sm:items-center sm:justify-between">
          <span>YourPDF &copy; {currentYear} · Open source</span>
          <span>{PRIVACY_COPY.footerStatus}</span>
        </div>
      </div>
    </footer>
  )
}
