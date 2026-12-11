'use client'

import Link from 'next/link'
import { motion } from 'framer-motion'
import {
  ArrowRight,
  ChevronRight,
  ShieldCheck,
  Server,
  Trash2,
  FileCheck,
  Lock,
  EyeOff,
} from 'lucide-react'
import { HOMEPAGE_SUITES } from '@/lib/tools'

export default function Home() {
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
    hidden: { opacity: 0, y: 18 },
    show: { opacity: 1, y: 0, transition: { duration: 0.45, ease: 'easeOut' as const } },
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-14 sm:px-6 md:py-24">
      {/* 1. Hero Section */}
      <section className="mb-20 flex flex-col items-center text-center md:mb-28">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45 }}
          className="mb-6 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3.5 py-1.5 text-[13px] font-medium text-muted"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          <span>Privacy-first · Open source</span>
        </motion.div>

        <motion.h1
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.06 }}
          className="max-w-3xl text-4xl leading-[1.05] font-extrabold tracking-tight text-foreground sm:text-5xl md:text-6xl"
        >
          Your PDF tools.
          <br />
          <span className="text-muted">Private by default.</span>
        </motion.h1>

        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5, delay: 0.14 }}
          className="mt-5 max-w-xl text-base leading-relaxed text-muted md:text-lg"
        >
          No account. No subscription. No trackers. Files are processed on our servers and hard-deleted the moment your task finishes.
        </motion.p>

        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.2 }}
          className="mt-8 flex w-full flex-col gap-3 sm:w-auto sm:flex-row"
        >
          <Link
            href="/tools"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-accent px-6 text-sm font-semibold text-accent-foreground shadow-md transition-all duration-150 hover:bg-accent-hover active:scale-[0.98]"
          >
            <span>Get started</span>
            <ArrowRight className="h-4 w-4" />
          </Link>
          <Link
            href="/how-it-works"
            className="inline-flex h-11 items-center justify-center rounded-lg border border-border bg-surface px-6 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
          >
            How it works
          </Link>
        </motion.div>
      </section>

      {/* 2. Categorized Features Showcase */}
      <section className="mb-20 md:mb-28">
        <div className="mb-10 text-center">
          <h2 className="text-2xl font-bold tracking-tight text-foreground md:text-[28px]">
            Complete toolkit for every workflow
          </h2>
          <p className="mx-auto mt-2 max-w-lg text-[15px] leading-relaxed text-muted">
            Professional utilities grouped into focused, high-signal workflows.
          </p>
        </div>

        <motion.div
          variants={containerVariants}
          initial="hidden"
          whileInView="show"
          viewport={{ once: true, margin: '-80px' }}
          className="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-5"
        >
          {HOMEPAGE_SUITES.map((suite) => (
            <motion.article
              key={suite.id}
              variants={itemVariants}
              className="flex flex-col justify-between rounded-2xl border border-border bg-surface p-5 shadow-sm"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[16px] font-semibold tracking-tight text-foreground">
                    {suite.title}
                  </h3>
                  <span className="shrink-0 rounded-full border border-border bg-background px-2.5 py-0.5 text-[11px] font-medium text-muted">
                    {suite.toolCount} tools
                  </span>
                </div>
                <p className="mt-1 text-[13px] leading-relaxed text-muted">
                  {suite.description}
                </p>

                <ul className="mt-4 divide-y divide-border/60 border-t border-border/60">
                  {suite.featuredTools.map((tool) => {
                    const Icon = tool.icon
                    return (
                      <li key={tool.href}>
                        <Link
                          href={tool.href}
                          className="group flex items-center justify-between rounded-md py-2.5 text-[13px] font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          <span className="flex items-center gap-2.5">
                            <Icon
                              className="h-4 w-4 shrink-0 text-accent/80 transition-colors group-hover:text-accent"
                              aria-hidden="true"
                            />
                            <span>{tool.name}</span>
                          </span>
                          <ChevronRight
                            className="h-3.5 w-3.5 shrink-0 text-muted transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                            aria-hidden="true"
                          />
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              </div>

              <div className="mt-3 border-t border-border/60 pt-3">
                <Link
                  href={suite.href}
                  className="group inline-flex items-center gap-1.5 text-[12.5px] font-medium text-accent transition-colors hover:text-accent-hover"
                >
                  <span>
                    Explore all {suite.toolCount} {suite.shortLabel} tools
                  </span>
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </Link>
              </div>
            </motion.article>
          ))}
        </motion.div>

        {/* Custom Workflows Callout Strip */}
        <div className="mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl border border-border bg-surface px-5 py-3.5 shadow-sm sm:flex-row sm:items-center">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
            <h3 className="text-[14px] font-semibold tracking-tight text-foreground">
              Custom Workflows
            </h3>
            <span aria-hidden="true" className="hidden text-border sm:inline">
              ·
            </span>
            <p className="text-[13px] text-muted">
              Chain multiple PDF steps once and run the recipe on any file.
            </p>
          </div>
          <Link
            href="/workflows"
            className="group inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium text-accent transition-colors hover:text-accent-hover"
          >
            <span>Open Workflows</span>
            <ArrowRight
              className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>
        </div>
      </section>

      {/* 3. How Privacy Works Section */}
      <section className="mb-16 rounded-2xl border border-border bg-surface p-6 shadow-sm sm:p-8 md:mb-24 md:p-12">
        <div className="mb-10 max-w-2xl">
          <h2 className="text-2xl font-bold tracking-tight text-foreground md:text-[28px]">
            How privacy works
          </h2>
          <p className="mt-2 text-[15px] leading-relaxed text-muted">
            Unlike commercial platforms that capture your documents, YourPDF processes every tool server-side in an isolated, ephemeral space — nothing is stored, and results come straight back to you.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 md:gap-5">
          {/* Server-Side Flow: ephemeral processing */}
          <div className="flex flex-col rounded-xl border border-border bg-background p-6">
            <div>
              <div className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-success-subtle px-3 py-1 text-xs font-semibold text-success">
                <Server className="h-3.5 w-3.5" />
                <span>Server-side ephemeral processing</span>
              </div>
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">Every tool runs server-side</h3>
              <p className="mb-6 mt-2 text-sm leading-relaxed text-muted">
                Uploads are processed on our servers in an isolated temp space, and the finished file comes straight back in the same response — no queue, no polling.
              </p>
            </div>

            {/* Diagram */}
            <div className="mt-auto flex flex-col items-stretch gap-2 rounded-xl border border-border bg-surface p-3 text-center text-xs font-medium sm:flex-row sm:items-center">
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Your file</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-success-subtle px-2 py-2.5 text-success">
                <Server className="h-4 w-4" />
                <span>Secure server</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Download</span>
              </div>
            </div>
          </div>

          {/* Server-Side Flow: immediate deletion */}
          <div className="flex flex-col rounded-xl border border-border bg-background p-6">
            <div>
              <div className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-accent-subtle px-3 py-1 text-xs font-semibold text-accent">
                <Trash2 className="h-3.5 w-3.5" />
                <span>Deleted immediately, never stored</span>
              </div>
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">Nothing kept after your task</h3>
              <p className="mb-6 mt-2 text-sm leading-relaxed text-muted">
                No database, no output folder, no download links to expire. Temp files are hard-deleted the moment your task finishes (best-effort on every request).
              </p>
            </div>

            {/* Diagram */}
            <div className="mt-auto flex flex-col items-stretch gap-2 rounded-xl border border-border bg-surface p-3 text-center text-xs font-medium sm:flex-row sm:items-center">
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Process</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-danger-subtle px-2 py-2.5 text-danger">
                <Trash2 className="h-4 w-4" />
                <span>Immediate delete</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <FileCheck className="h-4 w-4" />
                <span>Nothing left</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Trust Signals Section */}
      <section className="grid grid-cols-1 gap-8 border-t border-border pt-12 text-left md:grid-cols-3 md:pt-16">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <ShieldCheck className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">Open source</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Every line of code is open-source on GitHub. You can review, contribute, or run it locally yourself.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <EyeOff className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">No account, no subscription</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Process files immediately - no sign-up, no subscription and zero tracking cookies.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <Lock className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">Zero data persistence</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              We collect nothing. Files processed server-side are permanently wiped from disks as soon as tasks exit.
            </p>
          </div>
        </div>
      </section>
    </div>
  )
}
