'use client'

import Link from 'next/link'
import { motion } from 'framer-motion'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Cpu,
  ShieldCheck,
  UploadCloud,
  Server,
  Trash2,
  Lock,
  EyeOff,
} from 'lucide-react'

export default function HowItWorksPage() {
  const containerVariants = {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: {
        staggerChildren: 0.08,
      },
    },
  }

  const itemVariants = {
    hidden: { opacity: 0, y: 16 },
    show: { opacity: 1, y: 0, transition: { duration: 0.4, ease: 'easeOut' as const } },
  }

  const guardrails = [
    {
      value: '30 MB',
      label: 'per request',
      detail: 'The total upload cap. The host itself rejects anything above 32 MiB, so the API refuses first with a message you can act on.',
    },
    {
      value: '100 pages',
      label: 'per rasterising job',
      detail: 'PDF-to-images and Office-to-images stop at 100 slides or pages, so one request cannot exhaust the instance or your browser tab.',
    },
    {
      value: '5 MB',
      label: 'of editor text',
      detail: 'Markdown and HTML content is a form field, not a file, so it has its own cap — checked in the router and again in the worker.',
    },
  ]

  const lifecycle = [
    { icon: UploadCloud, title: 'Upload', detail: 'One multipart POST; the file lands in a per-request temp directory.' },
    { icon: ShieldCheck, title: 'Validate', detail: 'Type, size and page budget are checked before any work starts.' },
    { icon: Cpu, title: 'Process', detail: 'The task runs inline; heavy PDF jobs use an isolated worker with a timeout.' },
    { icon: ArrowRight, title: 'Stream', detail: 'Bytes return in the same response — no job id, no polling, no expiring link.' },
    { icon: Trash2, title: 'Delete', detail: 'Upload and output are removed in a finally block, on success or failure.' },
  ]

  return (
    <div className="mx-auto w-full max-w-4xl px-5 py-12 sm:px-6 md:py-16">
      {/* Header */}
      <div className="mb-10">
        <Link href="/" className="mb-4 inline-flex items-center gap-2 text-sm font-medium text-muted transition-colors hover:text-foreground">
          <ArrowLeft className="h-4 w-4" />
          <span>Back to home</span>
        </Link>
        <motion.h1
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="text-3xl font-extrabold tracking-tight text-foreground md:text-4xl"
        >
          How it works
        </motion.h1>
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.4, delay: 0.08 }}
          className="mt-2 max-w-2xl text-[15px] leading-relaxed text-muted md:text-base"
        >
          One request, one job. Your file is validated, processed in a single synchronous request, streamed back, and deleted. There is no database, queue or result store behind any tool.
        </motion.p>
      </div>

      <motion.div
        variants={containerVariants}
        initial="hidden"
        animate="show"
        className="flex flex-col gap-4 md:gap-5"
      >
        {/* Core principles */}
        <motion.section variants={itemVariants} className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-5">
          <div className="rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-success-subtle text-success">
              <UploadCloud className="h-5 w-5" strokeWidth={1.8} />
            </div>
            <div className="mt-4">
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">1. Upload and validate</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                Each tool is one multipart request. Before anything runs, the API checks the file type, the total size and — for rasterising jobs — the page budget. Invalid input is refused with a specific 400 or 413 message, never a silent failure.
              </p>
            </div>
          </div>

          <div className="rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-subtle text-accent">
              <Server className="h-5 w-5" strokeWidth={1.8} />
            </div>
            <div className="mt-4">
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">2. Process in the request</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                The task runs synchronously and returns the bytes. A few heavy PDF operations — Markdown, redaction, comparison, web capture and the workflow chain — run in an isolated worker process with a deadline, so a hang or crash cannot take the API down.
              </p>
            </div>
          </div>
        </motion.section>

        {/* Deep dive — the footer's "Privacy" link lands here: this section is the
            privacy story (no storage layer, upload deleted in `finally`). */}
        <motion.section id="privacy" variants={itemVariants} className="rounded-2xl border border-border bg-surface p-6 shadow-sm md:p-8">
          <h2 className="flex items-center gap-2.5 text-lg font-semibold tracking-tight text-foreground md:text-xl">
            <ShieldCheck className="h-5 w-5 text-accent" />
            <span>No job queue, no storage layer</span>
          </h2>

          <div className="mt-5 flex flex-col gap-5 text-sm leading-relaxed text-muted">
            <p>
              There is no <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[13px] text-foreground">202 Accepted</code>, no status endpoint and no download URL to expire. The response to the upload <em>is</em> the result: the router streams the finished file back with an attachment filename while the request is still open.
            </p>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-xl border border-border bg-background p-4">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                  <Lock className="h-4 w-4 text-accent" />
                  <span>Streamed responses</span>
                </div>
                <span className="mt-2 block text-[13px] leading-relaxed">File bytes are chunked back in the same request. Large archives are not capped by the host&apos;s non-streamed response limit.</span>
              </div>

              <div className="rounded-xl border border-border bg-background p-4">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                  <EyeOff className="h-4 w-4 text-accent" />
                  <span>No storage layer</span>
                </div>
                <span className="mt-2 block text-[13px] leading-relaxed">No database, no job queue, no object bucket and no result history — there is nothing to query, leak or back up.</span>
              </div>

              <div className="rounded-xl border border-border bg-background p-4">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                  <Trash2 className="h-4 w-4 text-danger" />
                  <span>Delete in <code className="text-[12px]">finally</code></span>
                </div>
                <span className="mt-2 block text-[13px] leading-relaxed">The upload and any temp output are removed as the request unwinds — on success and on failure, not on a background timer.</span>
              </div>
            </div>

            <p>
              Processing happens in a single container that serves both the UI and the API. The same <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[13px] text-foreground">web/Dockerfile</code> used in production is in the repository, so the whole service can be run locally.
            </p>
          </div>
        </motion.section>

        {/* Guardrails */}
        <motion.section variants={itemVariants} className="rounded-2xl border border-border bg-surface p-6 shadow-sm md:p-8">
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
        </motion.section>

        {/* Data lifecycle */}
        <motion.section variants={itemVariants} className="flex flex-col gap-4">
          <h3 className="text-[15px] font-semibold tracking-tight text-foreground">Data lifecycle</h3>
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
        </motion.section>

        {/* Call to action */}
        <motion.section variants={itemVariants} className="pt-6 text-center">
          <Link
            href="/tools"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-foreground px-6 text-sm font-semibold text-background shadow-md transition-all duration-150 hover:opacity-90 active:scale-[0.98]"
          >
            Browse tools
            <ArrowUpRight className="h-4 w-4" />
          </Link>
        </motion.section>
      </motion.div>
    </div>
  )
}
