'use client'

import Link from 'next/link'
import { motion } from 'framer-motion'
import {
  ArrowRight,
  FileText,
  Image as ImageIcon,
  Presentation,
  ShieldCheck,
  Server,
  Trash2,
  FileCheck,
  Lock,
  EyeOff
} from 'lucide-react'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, type Tool } from '@/lib/tools'

const FEATURED_PDF_HREFS = ['/merge', '/split', '/compress', '/pdf-to-docx']
const FEATURED_PDF_TOOLS = FEATURED_PDF_HREFS
  .map((href) => PDF_TOOLS.find((tool) => tool.href === href))
  .filter((tool): tool is Tool => Boolean(tool))

export default function Home() {
  const suites = [
    {
      title: 'PDF Tools',
      desc: 'Merge, split, compress, convert, OCR, redact, and sign PDF documents.',
      tools: FEATURED_PDF_TOOLS,
      suiteHref: '/tools?category=pdf',
      suiteLabel: `All ${PDF_TOOLS.length} PDF tools`,
      icon: FileText,
    },
    {
      title: 'Image Tools',
      desc: 'Compress, resize, crop, convert, rotate, and watermark images quickly.',
      tools: IMAGE_TOOLS.slice(0, 4),
      suiteHref: '/tools?category=image',
      suiteLabel: `All ${IMAGE_TOOLS.length} Image tools`,
      icon: ImageIcon,
    },
    {
      title: 'Office Tools',
      desc: 'Merge Word or PowerPoint files and export documents to PDF or images.',
      tools: OFFICE_TOOLS.slice(0, 4),
      suiteHref: '/tools?category=office',
      suiteLabel: `All ${OFFICE_TOOLS.length} Office tools`,
      icon: Presentation,
    },
  ]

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
          {suites.map((suite) => {
            const Icon = suite.icon
            return (
              <motion.div
                key={suite.title}
                variants={itemVariants}
                className="group relative flex flex-col rounded-2xl border border-border bg-surface p-6 shadow-sm transition-all duration-200 hover:-translate-y-1 hover:shadow-lg"
              >
                <div className="mb-5 flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
                  <Icon className="h-5 w-5" strokeWidth={1.8} />
                </div>
                <h3 className="text-[16px] font-semibold tracking-tight text-foreground">{suite.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted">{suite.desc}</p>

                <ul className="mt-5 flex flex-col gap-1.5 border-t border-border pt-4">
                  {suite.tools.map((tool) => {
                    const ToolIcon = tool.icon
                    return (
                      <li key={tool.href}>
                        <Link
                          href={tool.href}
                          className="group/item flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 -mx-2 text-[13px] font-medium text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground"
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}>
                              <ToolIcon className="h-3.5 w-3.5" />
                            </span>
                            <span className="truncate">{tool.name}</span>
                          </span>
                          <ArrowRight className="h-3.5 w-3.5 shrink-0 -translate-x-1 text-accent opacity-0 transition-all duration-150 group-hover/item:translate-x-0 group-hover/item:opacity-100 motion-reduce:transition-none" />
                        </Link>
                      </li>
                    )
                  })}
                </ul>

                <Link
                  href={suite.suiteHref}
                  className="mt-auto inline-flex items-center gap-1.5 border-t border-border pt-4 text-[13px] font-semibold text-accent transition-colors duration-150 hover:text-accent-hover"
                >
                  <span>{suite.suiteLabel}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </motion.div>
            )
          })}
        </motion.div>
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
