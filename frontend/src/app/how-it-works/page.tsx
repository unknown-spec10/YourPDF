import AppLink from '@/components/AppLink'
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Cpu,
  ShieldCheck,
  UploadCloud,
  Server,
  Trash2,
  Lock,
  EyeOff,
} from 'lucide-react'
import { PRIVACY_COPY } from '@/lib/privacyCopy'

const PRIVACY_CARD_ICONS = {
  'direct-downloads': { Icon: Lock, className: 'text-accent' },
  'zero-storage': { Icon: EyeOff, className: 'text-accent' },
  'deleted-immediately': { Icon: Trash2, className: 'text-danger' },
} as const

export default function HowItWorksPage() {
  const guardrails = [
    {
      value: '30 MB',
      label: 'per request',
      detail: 'All files together in one upload. We check the size first and show a clear message if it is over the limit.',
    },
    {
      value: '100 pages',
      label: 'per image conversion',
      detail: 'PDF-to-images and Office-to-images stop at 100 slides or pages so each conversion stays fast and reliable.',
    },
    {
      value: '5 MB',
      label: 'of editor text',
      detail: 'Markdown and HTML text pasted into the editor has its own 5 MB limit separate from uploaded files.',
    },
  ]

  const lifecycle = [
    { icon: UploadCloud, title: 'Upload', detail: 'Choose your file and start any tool; it is held only in temporary space for this task.' },
    { icon: ShieldCheck, title: 'Check', detail: 'File type, size, and page limits are checked before any work begins.' },
    { icon: Cpu, title: 'Process', detail: 'Your file is processed right away; heavy PDF jobs run in an isolated space with a safety time limit.' },
    { icon: ArrowRight, title: 'Download', detail: 'Your finished file streams straight back to your browser — no waiting queue or expiring link.' },
    { icon: Trash2, title: 'Delete', detail: 'Your original file and finished result are deleted immediately when the task ends, whether it succeeds or fails.' },
  ]

  return (
    <div className="mx-auto w-full max-w-4xl px-5 py-12 sm:px-6 md:py-16">
      {/* Header */}
      <div className="mb-10">
        <AppLink href="/" className="mb-4 inline-flex items-center gap-2 text-sm font-medium text-muted transition-colors hover:text-foreground">
          <ArrowLeft className="h-4 w-4" />
          <span>Back to home</span>
        </AppLink>
        <h1 className="text-3xl font-extrabold tracking-tight text-foreground md:text-4xl">
          How it works
        </h1>
        <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-muted md:text-base">
          {PRIVACY_COPY.howItWorksIntro}
        </p>
      </div>

      <div className="flex flex-col gap-4 md:gap-5">
        {/* Core principles */}
        <section className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-5">
          <div className="rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-success-subtle text-success">
              <UploadCloud className="h-5 w-5" strokeWidth={1.8} />
            </div>
            <div className="mt-4">
              <h2 className="text-[16px] font-semibold tracking-tight text-foreground">1. Upload and check</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                Choose your file and start any tool. We check the file type and size before work begins and show a clear message if something is too large or unsupported.
              </p>
            </div>
          </div>

          <div className="rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-subtle text-accent-text">
              <Server className="h-5 w-5" strokeWidth={1.8} />
            </div>
            <div className="mt-4">
              <h2 className="text-[16px] font-semibold tracking-tight text-foreground">2. Process and download</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                Your file is processed right away and sent straight back as a download. Heavy jobs run in an isolated space with a safety time limit so the service stays reliable.
              </p>
            </div>
          </div>
        </section>

        {/* Deep dive — the footer's "Privacy" link lands here */}
        <section id="privacy" className="rounded-2xl border border-border bg-surface p-6 shadow-sm md:p-8">
          <h2 className="flex items-center gap-2.5 text-lg font-semibold tracking-tight text-foreground md:text-xl">
            <ShieldCheck className="h-5 w-5 text-accent" />
            <span>{PRIVACY_COPY.privacySectionHeading}</span>
          </h2>

          <div className="mt-4 flex flex-col gap-5 text-sm leading-relaxed text-muted">
            <p>{PRIVACY_COPY.privacySectionIntro}</p>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              {PRIVACY_COPY.privacyCards.map((card) => {
                const { Icon, className } = PRIVACY_CARD_ICONS[card.id]
                return (
                  <div key={card.id} className="rounded-xl border border-border bg-background p-4">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                      <Icon className={`h-4 w-4 ${className}`} aria-hidden="true" />
                      <span>{card.title}</span>
                    </div>
                    <span className="mt-2 block text-[13px] leading-relaxed">{card.description}</span>
                  </div>
                )
              })}
            </div>

            <details className="group rounded-xl border border-border bg-background">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-4 py-3 text-[13px] font-medium text-muted transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <span>Technical architecture details</span>
                <ChevronDown
                  className="h-4 w-4 shrink-0 text-muted transition-transform duration-200 group-open:rotate-180 motion-reduce:transition-none"
                  aria-hidden="true"
                />
              </summary>
              <div className="flex flex-col gap-3 border-t border-border px-4 py-4 text-[13px] leading-relaxed text-muted">
                <p>
                  Each tool runs as a single synchronous <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">multipart</code> POST request. There is no <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">202 Accepted</code>, no status endpoint, and no download URL to expire: the router streams the finished file back with an attachment filename while the request is still open, avoiding non-streamed host response size limits.
                </p>
                <p>
                  Before processing starts, the API validates file type, aggregate upload size, and render page budgets, refusing invalid requests with specific <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">400</code> or <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">413</code> errors. Heavy PDF operations (Markdown, redaction, comparison, web capture, and workflow chains) run in an isolated worker process with a deadline so a hang or crash cannot take the API down.
                </p>
                <p>
                  Uploads and temporary outputs are removed in a <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">finally</code> block as the request unwinds — on success and on failure, not on a background timer. Both the UI and API run in a single container built from the same <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-foreground">web/Dockerfile</code> in the repository, so you can audit or self-host the whole service locally.
                </p>
              </div>
            </details>
          </div>
        </section>

        {/* Guardrails */}
        <section className="rounded-2xl border border-border bg-surface p-6 shadow-sm md:p-8">
          <h2 className="flex items-center gap-2.5 text-lg font-semibold tracking-tight text-foreground md:text-xl">
            <ShieldCheck className="h-5 w-5 text-accent" />
            <span>Guardrails, stated up front</span>
          </h2>
          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
            {guardrails.map((item) => (
              <div key={item.value} className="rounded-xl border border-border bg-background p-4">
                <p className="text-lg font-bold tracking-tight text-foreground">{item.value}</p>
                <p className="text-[13px] font-semibold text-accent">{item.label}</p>
                <p className="mt-2 text-[13px] leading-relaxed text-muted">{item.detail}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Data lifecycle */}
        <section className="flex flex-col gap-4">
          <h2 className="text-[15px] font-semibold tracking-tight text-foreground">Data lifecycle</h2>
          <div className="flex flex-col items-stretch gap-2 rounded-2xl border border-border bg-surface p-4 shadow-sm md:flex-row md:items-stretch md:p-5">
            {lifecycle.map((step, index) => {
              const Icon = step.icon
              return (
                <div key={step.title} className="contents">
                  <div className="flex w-full flex-col items-center gap-1.5 rounded-xl border border-border bg-background p-4 text-center">
                    <Icon className="h-4 w-4 text-muted" />
                    <span className="text-[13px] font-semibold text-foreground">{step.title}</span>
                    <span className="text-xs leading-relaxed text-muted">{step.detail}</span>
                  </div>
                  {index < lifecycle.length - 1 && (
                    <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted md:rotate-0" />
                  )}
                </div>
              )
            })}
          </div>
        </section>

        {/* Call to action */}
        <section className="pt-6 text-center">
          <AppLink
            href="/tools"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-accent px-6 text-sm font-semibold text-accent-foreground shadow-md transition-all duration-150 hover:bg-accent-hover active:scale-[0.98] motion-reduce:transform-none motion-reduce:scale-100 motion-reduce:transition-none"
          >
            <span>Browse tools</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </AppLink>
        </section>
      </div>
    </div>
  )
}
