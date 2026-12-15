'use client'

import { useCallback, useId, useState } from 'react'
import { useDropzone, type Accept, type FileRejection } from 'react-dropzone'
import { UploadCloud, AlertCircle } from 'lucide-react'
import { MAX_BATCH_FILES, MAX_FILE_SIZE_MB, MAX_TOTAL_UPLOAD_BYTES } from '@/lib/limits'

export type FileRejectionReason = 'too-large' | 'invalid-type' | 'other'

export interface RejectedFile {
  file: File
  reason: FileRejectionReason
}

function classifyRejection(rejection: FileRejection): FileRejectionReason {
  if (rejection.errors.some((error) => error.code === 'file-invalid-type')) {
    return 'invalid-type'
  }
  if (rejection.errors.some((error) => error.code === 'file-too-large')) {
    return 'too-large'
  }
  return 'other'
}

interface DropZoneProps {
  onFileAccepted: (file: File) => void
  /** Multi-file tools add every accepted file instead of only the first. */
  onFilesAccepted?: (files: File[]) => void
  /** Files refused by `accept`/`maxSize`, even when other files in the same drop were accepted. */
  onFilesRejected?: (rejections: RejectedFile[]) => void
  multiple?: boolean
  /** Displays batch file capacity alongside the per-file size limit in the footer. */
  batchEnabled?: boolean
  accept?: Accept
  maxSize?: number // In bytes
  /** Overrides the default "N MB per request" caption; batch mode uses "30 MB per file". */
  sizeLimitLabel?: string
  disabled?: boolean
  placeholderText?: string
  error?: string | null
  headingLevel?: 'h2' | 'h3' | 'h4'
}

export default function DropZone({
  onFileAccepted,
  onFilesAccepted,
  onFilesRejected,
  multiple = false,
  batchEnabled = false,
  accept = { 'application/pdf': ['.pdf'] },
  // Defaults to the service budget rather than a rounder number: the old 50 MB default let a
  // user pick a file the service refuses, and the refusal came from the hosting layer before
  // the app could explain it.
  maxSize = MAX_TOTAL_UPLOAD_BYTES,
  sizeLimitLabel,
  disabled = false,
  placeholderText = 'Drop your PDF here',
  error = null,
  headingLevel = 'h2',
}: DropZoneProps) {
  const Heading = headingLevel
  const messageId = useId()
  const [localError, setLocalError] = useState<string | null>(null)
  const limitLabel =
    sizeLimitLabel ??
    (batchEnabled
      ? `${MAX_FILE_SIZE_MB} MB per file`
      : `${maxSize / 1024 / 1024} MB per request`)
  const footerLimitText = batchEnabled
    ? `1 to ${MAX_BATCH_FILES} files · Maximum ${limitLabel}`
    : `Maximum ${limitLabel}`

  const onDrop = useCallback(
    (acceptedFiles: File[], rejectedFiles: FileRejection[]) => {
      if (disabled) return

      if (acceptedFiles.length > 0) {
        if (multiple && onFilesAccepted) onFilesAccepted(acceptedFiles)
        else onFileAccepted(acceptedFiles[0])
      }

      // A mixed drop used to clear the error as soon as one file was accepted, so the
      // unsupported files vanished silently. Report both outcomes: the good files are still
      // queued, and the user is told exactly what was left out.
      if (rejectedFiles.length > 0) {
        const rejection = rejectedFiles[0].errors[0]
        if (rejection?.code === 'file-too-large') {
          setLocalError(`File is too large. The limit is ${limitLabel}.`)
        } else if (rejection?.code === 'file-invalid-type') {
          const extensions = Object.values(accept)
            .flat()
            .filter((value) => value.startsWith('.'))
            .join(', ')
            .toUpperCase()
          setLocalError(`Invalid file type. Only ${extensions} files are supported.`)
        } else {
          setLocalError(rejection?.message || 'Error uploading file.')
        }
        onFilesRejected?.(
          rejectedFiles
            .filter((item) => Boolean(item.file))
            .map((item) => ({ file: item.file, reason: classifyRejection(item) })),
        )
      } else {
        setLocalError(null)
      }
    },
    [onFileAccepted, onFilesAccepted, onFilesRejected, multiple, disabled, accept, limitLabel]
  )

  const { getRootProps, getInputProps, isDragActive, isDragReject } = useDropzone({
    onDrop,
    accept,
    maxSize,
    multiple,
    disabled,
  })

  const shownError = localError ?? error
  const hasError = Boolean(shownError) || isDragReject
  // The heading is the aria-describedby target while hasError, so it must carry
  // the rejection reason during a rejected drag — not "Release to upload",
  // which would announce the opposite of what will happen on release.
  const headingText = shownError
    ? shownError
    : isDragReject
      ? 'This file type is not supported — try another file'
      : isDragActive
        ? 'Release to upload your file'
        : placeholderText

  return (
    <div
      {...getRootProps({
        role: 'button',
        tabIndex: disabled ? -1 : 0,
        'aria-label': placeholderText,
        'aria-disabled': disabled,
        'aria-describedby': hasError ? messageId : undefined,
      })}
      className={`w-full rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      }`}
    >
      {/* Explicit tabIndex -1: the root is the single tab stop regardless of
          react-dropzone's getInputProps defaults. */}
      <input {...getInputProps({ 'aria-label': placeholderText, tabIndex: -1 })} />
      <div
        className={`flex flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center transition-all duration-200 ease-out motion-reduce:transform-none motion-reduce:scale-100 motion-reduce:translate-y-0 motion-reduce:transition-none sm:p-10 ${
          disabled
            ? 'cursor-not-allowed opacity-50'
            : 'hover:scale-[1.005] hover:-translate-y-px active:scale-[0.998]'
        } ${
          hasError
            ? 'border-danger bg-danger-subtle'
            : isDragActive
              ? 'border-[var(--accent-signal)] bg-accent-subtle'
              : `border-input-border bg-surface ${disabled ? '' : 'hover:border-[var(--accent-signal)]'}`
        }`}
        style={{ boxShadow: isDragActive ? 'var(--shadow-lg)' : 'var(--shadow-sm)' }}
      >
        <div
          className={`flex h-12 w-12 items-center justify-center rounded-xl transition-colors duration-200 ${
            hasError
              ? 'bg-danger-subtle text-danger'
              : isDragActive
                ? 'bg-accent text-accent-foreground'
                : 'bg-surface-2 text-muted'
          }`}
        >
          {hasError ? (
            <AlertCircle className="h-6 w-6" />
          ) : (
            <UploadCloud
              className={`h-6 w-6 transition-transform duration-300 motion-reduce:transform-none motion-reduce:scale-100 motion-reduce:translate-y-0 motion-reduce:transition-none ${
                isDragActive ? '-translate-y-0.5 scale-110' : 'animate-float-soft'
              }`}
            />
          )}
        </div>

        <Heading
          id={messageId}
          className="mt-4 text-[15px] font-semibold tracking-tight text-foreground"
          // A rejected file used to open a blocking alert. The same sentence is now announced
          // from here, where it also stays on screen after the user dismisses nothing.
          role={hasError ? 'alert' : undefined}
          aria-live={hasError ? 'polite' : undefined}
        >
          {headingText}
        </Heading>
        <p className="mt-1 text-sm text-muted">or click to browse from your device</p>
        <p className="mt-3 font-mono text-xs tabular-nums text-muted">
          {footerLimitText}
        </p>
      </div>
    </div>
  )
}
