import AppLink from '@/components/AppLink'
import { ArrowLeft, ArrowRight, Compass } from 'lucide-react'

export default function NotFound() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col items-center justify-center px-5 py-20 text-center sm:px-6 md:py-28">
      <div className="mb-6 flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-surface-2 text-accent">
        <Compass className="h-7 w-7" strokeWidth={1.8} aria-hidden="true" />
      </div>
      <p className="text-sm font-semibold tracking-widest text-accent">404</p>
      <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-foreground md:text-4xl">
        This page took a wrong turn
      </h1>
      <p className="mt-3 max-w-md text-[15px] leading-relaxed text-muted md:text-base">
        We couldn&apos;t find the page you were looking for. It may have moved, or the link may be out of date.
      </p>
      <div className="mt-8 flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
        <AppLink
          href="/tools/"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-accent px-6 text-sm font-semibold text-accent-foreground shadow-md transition-all duration-150 hover:bg-accent-hover active:scale-[0.98]"
        >
          <span>Browse tools</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </AppLink>
        <AppLink
          href="/"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-lg border border-border bg-surface px-6 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Back to home</span>
        </AppLink>
      </div>
    </div>
  )
}
