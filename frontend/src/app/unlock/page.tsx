'use client'

import { useState } from 'react'
import { Key, Unlock } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PasswordField from '@/components/tool/PasswordField'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'

type UnlockArgs = { file: File; password: string }

const unlockSubmitter = ({ file, password }: UnlockArgs) =>
  submitJob('/api/unlock', buildSingleFileFormData(file, { password }))

export default function UnlockPage() {
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const job = useFileJob<UnlockArgs>(unlockSubmitter)

  const downloadFileName = outputFileName('unlocked', file?.name)

  const handleSubmit = async () => {
    // The password is optional: restriction-only PDFs (an owner password but no open
    // password) unlock without one, and an empty field is unrepresentable over multipart.
    if (!file) return
    await job.submit({ file, password })
  }

  const handleReset = () => {
    setFile(null)
    setPassword('')
    setIsPreviewOpen(false)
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
          endpoint: '/api/unlock',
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
        doneBody="Your decrypted PDF is ready and has no password locks. Click below to download."
        downloadLabel="Download Unlocked PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Decryption Failed"
        settings={
          <>
            <span className="text-[13px] font-semibold">01 — Password</span>
            <PasswordField
              label={
                <>
                  <Key className="h-4 w-4 text-muted" aria-hidden="true" />
                  <span>Enter current password</span>
                </>
              }
              value={password}
              onChange={setPassword}
              placeholder="Enter the password to decrypt this PDF"
              autoComplete="current-password"
            />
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
