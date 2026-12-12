'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, Eye, EyeOff, Key, Unlock } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { handoffResultFile } from '@/lib/chainHandoff'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY, MAX_FILE_SIZE_MB } from '@/lib/limits'
import { resolveReturnTool, type Tool } from '@/lib/tools'

type UnlockArgs = { file: File; password: string }

const unlockSubmitter = ({ file, password }: UnlockArgs) =>
  submitJob('/api/v1/unlock', buildSingleFileFormData(file, { password }))

export default function UnlockPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [returnTool, setReturnTool] = useState<Tool | null>(null)
  const [isReturning, setIsReturning] = useState(false)
  const [returnError, setReturnError] = useState<string | null>(null)

  const job = useFileJob<UnlockArgs>(unlockSubmitter)

  useEffect(() => {
    const syncReturnTo = () => {
      const raw = new URLSearchParams(window.location.search).get('returnTo')
      setReturnTool(resolveReturnTool(raw))
    }
    syncReturnTo()
    window.addEventListener('popstate', syncReturnTo)
    return () => window.removeEventListener('popstate', syncReturnTo)
  }, [])

  const downloadFileName = outputFileName('unlocked', file?.name)

  const handleSubmit = async () => {
    // The password is optional: restriction-only PDFs (an owner password but no open
    // password) unlock without one, and an empty field is unrepresentable over multipart.
    if (!file) return
    setReturnError(null)
    await job.submit({ file, password })
  }

  const handleReturnToTool = async () => {
    if (!returnTool || !job.resultBlob) return
    setIsReturning(true)
    setReturnError(null)
    try {
      const handed = await handoffResultFile(
        returnTool.href,
        job.resultBlob,
        job.fileName ?? downloadFileName,
        (href) => router.push(href),
        downloadFileName,
      )
      if (!handed) {
        setReturnError(
          `This unlocked PDF is too large for automatic handoff (${MAX_FILE_SIZE_MB} MB limit) — download it and open ${returnTool.name} manually.`,
        )
      }
    } catch {
      setReturnError(
        `Could not prepare this file for ${returnTool.name} — download it and open it there manually.`,
      )
    } finally {
      setIsReturning(false)
    }
  }

  const handleReset = () => {
    setFile(null)
    setPassword('')
    setShowPassword(false)
    setIsPreviewOpen(false)
    setReturnError(null)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<Unlock className="h-5 w-5" />}
        title="Unlock PDF"
        subtitle="Remove passwords, encryption, and security locks from your PDF document."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/unlock',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { password }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'unlocked',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta="encrypted — preview locked"
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Unlock PDF"
        dropzoneHint="Enter the current password to decrypt. If the PDF only restricts editing or printing, it opens without one."
        busyMessage="Decrypting PDF..."
        doneTitle="PDF Unlocked!"
        doneBody={
          returnTool ? (
            <>
              Your decrypted PDF is ready. Continue in {returnTool.name} or download it below.
              {returnError ? (
                <span role="alert" className="mt-2 block text-xs font-medium text-danger">
                  {returnError}
                </span>
              ) : null}
            </>
          ) : (
            'Your decrypted PDF is ready and has no password locks. Click below to download.'
          )
        }
        downloadLabel="Download Unlocked PDF"
        doneActions={
          <>
            {returnTool && job.resultBlob && (
              <button
                type="button"
                disabled={isReturning}
                onClick={() => void handleReturnToTool()}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
              >
                <span>
                  {isReturning ? `Opening ${returnTool.name}...` : `Continue in ${returnTool.name}`}
                </span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <PreviewAction onClick={() => setIsPreviewOpen(true)} />
          </>
        }
        errorTitle="Decryption Failed"
        settings={
          <>
            <span className="text-[13px] font-semibold">01 — Password</span>
            <FormField
              label={
                <>
                  <Key className="h-4 w-4 text-muted" aria-hidden="true" />
                  <span>Enter current password</span>
                </>
              }
              labelClassName="flex items-center gap-2 text-[13px] font-semibold"
            >
              {(fieldProps) => (
                <div className="relative">
                  <input
                    {...fieldProps}
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter the password to decrypt this PDF"
                    className="w-full h-11 pl-3.5 pr-11 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    title={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-foreground transition-colors cursor-pointer p-1"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              )}
            </FormField>
          </>
        }
        preview={{
          title: '02 — File status',
          aside: 'locked',
          children: (
            <div className="min-h-[180px] sm:min-h-[240px] flex flex-col items-center justify-center text-center gap-2.5 p-6 rounded-lg border border-border bg-background">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-surface-2 text-muted">
                <Unlock className="h-5 w-5" />
              </div>
              <p className="text-sm font-semibold">Encrypted file ready</p>
              <p className="text-xs text-muted max-w-[32ch] leading-relaxed">
                {password
                  ? 'Password entered. Submit to decrypt and preview the unlocked result.'
                  : 'Enter the current password, then unlock to preview and download.'}
              </p>
              <p className="font-mono text-[11px] tabular-nums text-muted">{file?.name}</p>
            </div>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={downloadFileName}
        />
      )}
    </>
  )
}
