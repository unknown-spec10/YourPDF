'use client'

import { Ban, Files, Layers, UploadCloud } from 'lucide-react'

export type WorkspaceDropOverlayVariant = 'add' | 'batch-start' | 'replace' | 'open' | 'blocked'

export interface WorkspaceDropOverlayProps {
  variant: WorkspaceDropOverlayVariant
  heading: string
  description: string
}

export default function WorkspaceDropOverlay({
  variant,
  heading,
  description,
}: WorkspaceDropOverlayProps) {
  const isBlocked = variant === 'blocked'
  const Icon = isBlocked
    ? Ban
    : variant === 'batch-start'
      ? Layers
      : variant === 'add'
        ? Files
        : UploadCloud

  return (
    <div
      aria-hidden="true"
      data-testid="workspace-drop-overlay"
      data-drop-variant={variant}
      data-drop-blocked={isBlocked ? 'true' : 'false'}
      className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm transition-opacity duration-150 motion-reduce:transition-none sm:p-6"
    >
      <div
        className={`flex w-full max-w-md flex-col items-center rounded-2xl border-2 border-dashed px-6 py-8 text-center shadow-lg transition-colors duration-150 motion-reduce:transition-none sm:px-8 sm:py-10 ${
          isBlocked
            ? 'border-border bg-surface/95'
            : 'border-[var(--accent-signal)] bg-surface/95'
        }`}
      >
        <div
          className={`flex h-12 w-12 items-center justify-center rounded-xl transition-colors duration-150 motion-reduce:transition-none ${
            isBlocked
              ? 'bg-warning-subtle text-warning'
              : 'bg-accent text-accent-foreground'
          }`}
        >
          <Icon className="h-6 w-6" aria-hidden="true" />
        </div>
        <p className="mt-4 text-base font-semibold tracking-tight text-foreground">
          {heading}
        </p>
        <p className="mt-1.5 max-w-sm text-sm text-muted">
          {description}
        </p>
      </div>
    </div>
  )
}
