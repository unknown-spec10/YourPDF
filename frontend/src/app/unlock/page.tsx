'use client'

import { useCallback, useState } from 'react'
import { Key, Unlock } from 'lucide-react'
import {
  ReturnContinueButton,
  ReturnHandoffError,
  ReturnOriginBanner,
} from '@/components/tool/ReturnHandoff'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import PasswordInput from '@/components/tool/PasswordInput'
import { useFileJob } from '@/hooks/useFileJob'
import { useReturnToolHandoff } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'

type UnlockArgs = { file: File; password: string }

const unlockSubmitter = ({ file, password }: UnlockArgs) =>
  submitJob('/api/v1/unlock', buildSingleFileFormData(file, { password }))

export default function UnlockPage() {
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [visibilityResetKey, setVisibilityResetKey] = useState(0)

  const job = useFileJob<UnlockArgs>(unlockSubmitter)

  const downloadFileName = outputFileName('unlocked', file?.name)

  const {
    returnTool,
    isReturning,
    returnError,
    clearReturnError,
    clearReturnTool,
    handleReturnToTool,
  } = useReturnToolHandoff({
    excludeRoute: '/unlock',
    resultBlob: job.resultBlob,
    fileName: job.fileName,
    fallbackFileName: downloadFileName,
    resultLabel: 'unlocked PDF',
  })

  const handleSubmit = async () => {
    // The password is optional: restriction-only PDFs (an owner password but no open
    // password) unlock without one, and an empty field is unrepresentable over multipart.
    if (!file) return
    clearReturnError()
    await job.submit({ file, password })
  }

  const handleFileAccepted = (nextFile: File) => {
    if (file) {
      clearReturnTool()
    }
    setFile(nextFile)
    setVisibilityResetKey((k) => k + 1)
  }

  const handleReset = () => {
    setFile(null)
    setPassword('')
    setVisibilityResetKey((k) => k + 1)
    clearReturnTool()
    job.reset()
  }

  const handleBatchModeChange = useCallback(
    (active: boolean) => {
      if (active) clearReturnTool()
    },
    [clearReturnTool],
  )

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }

  return (
    <ToolShell
        icon={<Unlock className="h-5 w-5" />}
        title="Unlock PDF"
        subtitle="Remove passwords, encryption, and security locks from your PDF document."
        file={file}
        onFileAccepted={handleFileAccepted}
        supportsBatch
        batch={{
          endpoint: '/api/v1/unlock',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { password }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'unlocked',
        }}
        onReset={handleReset}
        onBatchModeChange={handleBatchModeChange}
        onBatchEscalate={handleBatchEscalate}
        onRetry={job.reset}
        hasUnsavedChanges={password.length > 0}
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
              <ReturnHandoffError error={returnError} />
            </>
          ) : (
            'Your decrypted PDF is ready and has no password locks. Click below to download.'
          )
        }
        downloadLabel="Download Unlocked PDF"
        doneActions={
          returnTool && job.resultBlob ? (
            <ReturnContinueButton
              toolName={returnTool.name}
              isReturning={isReturning}
              onContinue={() => void handleReturnToTool()}
            />
          ) : undefined
        }
        enablePdfPreview
        previewFileName={downloadFileName}
        errorTitle="Decryption Failed"
        contextBanner={
          returnTool ? (
            <ReturnOriginBanner
              message={`Sent from ${returnTool.name} after a password-protected PDF error. Once unlocked, you can continue directly in ${returnTool.name}.`}
              onChangeFile={handleReset}
            />
          ) : null
        }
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
                <PasswordInput
                  key={`unlock-${visibilityResetKey}`}
                  {...fieldProps}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter the password to decrypt this PDF"
                  size="md"
                  showLabel="Show password"
                  hideLabel="Hide password"
                />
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
  )
}
